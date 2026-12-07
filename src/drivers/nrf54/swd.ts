// ADIv5 debug port and MEM-AP access over a CMSIS-DAP proxy (FLASHER-RESEARCH.md, "Spike: nRF54L15
// over WebUSB").
//
// DAPjs supplies the CMSIS-DAP command layer (DAP_Connect, the SWD line sequence, DAP_Transfer and
// DAP_TransferBlock framing and status checks). Its ADI layer is not used, for two bugs the spike
// hit:
// - readAP()/writeAP() do not select the register bank, so banked AP registers (IDR at 0xFC, the
//   CTRL-AP registers past 0x0C) read the wrong register. Here DP SELECT is written by hand, with
//   APSEL and APBANKSEL, whenever it changes.
// - readBlock()/writeBlock() set TAR once for the whole block, but MEM-AP address auto-increment is
//   only guaranteed within a 1 KiB page (ADIv5 §7.2.2): a block that crosses a page wraps around
//   inside it. Here every block is split on 1 KiB TAR boundaries and TAR is written for each piece.
//
// Payload bytes are never logged.
import type { DapUsbTransport } from "./usb";

/** One DAP_Transfer operation. `reg` is A[3:2] (0x0, 0x4, 0x8 or 0xC). */
export interface DapOp {
  ap: boolean;
  read: boolean;
  reg: number;
  value?: number;
}

/** The CMSIS-DAP commands this module needs. The default wraps DAPjs's CmsisDAP. */
export interface DapProxy {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** DAP_Transfer: the values of the read operations, in order. */
  transfer(ops: DapOp[]): Promise<Uint32Array>;
  /** DAP_TransferBlock reads of the selected AP's DRW. */
  readDrw(count: number): Promise<Uint32Array>;
  /** DAP_TransferBlock writes to the selected AP's DRW. */
  writeDrw(words: Uint32Array): Promise<void>;
}
export type DapFactory = (transport: DapUsbTransport) => Promise<DapProxy>;

// The slice of DAPjs's CmsisDAP used here. Its enums are ambient const enums (not usable under
// isolatedModules), so the numeric values are written out: DAPPort DEBUG=0/ACCESS=1,
// DAPTransferMode WRITE=0/READ=2, DAPProtocol SWD=1.
interface CmsisDapLike {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  transfer(
    ops: { port: 0 | 1; mode: 0 | 2; register: number; value?: number }[],
  ): Promise<Uint32Array>;
  transferBlock(port: 0 | 1, register: number, count: number): Promise<Uint32Array>;
  transferBlock(port: 0 | 1, register: number, values: Uint32Array): Promise<undefined>;
}
type CmsisDapCtor = new (transport: DapUsbTransport, mode: 1) => CmsisDapLike;

function isCtor(x: unknown): x is CmsisDapCtor {
  return typeof x === "function";
}

/** CmsisDAP from the module: a named export in the browser (ESM), under `default` in Node (UMD). */
function cmsisDapClass(mod: unknown): CmsisDapCtor | null {
  if (typeof mod !== "object" || mod === null) return null;
  if ("CmsisDAP" in mod && isCtor(mod.CmsisDAP)) return mod.CmsisDAP;
  if ("default" in mod) return cmsisDapClass(mod.default);
  return null;
}

/** The real DAPjs, loaded on first use so it stays out of the initial bundle. */
export const dapjsFactory: DapFactory = async (transport) => {
  const Ctor = cmsisDapClass(await import("dapjs"));
  if (Ctor === null) throw new Error("dapjs has no CmsisDAP export");
  const dap = new Ctor(transport, 1);
  const DRW = 0x0c;
  return {
    connect: () => dap.connect(),
    disconnect: () => dap.disconnect(),
    transfer: (ops) =>
      dap.transfer(
        ops.map((o) => ({
          port: o.ap ? 1 : 0,
          mode: o.read ? 2 : 0,
          register: o.reg,
          value: (o.value ?? 0) >>> 0,
        })),
      ),
    readDrw: (count) => dap.transferBlock(1, DRW, count),
    writeDrw: async (words) => {
      await dap.transferBlock(1, DRW, words);
    },
  };
};

// DP registers (A[3:2]).
const DP_IDR = 0x0; // read
const DP_ABORT = 0x0; // write
const DP_CTRL_STAT = 0x4;
const DP_SELECT = 0x8;
// CTRL/STAT: CSYSPWRUPACK | CDBGPWRUPACK, and the matching requests.
const PWRUP_REQ = 0x5000_0000;
const PWRUP_ACK = 0xa000_0000;
// ABORT: ORUNERRCLR | WDERRCLR | STKERRCLR | STKCMPCLR.
const ABORT_CLEAR = 0x1e;

// MEM-AP registers (full AP address; bank = bits [7:4]).
export const AP_CSW = 0x00;
const AP_TAR = 0x04;
const AP_DRW = 0x0c;
export const AP_IDR = 0xfc;
/** CSW for 32-bit accesses with single auto-increment: DAPjs's CSWMask.VALUE | SIZE_32, as the spike used. */
const CSW_WORD32 = 0x2300_0052;
/** MEM-AP auto-increment is only guaranteed within this many bytes (ADIv5). */
export const TAR_PAGE = 0x400;

/** The MEM-AP of the Cortex-M33 on the nRF54L15. */
export const MEM_AP = 0;

const POWERUP_POLLS = 100;

/** DP/AP/memory access over a DapProxy. Caches SELECT and CSW; any failure drops the caches. */
export class Swd {
  readonly #dap: DapProxy;
  readonly #blockWords: number;
  #select: number | null = null;
  #csw: number | null = null;

