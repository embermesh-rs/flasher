// nRF54L15 driver: SWD through the XIAO's on-board CMSIS-DAP v2 probe over WebUSB
// (FLASHER-RESEARCH.md, "Spike: nRF54L15 over WebUSB"; the CLI equivalents are
// fw-nrf/tools/nrf54-{flash,backup,recover}.sh and xtask/src/backup/nrf54.rs).
//
// - identify: DP power-up, CTRL-AP IDR (chip family), AP0 CSW DeviceEn (lock), FICR PART, RRAM size
//   and DEVICEID. No writes, and the core is not halted.
// - read / writeData / eraseData / install: the core is halted first (a consistent snapshot, and
//   nothing else writes RRAM meanwhile). RRAM is read through the AHB-AP; it is written through
//   RRAMC in buffered mode, a 4 KiB sector at a time, only where it differs, and read back. Erasing
//   is writing 0xFF. install pads each touched sector with 0xFF (as probe-rs's download does), then
//   clears the boot marker (POWER.GPREGRET[1] and its copy in retained RAM) like the CLI's flash.
// - eraseChip (recover): CTRL-AP ERASEALL with the status/retry handling of probe-rs's nRF54L
//   sequence. It refuses when ERASEPROTECT is on (only the firmware's key can lift it).
// - reset: SYSRESETREQ with the core still halted, wait for DHCSR S_RESET_ST, then release debug
//   and let go of the probe.
//
// Nothing outside 0..board.flashSize is written except the RRAMC, DHCSR/AIRCR and the boot marker
// registers named below; UICR (0x00FFD000) never is. DeviceError state: "untouched" until the first
// RRAM write or ERASEALL is issued, "interrupted" from then on. Payload bytes are never logged;
// buffers this driver allocates for comparison and padding are zeroed when done.
import type { BackupFile, BackupFileName, BoardInfo } from "../../wasm/types";
import {
  DeviceError,
  type DeviceDriver,
  type DeviceState,
  type Identity,
  type InstallImage,
  type RunCtx,
  type WriteOptions,
} from "../types";
import { isAborted, restate } from "../util";
import {
  AP_CSW,
  AP_IDR,
  DapProtocolError,
  DapTransferError,
  MEM_AP,
  Swd,
  dapjsFactory,
  type DapFactory,
} from "./swd";
import {
  DapUsbTransport,
  ProbeError,
  XIAO_NRF54_PROBE,
  matchesUsb,
  type UsbDeviceLike,
} from "./usb";

