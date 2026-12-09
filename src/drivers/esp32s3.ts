// ESP32-S3 driver on esptool-js (FLASHER-DESIGN.md, "Esp32s3").
//
// Facts it relies on (FLASHER-RESEARCH.md, spike):
// - readFlash is reliable at about 145 KiB/s over USB-Serial-JTAG and a baud change does not help,
//   so the baud is never changed. Reads go in 1 MiB windows so progress and abort work.
// - esptool-js has no region erase: erasing a region is writing 0xFF over it.
// - After hard_reset the SerialPort is lost in Chrome; the port is re-acquired through PortBroker.
//
// Device state in DeviceError: "untouched" until the first call that can change flash is issued,
// "interrupted" from then on.
//
// Payload bytes are never logged; only names, addresses and lengths.
import type { BackupFile, BackupFileName, BoardInfo, Region, TableKind } from "../wasm/types";
import { PortBroker, waitGone } from "../transport/serial";
import { USB_IDS } from "../transport/usb-ids";
import {
  APP_DESC_LEN,
  APP_DESC_OFFSET,
  OTADATA_ENTRY,
  bootPartition,
  descVersion,
  otadataPartition,
  parseAppDesc,
  parsePartitions,
} from "./esp-appdesc";
import { md5Hex } from "./md5";
import { firmwareText } from "./node-version";
import {
  DeviceError,
  type DeviceDriver,
  type DeviceState,
  type Identity,
  type InstallImage,
  type NodeVersion,
  type RunCtx,
  type WriteOptions,
} from "./types";
import { boardLabel, isAborted, restate, sha256Hex } from "./util";

export const SECTOR = 0x1000;
export const WINDOW = 0x10_0000; // 1 MiB
const TABLE_ADDR = 0x8000;
const TABLE_LEN = 0x1000;
const BAUD = 115200;

/** The slice of esptool-js's ESPLoader this driver calls (what tests fake). */
export interface EspLoaderLike {
  readonly chip: { readonly CHIP_NAME: string; readMac(loader: EspLoaderLike): Promise<string> };
  main(mode?: "default_reset"): Promise<string>;
  detectFlashSize(): Promise<string | undefined>;
  readFlash(
    addr: number,
    size: number,
    onPacket?: (packet: Uint8Array, progress: number, total: number) => void,
  ): Promise<Uint8Array>;
  writeFlash(o: {
    fileArray: { data: Uint8Array; address: number }[];
    flashMode: "keep";
    flashFreq: "keep";
    flashSize: "keep";
    eraseAll: boolean;
    compress: boolean;
    reportProgress?: (fileIndex: number, written: number, total: number) => void;
    calculateMD5Hash?: (image: Uint8Array) => string;
  }): Promise<void>;
  eraseFlash(): Promise<unknown>;
  after(mode: "hard_reset"): Promise<void>;
}
export interface EspTransportLike {
  disconnect(): Promise<void>;
}
export interface EspSession {
  loader: EspLoaderLike;
  transport: EspTransportLike;
}
/** Builds a loader on a port. The default wraps the real esptool-js module; tests pass a fake. */
export type EspSessionFactory = (port: SerialPort) => Promise<EspSession>;

/** The real esptool-js, loaded on first use so the module stays out of the initial bundle. */
export const realEspSession: EspSessionFactory = async (port) => {
  const m = await import("esptool-js");
  const transport = new m.Transport(port);
  const loader = new m.ESPLoader({
    transport,
    baudrate: BAUD,
    romBaudrate: BAUD,
    // esptool-js's chatter (progress lines, register values) is not shown; errors are thrown.
    terminal: { clean: () => undefined, write: () => undefined, writeLine: () => undefined },
  });
  return { loader, transport };
};

/** The em-web functions this driver uses. */
export interface EspEm {
  espTableKind(board: string, table: Uint8Array): TableKind;
}

