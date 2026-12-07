// ADIv5 debug port and MEM-AP access over a CMSIS-DAP proxy (FLASHER-RESEARCH.md, "Spike: nRF54L15
// over WebUSB").
//
// DAPjs supplies DAP_Connect, the SWD line sequence, DAP_TransferConfigure and DAP_Disconnect. The
// transfers and DAP_WriteABORT are framed and parsed here, because DAPjs's go wrong on the bench
// (probe 69C403A1, a buffered RRAMC write keeping the AHB-AP busy):
// - connect() allows only 100 WAIT retries (DAP_TransferConfigure), fewer than an RRAMC write-buffer
//   commit needs, so the probe ends a DAP_TransferBlock early with ack WAIT. 0xFFFF is configured
//   after connect(), as probe-rs does (probe-rs 0.32.0 src/probe/cmsisdap/mod.rs).
// - transfer()/transferBlock() check the count before the ack, so a WAIT or FAULT is reported as
//   "Transfer count mismatch"; they then send a 3-byte DAP_WriteABORT (the command needs 6), the
//   probe answers with 1 byte, and DAPjs reads byte 1 of that answer: a RangeError replaces the
//   real error. Here the ack is reported as a DapTransferError and ABORT is written by Swd with a
//   well-formed DAP_WriteABORT.
//
// DAPjs's ADI layer is not used either, for two bugs the spike hit:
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

/** The CMSIS-DAP commands this module needs. The default is dapjsFactory. */
export interface DapProxy {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** DAP_Transfer: the values of the read operations, in order. Throws DapTransferError. */
  transfer(ops: DapOp[]): Promise<Uint32Array>;
  /** DAP_TransferBlock reads of the selected AP's DRW. Throws DapTransferError. */
  readDrw(count: number): Promise<Uint32Array>;
  /** DAP_TransferBlock writes to the selected AP's DRW. Throws DapTransferError. */
  writeDrw(words: Uint32Array): Promise<void>;
  /** DAP_WriteABORT: write `value` to DP ABORT. */
  writeAbort(value: number): Promise<void>;
}
export type DapFactory = (transport: DapUsbTransport) => Promise<DapProxy>;

/** What a failed DAP_Transfer / DAP_TransferBlock ended with (CMSIS-DAP response bits [4:0]). */
export type DapAck = "WAIT" | "FAULT" | "NO_ACK" | "PROTOCOL_ERROR" | "VALUE_MISMATCH" | "OK";

/** A DAP_Transfer or DAP_TransferBlock that did not complete, with the probe's real ack. */
export class DapTransferError extends Error {
  override readonly name = "DapTransferError";
  /** Set by Swd when writing DP ABORT afterwards failed too. */
  abortFailure: unknown = undefined;

  constructor(
    readonly command: "DAP_Transfer" | "DAP_TransferBlock",
    readonly ack: DapAck,
    readonly done: number,
    readonly total: number,
  ) {
    super(
      ack === "OK"
        ? `${command} ended after ${String(done)} of ${String(total)} operations with no error ack.`
        : `${command} ended with ${ack} after ${String(done)} of ${String(total)} operations.`,
    );
  }
}

/** A reply from the probe that does not parse (wrong command byte, too short, bad status). */
export class DapProtocolError extends Error {
  override readonly name = "DapProtocolError";
}

// CMSIS-DAP command ids and transfer response bits.
const DAP_TRANSFER = 0x05;
const DAP_TRANSFER_BLOCK = 0x06;
const DAP_WRITE_ABORT = 0x08;
const ACK_OK = 1;
const ACK_WAIT = 2;
const ACK_FAULT = 4;
const ACK_NO_ACK = 7;
const RESP_PROTOCOL_ERROR = 0x08;
const RESP_VALUE_MISMATCH = 0x10;
/** WAIT retries per transfer: probe-rs's value, enough for an RRAMC write-buffer commit. */
export const WAIT_RETRY = 0xffff;

function ackOf(resp: number): DapAck {
  if (resp & RESP_PROTOCOL_ERROR) return "PROTOCOL_ERROR";
  if (resp & RESP_VALUE_MISMATCH) return "VALUE_MISMATCH";
  switch (resp & 7) {
    case ACK_OK:
      return "OK";
    case ACK_WAIT:
      return "WAIT";
    case ACK_FAULT:
      return "FAULT";
    case ACK_NO_ACK:
      return "NO_ACK";
    default:
      return "PROTOCOL_ERROR";
  }
}

/** Send one DAP command and return its reply, checked to start with the command byte. */
async function command(
  transport: DapUsbTransport,
  req: Uint8Array<ArrayBuffer>,
  minReply: number,
): Promise<DataView> {
  await transport.write(req);
  const r = await transport.read();
  const cmd = req[0] ?? 0;
  if (r.byteLength < 1 || r.getUint8(0) !== cmd) {
    throw new DapProtocolError(`The probe answered command 0x${cmd.toString(16)} with another.`);
  }
  if (r.byteLength < minReply) {
    throw new DapProtocolError(
      `The probe's reply to command 0x${cmd.toString(16)} is ${String(r.byteLength)} bytes, expected at least ${String(minReply)}.`,
    );
  }
  return r;
}

/** Read `n` little-endian words from `r` at `off`, refusing a short reply. */
function wordsOf(r: DataView, off: number, n: number, what: string): Uint32Array {
  if (r.byteLength < off + n * 4) {
    throw new DapProtocolError(`The probe's ${what} reply is too short for ${String(n)} words.`);
  }
  const out = new Uint32Array(n);
  for (let i = 0; i < n; i++) out[i] = r.getUint32(off + i * 4, true);
  return out;
}