// ---- addresses ---------------------------------------------------------------------------------
// nrfx MDK (zephcore/modules/hal/nordic/nrfx/bsp/stable/mdk/nrf54l/nrf54l15/):
// NRF_FICR_NS_BASE 0x00FFC000 (nrf54l15_global.h:74); FICR.INFO @0x300 (nrf54l15_types.h:9836);
// INFO.DEVICEID[2] @0x004, PART @0x01C, RRAM @0x02C (nrf54l15_types.h:9587-9594).
const FICR_INFO = 0x00ff_c000 + 0x300;
/** FICR.INFO.DEVICEID[0] = 0x00FFC304; DEVICEID[1] follows at 0x00FFC308. */
export const FICR_DEVICEID0 = FICR_INFO + 0x004;
const FICR_PART = FICR_INFO + 0x01c;
const FICR_RRAM_KB = FICR_INFO + 0x02c;
const PART_N54L15 = 0x0005_4b15; // FICR_INFO_PART_PART_N54L15 (nrf54l15_types.h:9635)
// NRF_RRAMC_S_BASE 0x5004B000 (nrf54l15_global.h:101); offsets from NRF_RRAMC_Type.
const RRAMC = 0x5004_b000;
const RRAMC_TASKS_COMMITWRITEBUF = RRAMC + 0x008;
const RRAMC_READY = RRAMC + 0x400;
const RRAMC_BUFSTATUS_WRITEBUFEMPTY = RRAMC + 0x418;
const RRAMC_CONFIG = RRAMC + 0x500;
/** CONFIG: WEN (bit 0) and WRITEBUFSIZE 0x20 (bits 13:8), the spike's buffered setting. */
const CONFIG_WEN_BUFFERED = 0x2001;
// The boot marker the next image would see (xtask nrf54.rs GPREGRET1_ADDR, MARKER_ADDR).
const GPREGRET1 = 0x5010_e504; // POWER_S 0x5010E000 + GPREGRET[1]
const MARKER = 0x2003_9fec; // fourth word of .em_retained at 0x20039FE0
// Armv8-M debug registers.
const DHCSR = 0xe000_edf0;
const AIRCR = 0xe000_ed0c;
const DHCSR_HALT = 0xa05f_0003; // DBGKEY | C_HALT | C_DEBUGEN
const DHCSR_RELEASE = 0xa05f_0000; // DBGKEY, debug off
const DHCSR_S_HALT = 1 << 17;
const DHCSR_S_RESET_ST = 1 << 25;
const AIRCR_SYSRESETREQ = 0x05fa_0004;
// AP layout (spike): AP0/AP1 AHB-AP (AP0 = Cortex-M33), AP2 CTRL-AP.
const CSW_DEVICE_EN = 1 << 6;
const CTRL_AP = 2;
const CTRL_AP_IDR = 0x3288_0000;
const CTRL_RESET = 0x000;
const CTRL_ERASEALL = 0x004;
const CTRL_ERASEALLSTATUS = 0x008;
// CTRL-AP ERASEPROTECT.STATUS, bit 0 set = erase protection on. Taken from the nRF54L15 datasheet's
// CTRL-AP register table; not exercised by the spike (bench check pending).
const CTRL_ERASEPROTECT_STATUS = 0x018;
const RESET_NONE = 0;
const RESET_HARD = 2;
const RESET_PIN = 4;
const ERASEALL_READY_TO_RESET = 1;
const ERASEALL_BUSY = 2;
const ERASEALL_ATTEMPTS = 3;

export const SECTOR = 0x1000;
/** Read window: progress and abort are handled between windows. */
export const WINDOW = 0x4000;

const PROBE_FILTERS: USBDeviceFilter[] = [XIAO_NRF54_PROBE];

export interface Nrf54Timing {
  /** Reads of READY / WRITEBUFEMPTY / DHCSR before giving up. */
  busPolls: number;
  /** Sleep between ERASEALLSTATUS reads. */
  pollMs: number;
  eraseAllTimeoutMs: number;
}
const DEFAULT_TIMING: Nrf54Timing = { busPolls: 2000, pollMs: 10, eraseAllTimeoutMs: 15_000 };

export interface Nrf54Options {
  /** Where the probe comes from. Default: an already granted 2886:0066, else ctx.ui.pickUsbDevice. */
  getDevice?: (ctx: RunCtx) => Promise<UsbDeviceLike>;
  /** CMSIS-DAP command layer. Default: DAPjs's CmsisDAP. */
  dap?: DapFactory;
  timing?: Partial<Nrf54Timing>;
  sleep?: (ms: number) => Promise<void>;
}

interface Session {
  transport: DapUsbTransport;
  swd: Swd;
  locked: boolean;
  halted: boolean;
}

/** WebUSB, or null where the browser has none. navigator.usb is typed as always present. */
function webUsb(): USB | null {
  const g: { navigator?: Partial<Pick<Navigator, "usb">> } = globalThis;
  return g.navigator?.usb ?? null;
}

async function defaultDevice(ctx: RunCtx, purpose: string): Promise<UsbDeviceLike> {
  const usb = webUsb();
  if (usb === null) {
    throw new ProbeError(
      "WEBUSB_UNSUPPORTED",
      "This browser has no WebUSB. Use Chrome or Edge on a desktop.",
    );
  }
  const known = (await usb.getDevices()).filter((d) => matchesUsb(d, PROBE_FILTERS));
  const only = known.length === 1 ? known[0] : undefined;
  if (only) return only;
  if (ctx.ui.pickUsbDevice === undefined) {
    throw new ProbeError("WEBUSB_NO_PICKER", "This page cannot ask for a USB device yet.");
  }
  return ctx.ui.pickUsbDevice({ purpose, filters: PROBE_FILTERS });
}

function hex8(n: number): string {
  return (n >>> 0).toString(16).toUpperCase().padStart(8, "0");
}