export interface Esp32s3Options {
  broker?: PortBroker;
  session?: EspSessionFactory;
  /** How long reset() waits for the port to reappear on its own before asking. Default 8000 ms. */
  reacquireGraceMs?: number;
}

function parseFlashSize(s: string): number | null {
  const m = /^(\d+)(KB|MB)/.exec(s);
  if (!m) return null;
  return Number(m[1]) * (m[2] === "MB" ? 1 << 20 : 1 << 10);
}

function fmtSize(n: number): string {
  return n >= 1 << 20 ? `${String(n / (1 << 20))} MB` : `${String(n / (1 << 10))} KB`;
}

function normalizeMac(raw: string): string | null {
  const h = raw.replaceAll(":", "").toUpperCase();
  return /^[0-9A-F]{12}$/.test(h) ? h : null;
}

function colonMac(id: string): string {
  return id.match(/../g)?.join(":") ?? id;
}

interface Run {
  start: number; // offset in the file
  end: number;
}

/** Changed sectors of `want` against `have`, merged into runs of at most WINDOW bytes. */
export function changedRuns(have: Uint8Array, want: Uint8Array): Run[] {
  const runs: Run[] = [];
  let cur: Run | null = null;
  for (let off = 0; off < want.length; off += SECTOR) {
    const end = Math.min(off + SECTOR, want.length);
    let same = true;
    for (let i = off; i < end; i++) {
      if (have[i] !== want[i]) {
        same = false;
        break;
      }
    }
    if (same) {
      cur = null;
    } else if (cur && cur.end === off && end - cur.start <= WINDOW) {
      cur.end = end;
    } else {
      cur = { start: off, end };
      runs.push(cur);
    }
  }
  return runs;
}