/** DAP_Transfer: request byte per op (APnDP, RnW, A[3:2]), plus the value of each write. */
export async function dapTransfer(transport: DapUsbTransport, ops: DapOp[]): Promise<Uint32Array> {
  const req = new Uint8Array(3 + ops.reduce((a, o) => a + (o.read ? 1 : 5), 0));
  const dv = new DataView(req.buffer);
  req[0] = DAP_TRANSFER;
  req[1] = 0; // DAP index, ignored for SWD
  req[2] = ops.length;
  let off = 3;
  for (const o of ops) {
    req[off++] = (o.ap ? 1 : 0) | (o.read ? 2 : 0) | (o.reg & 0x0c);
    if (!o.read) {
      dv.setUint32(off, (o.value ?? 0) >>> 0, true);
      off += 4;
    }
  }
  const r = await command(transport, req, 3);
  const done = r.getUint8(1);
  const ack = ackOf(r.getUint8(2));
  // The ack first: a WAIT or FAULT ends the transfer early, so the count is short as well.
  if (ack !== "OK" || done !== ops.length) {
    throw new DapTransferError("DAP_Transfer", ack, done, ops.length);
  }
  return wordsOf(r, 3, ops.filter((o) => o.read).length, "DAP_Transfer");
}

/** DAP_TransferBlock to AP register `reg`: reads `countOrWords` words, or writes them. */
export async function dapTransferBlock(
  transport: DapUsbTransport,
  reg: number,
  countOrWords: number | Uint32Array,
): Promise<Uint32Array> {
  const read = typeof countOrWords === "number";
  const n = read ? countOrWords : countOrWords.length;
  const req = new Uint8Array(5 + (read ? 0 : n * 4));
  const dv = new DataView(req.buffer);
  req[0] = DAP_TRANSFER_BLOCK;
  req[1] = 0;
  dv.setUint16(2, n, true);
  req[4] = 1 | (read ? 2 : 0) | (reg & 0x0c);
  if (!read) {
    for (let i = 0; i < n; i++) dv.setUint32(5 + i * 4, countOrWords[i] ?? 0, true);
  }
  try {
    const r = await command(transport, req, 4);
    const done = r.getUint16(1, true);
    const ack = ackOf(r.getUint8(3));
    if (ack !== "OK" || done !== n) throw new DapTransferError("DAP_TransferBlock", ack, done, n);
    return read ? wordsOf(r, 4, n, "DAP_TransferBlock") : new Uint32Array(0);
  } finally {
    if (!read) req.fill(0); // payload
  }
}

/** DAP_WriteABORT: command, DAP index, then the 32-bit ABORT value (6 bytes). */
export function writeAbortRequest(value: number): Uint8Array<ArrayBuffer> {
  const req = new Uint8Array(6);
  req[0] = DAP_WRITE_ABORT;
  req[1] = 0; // DAP index, ignored for SWD
  new DataView(req.buffer).setUint32(2, value >>> 0, true);
  return req;
}

export async function dapWriteAbort(transport: DapUsbTransport, value: number): Promise<void> {
  const r = await command(transport, writeAbortRequest(value), 2);
  if (r.getUint8(1) !== 0) {
    throw new DapProtocolError(`DAP_WriteABORT failed (status ${String(r.getUint8(1))}).`);
  }
}

// The slice of DAPjs's CmsisDAP used here. Its enums are ambient const enums (not usable under
// isolatedModules), so the numeric values are written out: DAPProtocol SWD=1.
interface CmsisDapLike {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  configureTransfer(idleCycles: number, waitRetry: number, matchRetry: number): Promise<void>;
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

/**
 * DAPjs (loaded on first use so it stays out of the initial bundle) for connecting, then 0xFFFF
 * WAIT retries and this module's own transfers.
 */
export const dapjsFactory: DapFactory = async (transport) => {
  const Ctor = cmsisDapClass(await import("dapjs"));
  if (Ctor === null) throw new Error("dapjs has no CmsisDAP export");
  const dap = new Ctor(transport, 1);
  const DRW = 0x0c;
  return {
    connect: async () => {
      await dap.connect();
      // DAPjs's connect() configures 100 WAIT retries; see the top of this file.
      await dap.configureTransfer(0, WAIT_RETRY, 0);
    },
    disconnect: () => dap.disconnect(),
    transfer: (ops) => dapTransfer(transport, ops),
    readDrw: (count) => dapTransferBlock(transport, DRW, count),
    writeDrw: async (words) => {
      await dapTransferBlock(transport, DRW, words);
    },
    writeAbort: (value) => dapWriteAbort(transport, value),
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
export const ABORT_CLEAR = 0x1e;
/** ABORT: DAPABORT, ends an AP access that is still answering WAIT. */
export const ABORT_DAPABORT = 0x01;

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
      // What the DP and AP hold now is unknown.
      this.#select = null;
      this.#csw = null;
      if (e instanceof DapTransferError) await this.#abort(e);
      throw e;
    }
  }

  /**
   * After a failed transfer, clear the sticky error flags so the next transfer can run; after a
   * WAIT, also abort the AP access that is still pending (DAPABORT). A failure here is recorded on
   * the transfer error, which stays the one reported.
   */
  async #abort(e: DapTransferError): Promise<void> {
    try {
      await this.#dap.writeAbort(e.ack === "WAIT" ? ABORT_CLEAR | ABORT_DAPABORT : ABORT_CLEAR);
    } catch (abortError) {
      e.abortFailure = abortError;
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