function toWords(b: Uint8Array): Uint32Array {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const w = new Uint32Array(b.length / 4);
  for (let i = 0; i < w.length; i++) w[i] = dv.getUint32(i * 4, true);
  return w;
}

function putWords(w: Uint32Array, out: Uint8Array, off: number): void {
  const dv = new DataView(out.buffer, out.byteOffset + off, w.length * 4);
  for (let i = 0; i < w.length; i++) dv.setUint32(i * 4, w[i] ?? 0, true);
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return d === 0;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** What a failed SWD transfer means for the user. */
function transferText(e: DapTransferError): string {
  switch (e.ack) {
    case "WAIT":
      return "the chip kept the debug bus busy for longer than the probe waits (SWD WAIT). Unplug the board, plug it back in and retry";
    case "FAULT":
      return "the chip refused a debug access (SWD FAULT)";
    case "NO_ACK":
      return "the chip did not answer over SWD (no ACK). Check that the board is plugged in, then retry";
    default:
      return "the SWD link to the chip is unreliable (a transfer failed without an ACK error). Try another USB port or cable";
  }
}

const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface Sector {
  addr: number;
  data: Uint8Array;
}

export class Nrf54 implements DeviceDriver {
  readonly caps = { appReadable: true, eraseChip: true } as const;
  readonly #getDevice: (ctx: RunCtx) => Promise<UsbDeviceLike>;
  readonly #dapFactory: DapFactory;
  readonly #t: Nrf54Timing;
  readonly #sleep: (ms: number) => Promise<void>;
  #device: UsbDeviceLike | null = null;
  #session: Session | null = null;
  #deviceId: string | null = null;
  #wrote = false;

  constructor(
    readonly board: BoardInfo,
    o: Nrf54Options = {},
  ) {
    this.#getDevice =
      o.getDevice ?? ((ctx) => defaultDevice(ctx, `Select the ${board.name} (its USB probe)`));
    this.#dapFactory = o.dap ?? dapjsFactory;
    this.#t = { ...DEFAULT_TIMING, ...o.timing };
    this.#sleep = o.sleep ?? sleepMs;
  }

  get #state(): DeviceState {
    return this.#wrote ? "interrupted" : "untouched";
  }

  // ---- errors ----------------------------------------------------------------------------------

  #err(code: string, message: string, cause?: unknown): DeviceError {
    return new DeviceError(code, this.#state, message, cause === undefined ? undefined : { cause });
  }

  #map(e: unknown, code: string, what: string): DeviceError {
    if (e instanceof DeviceError) return restate(e, this.#state);
    if (e instanceof ProbeError) return this.#err(e.code, `${what}: ${e.message}`, e);
    const msg = e instanceof Error ? e.message : String(e);
    const name = e instanceof Error ? e.name : "";
    if (/claim/i.test(msg)) {
      return this.#err(
        "NRF54_PROBE_BUSY",
        `${what}: the probe is in use by another program or tab (close nRF Connect, probe-rs or other flasher tabs, then retry).`,
        e,
      );
    }
    if (name === "NetworkError" || name === "NotFoundError" || /disconnected/i.test(msg)) {
      return this.#err("USB_LOST", `${what}: the board went away.`, e);
    }
    if (name === "SecurityError" || name === "NotAllowedError") {
      return this.#err("WEBUSB_DENIED", `${what}: the browser refused access to the probe.`, e);
    }
    if (e instanceof DapTransferError) {
      const abort =
        e.abortFailure === undefined
          ? ""
          : ` Clearing the debug port's error state afterwards failed too (${errText(e.abortFailure)}).`;
      return this.#err(code, `${what}: ${transferText(e)} (${msg})${abort}`, e);
    }
    if (e instanceof DapProtocolError) {
      return this.#err(code, `${what}: the probe gave an answer that does not parse (${msg}).`, e);
    }
    return this.#err(code, `${what}: ${msg}`, e);
  }

  async #guard<T>(code: string, what: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw this.#map(e, code, what);
    }
  }

  #checkAbort(ctx: RunCtx): void {
    if (isAborted(ctx.signal)) throw this.#err("ABORTED", "Cancelled.");
  }

  // ---- connection ------------------------------------------------------------------------------

  async #connect(ctx: RunCtx): Promise<Session> {
    if (this.#session) return this.#session;
    this.#checkAbort(ctx);
    const device = this.#device ?? (await this.#getDevice(ctx));
    if (!matchesUsb(device, PROBE_FILTERS)) {
      throw this.#err("NRF54_WRONG_PROBE", "This USB device is not the XIAO nRF54L15's probe.");
    }
    this.#device = device;
    const transport = new DapUsbTransport(device);
    try {
      await transport.open();
      const dap = await this.#dapFactory(transport);
      await dap.connect();
      const swd = new Swd(dap, transport.packetSize);
      await swd.powerUp();
      const ctrlIdr = await swd.readAp(CTRL_AP, AP_IDR);
      if (ctrlIdr !== CTRL_AP_IDR) {
        throw this.#err(
          "NRF54_WRONG_CHIP",
          `The chip behind the probe is not an nRF54L (CTRL-AP IDR ${hex8(ctrlIdr)}).`,
        );
      }
      const csw = await swd.readAp(MEM_AP, AP_CSW);
      const s: Session = { transport, swd, locked: (csw & CSW_DEVICE_EN) === 0, halted: false };
      if (!s.locked) await this.#checkChip(s);
      this.#session = s;
      return s;
    } catch (e) {
      await transport.close().catch(() => undefined);
      throw this.#map(e, "NRF54_CONNECT_FAILED", "Could not connect to the nRF54L15");
    }
  }

  async #checkChip(s: Session): Promise<void> {
    const part = await s.swd.read32(FICR_PART);
    if (part !== PART_N54L15) {
      throw this.#err("NRF54_WRONG_CHIP", `This is not an nRF54L15 (FICR PART ${hex8(part)}).`);
    }
    const kb = await s.swd.read32(FICR_RRAM_KB);
    if (kb * 1024 !== this.board.flashSize) {
      throw this.#err(
        "NRF54_RRAM_MISMATCH",
        `This chip has ${String(kb)} KB of RRAM, but ${this.board.name} has ${String(this.board.flashSize / 1024)} KB.`,
      );
    }
    const [lo, hi] = await s.swd.readWords(FICR_DEVICEID0, 2);
    const id = hex8(hi ?? 0) + hex8(lo ?? 0);
    if (this.#deviceId !== null && id !== this.#deviceId) {
      throw this.#err(
        "DEVICE_CHANGED",
        "A different device answered after reconnecting (its FICR device ID differs).",
      );
    }
    this.#deviceId = id;
  }

  async #unlocked(ctx: RunCtx): Promise<Session> {
    const s = await this.#connect(ctx);
    if (s.locked) {
      throw this.#err(
        "NRF54_LOCKED",
        "The nRF54L15's debug access is locked (APPROTECT). Only Recover (a full chip erase, which wipes everything) can unlock it.",
      );
    }
    return s;
  }

  /** Halt the core so nothing else touches RRAM while it is read or written. */
  async #halted(ctx: RunCtx): Promise<Session> {
    const s = await this.#unlocked(ctx);
    if (s.halted) return s;
    await s.swd.write32(DHCSR, DHCSR_HALT);
    await this.#pollBus(s, DHCSR, DHCSR_S_HALT, "halting the core");
    s.halted = true;
    return s;
  }

  async #pollBus(s: Session, addr: number, mask: number, what: string): Promise<void> {
    for (let i = 0; i < this.#t.busPolls; i++) {
      if ((await s.swd.read32(addr)) & mask) return;
    }
    throw this.#err("NRF54_TIMEOUT", `Timed out ${what}.`);
  }

  /**
   * Wait until DHCSR shows that the core went through reset (S_RESET_ST, cleared by reading it)
   * and is out of it again (the next read shows it clear). `seen`: the reset is already known to
   * have happened (an unacknowledged AIRCR write).
   */
  async #waitReset(s: Session, seen: boolean): Promise<void> {
    for (let i = 0; i < this.#t.busPolls; i++) {
      let v: number;
      try {
        v = await s.swd.read32(DHCSR);
      } catch (e) {
        // The access can fail while the system is in reset; Swd has cleared the error state.
        if (!(e instanceof DapTransferError)) throw e;
        seen = true;
        continue;
      }
      if (v & DHCSR_S_RESET_ST) seen = true;
      else if (seen) return;
    }
    throw this.#err("NRF54_TIMEOUT", "Timed out waiting for the chip to reset.");
  }

  async #drop(s: Session): Promise<void> {
    if (this.#session === s) this.#session = null;
    // Best effort: the link may already be gone, and there is nothing left to do with it.
    await s.swd.disconnect().catch(() => undefined);
    await s.transport.close().catch(() => undefined);
  }

  // ---- RRAM primitives -------------------------------------------------------------------------

  #file(name: BackupFileName): BackupFile {
    const f = this.board.backupFiles.find((x) => x.name === name);
    if (f?.space !== "rram") {
      throw this.#err("BAD_FILE", `${name} is not an RRAM file of ${this.board.name}.`);
    }
    if (f.addr < 0 || f.size <= 0 || f.addr + f.size > this.board.flashSize) {
      throw this.#err("BAD_RANGE", `${name} lies outside the RRAM.`);
    }
    return f;
  }

  async #readRange(
    s: Session,
    addr: number,
    len: number,
    step: string,
    ctx: RunCtx,
    progress: { base: number; total: number } = { base: 0, total: len },
  ): Promise<Uint8Array> {
    const out = new Uint8Array(len);
    for (let off = 0; off < len; off += WINDOW) {
      this.#checkAbort(ctx);
      const n = Math.min(WINDOW, len - off);
      const w = await s.swd.readWords(addr + off, n / 4);
      putWords(w, out, off);
      w.fill(0);
      ctx.progress({ step, done: progress.base + off + n, total: progress.total });
    }
    return out;
  }

  /** Write one sector through RRAMC's write buffer, then wait for the buffer and RRAMC. */
  async #writeSector(s: Session, addr: number, data: Uint8Array): Promise<void> {
    const w = toWords(data);
    try {
      this.#wrote = true; // from here RRAM may have changed
      await s.swd.writeWords(addr, w);
      await s.swd.write32(RRAMC_TASKS_COMMITWRITEBUF, 1);
      await this.#pollBus(s, RRAMC_BUFSTATUS_WRITEBUFEMPTY, 1, "committing the RRAM write buffer");
      await this.#pollBus(s, RRAMC_READY, 1, "waiting for the RRAM controller");
    } finally {
      w.fill(0);
    }
  }

  /** Run `fn` with RRAMC writes enabled (buffered), and disable them again in any case. */
  async #writeEnabled<T>(s: Session, fn: () => Promise<T>): Promise<T> {
    await s.swd.write32(RRAMC_CONFIG, CONFIG_WEN_BUFFERED);
    let r: T;
    try {
      r = await fn();
    } catch (e) {
      // The original error is what matters; a failed disable is secondary to it.
      await s.swd.write32(RRAMC_CONFIG, 0).catch(() => undefined);
      throw e;
    }
    await s.swd.write32(RRAMC_CONFIG, 0);
    return r;
  }

  /**
   * Make each sector equal its data: read it (unless `erased`: it is 0xFF), write it if it differs,
   * read it back and compare.
   * Returns the number of sectors written.
   */
  async #syncSectors(
    s: Session,
    sectors: Sector[],
    step: string,
    ctx: RunCtx,
    progress: { base: number; total: number },
    erased = false,
  ): Promise<number> {
    let written = 0;
    let done = progress.base;
    const blank = new Uint8Array(SECTOR).fill(0xff);
    for (const sec of sectors) {
      this.#checkAbort(ctx);
      // Right after ERASEALL every sector is 0xFF: no need to read it first.
      const have = erased
        ? blank
        : await this.#readRange(s, sec.addr, SECTOR, step, ctx, {
            base: done,
            total: progress.total,
          });
      const same = equal(have, sec.data);
      if (!erased) have.fill(0);
      if (!same) {
        await this.#writeSector(s, sec.addr, sec.data);
        const back = await this.#readRange(s, sec.addr, SECTOR, step, ctx, {
          base: done,
          total: progress.total,
        });
        const ok = equal(back, sec.data);
        back.fill(0);
        if (!ok) {
          throw this.#err(
            "NRF54_VERIFY_FAILED",
            `Read-back of the sector at 0x${sec.addr.toString(16)} does not match what was written.`,
          );
        }
        written++;
      }
      done += SECTOR;
      ctx.progress({ step, done, total: progress.total });
    }
    return written;
  }

  async #clearBootMarker(s: Session): Promise<void> {
    await s.swd.write32(GPREGRET1, 0);
    await s.swd.write32(MARKER, 0);
  }

  // ---- DeviceDriver ----------------------------------------------------------------------------

  async identify(ctx: RunCtx): Promise<Identity> {
    return this.#guard("NRF54_IDENTIFY_FAILED", "Identify", async () => {
      const s = await this.#connect(ctx);
      const base = {
        chip: this.board.chip,
        board: this.board.name,
        source: "web flasher (SWD over the on-board CMSIS-DAP probe, WebUSB)",
      };
      const probeFact = {
        label: "Probe",
        value: `CMSIS-DAP v2, ${String(s.transport.packetSize)}-byte packets`,
      };
      if (s.locked) {
        const ep = await s.swd.readAp(CTRL_AP, CTRL_ERASEPROTECT_STATUS);
        if (ep & 1) throw this.#eraseProtected();
        return {
          ...base,
          deviceId: null,
          firmware: "unknown",
          facts: [
            { label: "Chip", value: "nRF54L (locked: details unreadable)" },
            {
              label: "Debug access",
              value: "Locked (APPROTECT). Recover (full chip erase) is the only way in.",
            },
            probeFact,
          ],
        };
      }
      const [sp, resetVec] = await s.swd.readWords(this.board.app.addr, 2);
      const blank = sp === 0xffff_ffff && resetVec === 0xffff_ffff;
      return {
        ...base,
        deviceId: this.#deviceId,
        firmware: blank ? "blank" : "unknown",
        facts: [
          { label: "Chip", value: "nRF54L15" },
          { label: "Device ID", value: this.#deviceId ?? "" },
          { label: "RRAM", value: `${String(this.board.flashSize / 1024)} KB` },
          { label: "Debug access", value: "Open" },
          { label: "App area", value: blank ? "Blank (erased)" : "Programmed" },
          probeFact,
        ],
      };
    });
  }

  #eraseProtected(): DeviceError {
    return this.#err(
      "NRF54_ERASEPROTECT",
      "This nRF54L15 has erase protection on: neither this flasher nor a debugger can erase or unlock it without the key its firmware set. Nothing was changed.",
    );
  }

  async read(files: BackupFileName[], ctx: RunCtx): Promise<Map<BackupFileName, Uint8Array>> {
    const list = files.map((n) => this.#file(n));
    return this.#guard("NRF54_READ_FAILED", "Read", async () => {
      const total = list.reduce((a, f) => a + f.size, 0);
      const s = await this.#halted(ctx);
      const out = new Map<BackupFileName, Uint8Array>();
      let base = 0;
      for (const f of list) {
        out.set(
          f.name,
          await this.#readRange(s, f.addr, f.size, `Reading ${f.name}`, ctx, { base, total }),
        );
        base += f.size;
      }
      return out;
    });
  }

  #sectorsOf(f: BackupFile, data: Uint8Array): Sector[] {
    if (data.length !== f.size) {
      throw this.#err(
        "BAD_SIZE",
        `${f.name} must be ${String(f.size)} bytes, got ${String(data.length)}.`,
      );
    }
    if (f.addr % SECTOR !== 0 || f.size % SECTOR !== 0) {
      throw this.#err("BAD_RANGE", `${f.name} is not a whole number of 4 KiB sectors.`);
    }
    const out: Sector[] = [];
    for (let off = 0; off < f.size; off += SECTOR) {
      out.push({ addr: f.addr + off, data: data.subarray(off, off + SECTOR) });
    }
    return out;
  }

  async writeData(
    w: { file: BackupFileName; data: Uint8Array }[],
    ctx: RunCtx,
    o: WriteOptions = {},
  ): Promise<void> {
    const items = w.map((x) => {
      const f = this.#file(x.file);
      return { f, sectors: this.#sectorsOf(f, x.data) };
    });
    await this.#guard("NRF54_WRITE_FAILED", "Write", async () => {
      const s = await this.#halted(ctx);
      const total = items.reduce((a, x) => a + x.f.size, 0);
      let base = 0;
      await this.#writeEnabled(s, async () => {
        for (const { f, sectors } of items) {
          const n = await this.#syncSectors(
            s,
            sectors,
            `Writing ${f.name}`,
            ctx,
            { base, total },
            o.skipPreRead === true,
          );
          ctx.log("info", `${f.name}: ${String(n)} of ${String(sectors.length)} sectors differed.`);
          base += f.size;
        }
      });
      // A whole-image restore is a new image: the next boot must not see a stale marker (xtask restore).
      if (items.some((x) => x.f.name === "full.bin")) await this.#clearBootMarker(s);
    });
  }

  async eraseData(files: BackupFileName[], ctx: RunCtx): Promise<void> {
    const items = files.map((n) => {
      const f = this.#file(n);
      return { f, sectors: this.#sectorsOf(f, new Uint8Array(f.size).fill(0xff)) };
    });
    await this.#guard("NRF54_ERASE_FAILED", "Erase", async () => {
      const s = await this.#halted(ctx);
      const total = items.reduce((a, x) => a + x.f.size, 0);
      let base = 0;
      await this.#writeEnabled(s, async () => {
        for (const { f, sectors } of items) {
          const n = await this.#syncSectors(s, sectors, `Erasing ${f.name}`, ctx, { base, total });
          ctx.log("info", `${f.name}: ${String(n)} of ${String(sectors.length)} sectors erased.`);
          base += f.size;
        }
      });
    });
  }

  /** The 4 KiB sectors an image touches, each padded with 0xFF where the image has no bytes. */
  #imageSectors(spans: { addr: number; data: Uint8Array }[]): Sector[] {
    const app = this.board.app;
    const sorted = [...spans].sort((a, b) => a.addr - b.addr);
    let end = -1;
    for (const sp of sorted) {
      const last = sp.addr + sp.data.length;
      if (
        !Number.isInteger(sp.addr) ||
        sp.data.length === 0 ||
        sp.addr < app.addr ||
        last > app.addr + app.len
      ) {
        throw this.#err(
          "BAD_IMAGE",
          `The image has data at 0x${sp.addr.toString(16)}+${String(sp.data.length)}, outside the app area 0x${app.addr.toString(16)}..0x${(app.addr + app.len).toString(16)}.`,
        );
      }
      if (sp.addr < end) {
        throw this.#err("BAD_IMAGE", `The image writes 0x${sp.addr.toString(16)} twice.`);
      }
      end = last;
    }
    const map = new Map<number, Uint8Array>();
    for (const sp of sorted) {
      for (let a = sp.addr; a < sp.addr + sp.data.length;) {
        const base = a - (a % SECTOR);
        let sec = map.get(base);
        if (!sec) {
          sec = new Uint8Array(SECTOR).fill(0xff);
          map.set(base, sec);
        }
        const n = Math.min(base + SECTOR, sp.addr + sp.data.length) - a;
        sec.set(sp.data.subarray(a - sp.addr, a - sp.addr + n), a - base);
        a += n;
      }
    }
    return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([addr, data]) => ({ addr, data }));
  }

  async install(img: InstallImage, ctx: RunCtx): Promise<void> {
    if (img.kind !== "nrf54") {
      throw this.#err("BAD_IMAGE", `An nRF54L15 cannot install a ${img.kind} image.`);
    }
    const sectors = this.#imageSectors(img.spans);
    try {
      await this.#guard("NRF54_INSTALL_FAILED", "Install", async () => {
        const s = await this.#halted(ctx);
        const total = sectors.length * SECTOR;
        const n = await this.#writeEnabled(s, () =>
          this.#syncSectors(s, sectors, "Writing the firmware", ctx, { base: 0, total }),
        );
        ctx.log("info", `Firmware: ${String(n)} of ${String(sectors.length)} sectors differed.`);
        await this.#clearBootMarker(s);
      });
    } finally {
      for (const sec of sectors) sec.data.fill(0);
    }
  }

  async eraseChip(ctx: RunCtx): Promise<void> {
    await this.#guard("NRF54_ERASEALL_FAILED", "Erase chip", async () => {
      const s = await this.#connect(ctx);
      const ep = await s.swd.readAp(CTRL_AP, CTRL_ERASEPROTECT_STATUS);
      if (ep & 1) throw this.#eraseProtected();
      this.#checkAbort(ctx);
      const step = "Erasing the whole chip";
      const polls = Math.max(1, Math.ceil(this.#t.eraseAllTimeoutMs / Math.max(1, this.#t.pollMs)));
      this.#wrote = true;
      for (let attempt = 1; attempt <= ERASEALL_ATTEMPTS; attempt++) {
        ctx.progress({ step, done: attempt - 1, total: ERASEALL_ATTEMPTS });
        await s.swd.writeAp(CTRL_AP, CTRL_ERASEALL, 1);
        let status = ERASEALL_BUSY;
        for (let i = 0; i < polls && status === ERASEALL_BUSY; i++) {
          status = await s.swd.readAp(CTRL_AP, CTRL_ERASEALLSTATUS);
          if (status === ERASEALL_BUSY) await this.#sleep(this.#t.pollMs);
        }
        if (status === ERASEALL_BUSY) {
          throw this.#err("NRF54_TIMEOUT", "The chip erase did not finish in time.");
        }
        if (status === ERASEALL_READY_TO_RESET) {
          await s.swd.writeAp(CTRL_AP, CTRL_RESET, RESET_HARD);
          await s.swd.writeAp(CTRL_AP, CTRL_RESET, RESET_NONE);
          ctx.progress({ step, done: ERASEALL_ATTEMPTS, total: ERASEALL_ATTEMPTS });
          // The chip restarted erased; the next call powers the debug port up again.
          await this.#drop(s);
          return;
        }
        ctx.log(
          "warn",
          `Chip erase attempt ${String(attempt)} ended with status ${String(status)}; pin reset and retry.`,
        );
        await s.swd.writeAp(CTRL_AP, CTRL_RESET, RESET_PIN);
        await s.swd.writeAp(CTRL_AP, CTRL_RESET, RESET_NONE);
      }
      await this.#drop(s);
      throw this.#err(
        "NRF54_ERASEALL_FAILED",
        `The chip erase failed ${String(ERASEALL_ATTEMPTS)} times. Unplug the board, plug it back in and retry.`,
      );
    });
  }

  async reset(ctx: RunCtx): Promise<void> {
    await this.#guard("NRF54_RESET_FAILED", "Reset", async () => {
      const s = await this.#connect(ctx);
      if (s.locked) {
        await s.swd.writeAp(CTRL_AP, CTRL_RESET, RESET_HARD);
        await s.swd.writeAp(CTRL_AP, CTRL_RESET, RESET_NONE);
      } else {
        // SYSRESETREQ while the core is still halted, so the old image never runs again on RRAM
        // that was just rewritten; debug is released only once the reset has happened (probe-rs
        // reset_system / debug_core_stop order). Releasing first let the old image run briefly.
        let acked = true;
        try {
          await s.swd.write32(AIRCR, AIRCR_SYSRESETREQ);
        } catch (e) {
          if (!(e instanceof DapTransferError)) throw e;
          // The core may reset before the write is acknowledged. SYSRESETREQ does not reset the
          // debug port, so it must still answer; if it does not, that error is the one reported.
          ctx.log("info", "The reset write was not acknowledged; checking the debug port.");
          await s.swd.powerUp();
          acked = false;
        }
        await this.#waitReset(s, !acked);
        await s.swd.write32(DHCSR, DHCSR_RELEASE);
      }
      s.halted = false;
      await this.#drop(s);
    });
  }

  async close(): Promise<void> {
    const s = this.#session;
    this.#device = null;
    if (!s) return;
    // A core halted for a read-only job is let go; after writes it stays halted (the image may be
    // half written) until reset() or a power cycle.
    if (s.halted && !this.#wrote) await s.swd.write32(DHCSR, DHCSR_RELEASE).catch(() => undefined);
    await this.#drop(s);
  }
}