export class Esp32s3 implements DeviceDriver {
  readonly caps = { appReadable: true, eraseChip: true } as const;
  readonly #em: EspEm;
  readonly #broker: PortBroker;
  readonly #factory: EspSessionFactory;
  readonly #grace: number;
  readonly #filters: SerialPortFilter[] = [
    { usbVendorId: USB_IDS.esp32s3UsbJtag.vid, usbProductId: USB_IDS.esp32s3UsbJtag.pid },
  ];
  #port: SerialPort | null = null;
  #session: EspSession | null = null;
  #mac: string | null = null;
  #wrote = false;
  /** The partition table identify read last. */
  #table: Uint8Array | null = null;

  constructor(
    readonly board: BoardInfo,
    em: EspEm,
    o: Esp32s3Options = {},
  ) {
    this.#em = em;
    this.#broker = o.broker ?? new PortBroker();
    this.#factory = o.session ?? realEspSession;
    this.#grace = o.reacquireGraceMs ?? 8000;
  }

  get #state(): DeviceState {
    return this.#wrote ? "interrupted" : "untouched";
  }

  // ---- errors ------------------------------------------------------------------------------

  #err(code: string, message: string, cause?: unknown): DeviceError {
    return new DeviceError(code, this.#state, message, cause === undefined ? undefined : { cause });
  }

  /** Turn whatever esptool-js or the browser threw into a DeviceError carrying the right state. */
  #map(e: unknown, code: string, what: string): DeviceError {
    if (e instanceof DeviceError) return restate(e, this.#state);
    const msg = e instanceof Error ? e.message : String(e);
    const name = e instanceof Error ? e.name : "";
    if (name === "TimeoutError") {
      return this.#err("ESP_TIMEOUT", `${what}: the chip stopped answering.`, e);
    }
    if (name === "NetworkError" || /device has been lost|port.*(closed|lost)/i.test(msg)) {
      return this.#err("SERIAL_LOST", `${what}: the device went away.`, e);
    }
    if (/md5/i.test(msg)) {
      return this.#err(
        "ESP_VERIFY_FAILED",
        `${what}: the chip's MD5 of the written data differs.`,
        e,
      );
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

  // ---- connection --------------------------------------------------------------------------

  async #connect(ctx: RunCtx): Promise<EspSession> {
    if (this.#session) return this.#session;
    this.#checkAbort(ctx);
    const port =
      this.#port ??
      (await this.#broker.get(this.#filters, ctx, {
        purpose: `Choose the ${boardLabel(this.board.name)} in the browser's list, then press Connect.`,
        state: this.#state,
      }));
    this.#port = port;
    let session: EspSession | null = null;
    try {
      session = await this.#factory(port);
      await session.loader.main("default_reset");
      if (session.loader.chip.CHIP_NAME !== "ESP32-S3") {
        throw this.#err(
          "ESP_WRONG_CHIP",
          `This is a ${session.loader.chip.CHIP_NAME}, not an ESP32-S3.`,
        );
      }
      const mac = normalizeMac(await session.loader.chip.readMac(session.loader));
      if (mac === null) throw this.#err("ESP_MAC_UNREADABLE", "The chip's MAC could not be read.");
      if (this.#mac !== null && mac !== this.#mac) {
        throw this.#err(
          "DEVICE_CHANGED",
          "A different device answered after reconnecting (its MAC differs). Nothing was changed on it.",
        );
      }
      this.#mac = mac;
    } catch (e) {
      if (session) await session.transport.disconnect().catch(() => undefined);
      throw this.#map(
        e,
        "ESP_CONNECT_FAILED",
        "Could not connect to the chip (hold BOOT while plugging in, then retry)",
      );
    }
    this.#session = session;
    return session;
  }

  // ---- flash primitives --------------------------------------------------------------------

  async #readRange(
    s: EspSession,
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
      const win = await s.loader.readFlash(addr + off, n, (_p, got) => {
        ctx.progress({ step, done: progress.base + off + got, total: progress.total });
      });
      if (win.length !== n) {
        throw this.#err(
          "ESP_SHORT_READ",
          `Read 0x${addr.toString(16)}: got ${String(win.length)} of ${String(n)} bytes.`,
        );
      }
      out.set(win, off);
      ctx.progress({ step, done: progress.base + off + n, total: progress.total });
    }
    return out;
  }

  async #writeRun(
    s: EspSession,
    addr: number,
    data: Uint8Array,
    step: string,
    ctx: RunCtx,
    progress: { base: number; total: number },
  ): Promise<void> {
    this.#checkAbort(ctx);
    this.#wrote = true; // from here the flash may have changed
    await s.loader.writeFlash({
      fileArray: [{ data, address: addr }],
      flashMode: "keep",
      flashFreq: "keep",
      flashSize: "keep",
      eraseAll: false,
      compress: true,
      reportProgress: (_i, written, total) => {
        const frac = total === 0 ? 1 : written / total;
        ctx.progress({
          step,
          done: progress.base + Math.floor(data.length * frac),
          total: progress.total,
        });
      },
      calculateMD5Hash: md5Hex,
    });
  }

  /** Write `data` at `addr` in WINDOW chunks, then read back and compare SHA-256. */
  async #writeAndVerify(
    s: EspSession,
    addr: number,
    data: Uint8Array,
    step: string,
    ctx: RunCtx,
  ): Promise<void> {
    const total = data.length * 2;
    for (let off = 0; off < data.length; off += WINDOW) {
      const chunk = data.subarray(off, Math.min(off + WINDOW, data.length));
      await this.#writeRun(s, addr + off, chunk, step, ctx, { base: off, total });
    }
    const back = await this.#readRange(s, addr, data.length, step, ctx, {
      base: data.length,
      total,
    });
    await this.#compare(addr, data, back);
  }

  async #compare(addr: number, want: Uint8Array, got: Uint8Array): Promise<void> {
    if ((await sha256Hex(want)) !== (await sha256Hex(got))) {
      throw this.#err(
        "ESP_VERIFY_FAILED",
        `Read-back at 0x${addr.toString(16)} (${String(want.length)} bytes) does not match what was written.`,
      );
    }
  }

  #file(name: BackupFileName): BackupFile {
    const f = this.board.backupFiles.find((x) => x.name === name);
    if (f?.space !== "esp-flash") {
      throw this.#err("BAD_FILE", `${name} is not a flash file of ${this.board.name}.`);
    }
    return f;
  }

  #checkRange(addr: number, len: number, aligned: boolean): void {
    if (
      !Number.isInteger(addr) ||
      addr < 0 ||
      len < 0 ||
      addr + len > this.board.flashSize ||
      (aligned && addr % SECTOR !== 0)
    ) {
      throw this.#err(
        "BAD_RANGE",
        `Range 0x${addr.toString(16)}+${String(len)} is outside the flash or not 4 KiB aligned.`,
      );
    }
  }

  // ---- DeviceDriver ------------------------------------------------------------------------

  async identify(ctx: RunCtx): Promise<Identity> {
    return this.#guard("ESP_IDENTIFY_FAILED", "Identify", async () => {
      const s = await this.#connect(ctx);
      const mac = this.#mac;
      if (mac === null) throw this.#err("ESP_MAC_UNREADABLE", "The chip's MAC could not be read.");

      const sizeText = await s.loader.detectFlashSize();
      const size = sizeText === undefined ? null : parseFlashSize(sizeText);
      if (size === null) {
        throw this.#err("ESP_FLASH_SIZE_UNKNOWN", "The flash size could not be detected.");
      }
      if (size !== this.board.flashSize) {
        throw this.#err(
          "ESP_FLASH_SIZE_MISMATCH",
          `This device has ${fmtSize(size)} of flash, but ${this.board.name} has ${fmtSize(this.board.flashSize)}. Is this the right board?`,
        );
      }

      const table = await this.#readRange(s, TABLE_ADDR, TABLE_LEN, "Reading partition table", ctx);
      this.#table = table;
      let kind: TableKind;
      try {
        kind = this.#em.espTableKind(this.board.name, table);
      } catch (e) {
        throw this.#err("ESP_TABLE_CLASSIFY", "The partition table could not be classified.", e);
      }
      const firmware: Identity["firmware"] =
        kind.kind === "ours" ? "embermesh" : kind.kind === "blank" ? "blank" : "foreign";
      const tableFact =
        kind.kind === "ours"
          ? "EmberMesh layout"
          : kind.kind === "blank"
            ? "Blank (erased)"
            : `Not EmberMesh: ${kind.why}`;
      return {
        chip: this.board.chip,
        board: this.board.name,
        deviceId: mac,
        firmware,
        facts: [
          { label: "Chip", value: "ESP32-S3" },
          { label: "MAC", value: colonMac(mac) },
          { label: "Flash", value: fmtSize(size) },
          { label: "Partition table", value: tableFact },
        ],
        source: "web flasher (esptool-js, USB Serial/JTAG)",
      };
    });
  }

  /**
   * Connect: the identify reads (chip, MAC, flash size, partition table) and the booted app's
   * descriptor (otadata and 0x70 bytes of the image), then a hard reset puts the node back to
   * running its app (esptool's connect had reset it into the ROM loader). No extra reset.
   */
  async connect(ctx: RunCtx): Promise<Identity> {
    const id = await this.identify(ctx);
    // Still in the ROM loader from identify: read the running app's descriptor (esp-appdesc.ts),
    // a few hundred bytes. A failure here is "version not reported", never a failed Connect.
    const version = id.firmware === "blank" ? null : await this.#readVersion(ctx);
    await this.reset(ctx);
    const fallback =
      id.firmware === "embermesh"
        ? "EmberMesh"
        : id.firmware === "blank"
          ? null
          : "Other firmware (not EmberMesh)";
    const value =
      fallback === null
        ? "Nothing installed (blank)"
        : version !== null || id.firmware === "embermesh"
          ? firmwareText(version, fallback)
          : fallback;
    return { ...id, facts: [...id.facts, { label: "Firmware", value }], version };
  }

  /** The booted app's descriptor version, or null (not EmberMesh's form, unreadable, absent). */
  async #readVersion(ctx: RunCtx): Promise<NodeVersion | null> {
    const s = this.#session;
    const table = this.#table;
    if (s === null || table === null) return null;
    try {
      const parts = parsePartitions(table);
      const od = otadataPartition(parts);
      let entries: Uint8Array[] | null = null;
      if (od !== null && od.size >= 2 * SECTOR) {
        entries = [];
        for (const at of [od.offset, od.offset + SECTOR]) {
          this.#checkRange(at, OTADATA_ENTRY, false);
          entries.push(await this.#readRange(s, at, OTADATA_ENTRY, "Reading otadata", ctx));
        }
      }
      const app = bootPartition(parts, entries);
      if (app === null) return null;
      const at = app.offset + APP_DESC_OFFSET;
      this.#checkRange(at, APP_DESC_LEN, false);
      const desc = parseAppDesc(
        await this.#readRange(s, at, APP_DESC_LEN, "Reading the app descriptor", ctx),
      );
      return desc === null ? null : descVersion(desc);
    } catch (e) {
      // A cancel still cancels; anything else only means no version.
      if (isAborted(ctx.signal)) throw this.#err("ABORTED", "Cancelled.", e);
      return null;
    }
  }

  async read(files: BackupFileName[], ctx: RunCtx): Promise<Map<BackupFileName, Uint8Array>> {
    return this.#guard("ESP_READ_FAILED", "Read", async () => {
      const list = files.map((n) => this.#file(n));
      const total = list.reduce((a, f) => a + f.size, 0);
      for (const f of list) this.#checkRange(f.addr, f.size, false);
      const s = await this.#connect(ctx);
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

  async writeData(
    w: { file: BackupFileName; data: Uint8Array }[],
    ctx: RunCtx,
    o: WriteOptions = {},
  ): Promise<void> {
    const items = w.map((x) => ({ f: this.#file(x.file), data: x.data }));
    for (const { f, data } of items) {
      if (data.length !== f.size) {
        throw this.#err(
          "BAD_SIZE",
          `${f.name} must be ${String(f.size)} bytes, got ${String(data.length)}.`,
        );
      }
      this.#checkRange(f.addr, f.size, true);
      if (f.size % SECTOR !== 0) {
        throw this.#err("BAD_RANGE", `${f.name} is not a whole number of 4 KiB sectors.`);
      }
    }
    await this.#guard("ESP_WRITE_FAILED", "Write", async () => {
      const s = await this.#connect(ctx);
      for (const { f, data } of items) {
        await this.#syncFile(s, f, data, `Writing ${f.name}`, ctx, o.skipPreRead === true);
      }
    });
  }

  async eraseData(files: BackupFileName[], ctx: RunCtx): Promise<void> {
    const items = files.map((n) => this.#file(n));
    for (const f of items) {
      this.#checkRange(f.addr, f.size, true);
      if (f.size % SECTOR !== 0) {
        throw this.#err("BAD_RANGE", `${f.name} is not a whole number of 4 KiB sectors.`);
      }
    }
    await this.#guard("ESP_ERASE_FAILED", "Erase", async () => {
      const s = await this.#connect(ctx);
      for (const f of items) {
        await this.#syncFile(s, f, new Uint8Array(f.size).fill(0xff), `Erasing ${f.name}`, ctx);
      }
    });
  }

  /** Make the file's region equal `data`: write changed sectors only, then verify by SHA-256. */
  async #syncFile(
    s: EspSession,
    f: BackupFile,
    data: Uint8Array,
    step: string,
    ctx: RunCtx,
    erased = false,
  ): Promise<void> {
    // Right after a chip erase the region is all 0xFF: no need to read it first.
    const have = erased
      ? new Uint8Array(f.size).fill(0xff)
      : await this.#readRange(s, f.addr, f.size, `${step} (comparing)`, ctx);
    const runs = changedRuns(have, data);
    const changed = runs.reduce((a, r) => a + (r.end - r.start), 0);
    ctx.log(
      "info",
      `${f.name}: ${String(changed / SECTOR)} of ${String(f.size / SECTOR)} sectors differ.`,
    );
    const total = changed * 2;
    let base = 0;
    for (const r of runs) {
      await this.#writeRun(s, f.addr + r.start, data.subarray(r.start, r.end), step, ctx, {
        base,
        total,
      });
      base += r.end - r.start;
    }
    // Unchanged sectors were just read and equal `data`; read back only what was written.
    const merged = have;
    let rb = changed;
    for (const r of runs) {
      const back = await this.#readRange(s, f.addr + r.start, r.end - r.start, step, ctx, {
        base: rb,
        total,
      });
      merged.set(back, r.start);
      rb += r.end - r.start;
    }
    await this.#compare(f.addr, data, merged);
  }

  async install(img: InstallImage, ctx: RunCtx): Promise<void> {
    if (img.kind !== "esp") {
      throw this.#err("BAD_IMAGE", `An ESP32-S3 cannot install a ${img.kind} image.`);
    }
    const steps: { addr: number; data: Uint8Array; name: string }[] = img.writes.map((x) => ({
      ...x,
      name: "image",
    }));
    if (img.blankOtadata) {
      const r: Region = img.blankOtadata;
      steps.push({ addr: r.addr, data: new Uint8Array(r.len).fill(0xff), name: "otadata" });
    }
    for (const x of steps) this.#checkRange(x.addr, x.data.length, true);
    await this.#guard("ESP_INSTALL_FAILED", "Install", async () => {
      const s = await this.#connect(ctx);
      for (const x of steps) {
        if (x.data.length === 0) continue;
        await this.#writeAndVerify(
          s,
          x.addr,
          x.data,
          `Writing ${x.name} at 0x${x.addr.toString(16)}`,
          ctx,
        );
      }
    });
  }

  async eraseChip(ctx: RunCtx): Promise<void> {
    await this.#guard("ESP_ERASE_FAILED", "Erase chip", async () => {
      const s = await this.#connect(ctx);
      this.#checkAbort(ctx);
      this.#wrote = true;
      ctx.progress({ step: "Erasing the whole chip", done: 0, total: 1 });
      await s.loader.eraseFlash();
      ctx.progress({ step: "Erasing the whole chip", done: 1, total: 1 });
    });
  }

  async reset(ctx: RunCtx): Promise<void> {
    const s = await this.#guard("ESP_RESET_FAILED", "Reset", () => this.#connect(ctx));
    const old = this.#port;
    await this.#guard("ESP_RESET_FAILED", "Reset", async () => {
      await s.loader.after("hard_reset");
    });
    // The port object is dead after the reset (Chrome): drop esptool's hold on it first.
    this.#session = null;
    await s.transport.disconnect().catch(() => undefined);
    await this.#guard("SERIAL_LOST", "Reconnect", async () => {
      if (old) {
        try {
          await waitGone(old, 3000, { signal: ctx.signal, state: this.#state });
        } catch (e) {
          // Not gone yet is fine (the same object may come back); a cancel is not.
          if (e instanceof DeviceError && e.code === "SERIAL_ABORTED") throw e;
        }
      }
      this.#port = await this.#broker.get(this.#filters, ctx, {
        purpose: `The ${boardLabel(this.board.name)} restarted. Choose it again in the list, then press Connect.`,
        graceMs: this.#grace,
        state: this.#state,
      });
    });
  }

  async close(): Promise<void> {
    const s = this.#session;
    this.#session = null;
    this.#port = null;
    if (s) await s.transport.disconnect().catch(() => undefined);
  }
}