  constructor(dap: DapProxy, packetSize: number) {
    this.#dap = dap;
    // DAP_TransferBlock: 4 header bytes plus the command byte out, 4 header bytes in.
    this.#blockWords = Math.max(1, Math.floor((packetSize - 5) / 4));
  }

  /** Words per DAP_TransferBlock. */
  get blockWords(): number {
    return this.#blockWords;
  }

  async #run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      // DAPjs has already written ABORT; what the DP and AP hold now is unknown.
      this.#select = null;
      this.#csw = null;
      throw e;
    }
  }

  /** Read DP IDR, clear sticky errors and power up the debug domain. Returns DP IDR. */
  async powerUp(): Promise<number> {
    return this.#run(async () => {
      const idr = (await this.#dap.transfer([{ ap: false, read: true, reg: DP_IDR }]))[0] ?? 0;
      await this.#dap.transfer([
        { ap: false, read: false, reg: DP_ABORT, value: ABORT_CLEAR },
        { ap: false, read: false, reg: DP_SELECT, value: 0 },
        { ap: false, read: false, reg: DP_CTRL_STAT, value: PWRUP_REQ },
      ]);
      this.#select = 0;
      this.#csw = null;
      for (let i = 0; i < POWERUP_POLLS; i++) {
        const v = (await this.#dap.transfer([{ ap: false, read: true, reg: DP_CTRL_STAT }]))[0];
        if (v !== undefined && (v & PWRUP_ACK) >>> 0 === PWRUP_ACK) return idr >>> 0;
      }
      throw new Error("The debug port did not power up.");
    });
  }

  /** The SELECT write needed for `ap`/`addr`, if SELECT differs. */
  #selectOps(ap: number, addr: number): DapOp[] {
    const sel = ((ap << 24) | (addr & 0xf0)) >>> 0;
    if (this.#select === sel) return [];
    this.#select = sel;
    return [{ ap: false, read: false, reg: DP_SELECT, value: sel }];
  }

  async readAp(ap: number, addr: number): Promise<number> {
    return this.#run(async () => {
      const ops = [...this.#selectOps(ap, addr), { ap: true, read: true, reg: addr & 0x0c }];
      return ((await this.#dap.transfer(ops))[0] ?? 0) >>> 0;
    });
  }

  async writeAp(ap: number, addr: number, value: number): Promise<void> {
    await this.#run(async () => {
      if (ap === MEM_AP && addr === AP_CSW) this.#csw = null;
      const ops = [
        ...this.#selectOps(ap, addr),
        { ap: true, read: false, reg: addr & 0x0c, value: value >>> 0 },
      ];
      await this.#dap.transfer(ops);
    });
  }

  /** SELECT (bank 0 of the MEM-AP) and CSW for 32-bit accesses, then TAR. */
  #setupOps(addr: number): DapOp[] {
    const ops = this.#selectOps(MEM_AP, 0);
    if (this.#csw !== CSW_WORD32) {
      ops.push({ ap: true, read: false, reg: AP_CSW, value: CSW_WORD32 });
      this.#csw = CSW_WORD32;
    }
    ops.push({ ap: true, read: false, reg: AP_TAR, value: addr >>> 0 });
    return ops;
  }

  async read32(addr: number): Promise<number> {
    return this.#run(async () => {
      const ops = [...this.#setupOps(addr), { ap: true, read: true, reg: AP_DRW }];
      return ((await this.#dap.transfer(ops))[0] ?? 0) >>> 0;
    });
  }

  async write32(addr: number, value: number): Promise<void> {
    await this.#run(async () => {
      const ops = [
        ...this.#setupOps(addr),
        { ap: true, read: false, reg: AP_DRW, value: value >>> 0 },
      ];
      await this.#dap.transfer(ops);
    });
  }

  /** Read `count` words from `addr` (word aligned), TAR rewritten at every 1 KiB page. */
  async readWords(addr: number, count: number): Promise<Uint32Array> {
    checkAligned(addr);
    return this.#run(async () => {
      const out = new Uint32Array(count);
      let done = 0;
      while (done < count) {
        const a = addr + done * 4;
        const pageWords = Math.min((TAR_PAGE - (a % TAR_PAGE)) / 4, count - done);
        await this.#dap.transfer(this.#setupOps(a));
        for (let i = 0; i < pageWords;) {
          const n = Math.min(this.#blockWords, pageWords - i);
          const got = await this.#dap.readDrw(n);
          if (got.length !== n) {
            throw new Error(`Block read returned ${String(got.length)} of ${String(n)} words.`);
          }
          out.set(got, done + i);
          got.fill(0);
          i += n;
        }
        done += pageWords;
      }
      return out;
    });
  }

  /** Write `words` at `addr` (word aligned), TAR rewritten at every 1 KiB page. */
  async writeWords(addr: number, words: Uint32Array): Promise<void> {
    checkAligned(addr);
    await this.#run(async () => {
      let done = 0;
      while (done < words.length) {
        const a = addr + done * 4;
        const pageWords = Math.min((TAR_PAGE - (a % TAR_PAGE)) / 4, words.length - done);
        await this.#dap.transfer(this.#setupOps(a));
        for (let i = 0; i < pageWords;) {
          const n = Math.min(this.#blockWords, pageWords - i);
          await this.#dap.writeDrw(words.subarray(done + i, done + i + n));
          i += n;
        }
        done += pageWords;
      }
    });
  }

  async disconnect(): Promise<void> {
    this.#select = null;
    this.#csw = null;
    await this.#dap.disconnect();
  }
}

function checkAligned(addr: number): void {
  if (!Number.isInteger(addr) || addr < 0 || addr % 4 !== 0) {
    throw new RangeError(`Address 0x${addr.toString(16)} is not word aligned.`);
  }
}
