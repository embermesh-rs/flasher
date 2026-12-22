// ESP32-S3 driver on esptool-js (FLASHER-DESIGN.md, "Esp32s3").
//
// Facts it relies on (FLASHER-RESEARCH.md, spike):
// - readFlash is reliable at about 145 KiB/s over USB-Serial-JTAG and a baud change does not help,
//   so the baud is never changed there. Reads go in 1 MiB windows so progress and abort work.
// - esptool-js has no region erase: erasing a region is writing 0xFF over it.
// - After hard_reset the SerialPort is lost in Chrome; the port is re-acquired through PortBroker.
// - A board behind a USB-UART bridge (Heltec V3, CP2102; em-web's `usb` "uart-bridge") is the
//   exception to both: its line is a real UART, so the baud goes up once the stub runs, and its
//   port belongs to the bridge, so it stays through a chip reset and is kept. Bridges cannot be
//   told apart by USB, so the user always picks the port and the MAC is compared at every connect.
//
// The board checks (PSRAM, whose image the node runs) are em-web's, as in `cargo xtask`; see
// esp-board.ts. An em-web without them gets no board that needs them (catalog/policy.ts).
//
// Device state in DeviceError: "untouched" until the first call that can change flash is issued,
// "interrupted" from then on.
//
// Payload bytes are never logged; only names, addresses and lengths.
import { boardUi } from "../catalog/boards-ui";
import { espUncheckable } from "../catalog/policy";
import type {
  BackupFile,
  BackupFileName,
  BoardInfo,
  EspChecks,
  EspPsramCheck,
  Region,
  TableKind,
} from "../wasm/types";
import { PortBroker, sleep, waitGone } from "../transport/serial";
import { USB_IDS, isCp2102 } from "../transport/usb-ids";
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
import { readEspNode, type EspBoardEm, type EspNode } from "./esp-board";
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
/** The ROM loader's baud, and the one USB-Serial-JTAG keeps (it has no real one). */
const BAUD = 115200;
/** The baud behind a UART bridge once the stub runs: a rate every CP210x has. */
const BRIDGE_BAUD = 460800;
/** esptool-js's default (255 bytes) overruns at BRIDGE_BAUD. */
const BRIDGE_BUFFER = 16384;
/**
 * The hard reset behind a bridge: GPIO0 released (DTR off), EN low for 100 ms (RTS). esptool-js's
 * "hard_reset" only releases RTS, which resets nothing there.
 */
const BRIDGE_RESET = "D0|R1|W100|R0";
/** EFUSE_RD_MAC_SPI_SYS words 4 and 5: the in-package PSRAM (xtask's espflash.rs reads the same). */
const PSRAM_WORD4 = 0x6000_7054;
const PSRAM_WORD5 = 0x6000_7058;
/** How long letting go of a session waits: esptool-js waits for its streams without an end. */
const RELEASE_MS = 2000;
/** The chip on the port is not the board it should be: a bridge starts its app again. */
const WRONG_BOARD: readonly string[] = ["ESP_FLASH_SIZE_MISMATCH", "ESP_PSRAM_MISMATCH"];
/** Codes after which the link is not in step with the chip any more. */
const LINK_BROKEN: readonly string[] = ["ESP_TIMEOUT", "SERIAL_LOST", "ESP_SHORT_READ"];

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
  /** A register. As a signed 32-bit number, or (a short answer) not a number at all. */
  readReg(addr: number): Promise<unknown>;
  after(mode: "hard_reset" | "custom_reset", usingUsbOtg?: boolean, seq?: string): Promise<void>;
}
export interface EspTransportLike {
  disconnect(): Promise<void>;
}
export interface EspSession {
  loader: EspLoaderLike;
  transport: EspTransportLike;
}
/** Builds a loader on a port. The default wraps the real esptool-js module; tests pass a fake. */
export type EspSessionFactory = (port: SerialPort, o: EspLink) => Promise<EspSession>;
/** How the port reaches the chip. */
export interface EspLink {
  /** Through a USB-UART bridge, not the chip's own USB-Serial-JTAG. */
  bridge: boolean;
}

/** The serial settings for a link: esptool-js changes to `baudrate` once its stub runs. */
export function espLinkOptions(o: EspLink): {
  baudrate: number;
  romBaudrate: number;
  serialOptions?: { bufferSize: number };
} {
  return o.bridge
    ? {
        baudrate: BRIDGE_BAUD,
        romBaudrate: BAUD,
        serialOptions: { bufferSize: BRIDGE_BUFFER },
      }
    : { baudrate: BAUD, romBaudrate: BAUD };
}

/**
 * esptool-js's loader with register reads that check the status bytes of the answer, as its other
 * commands do: its own readReg takes the value of a failed read (0) for the register's.
 */
export function checkedLoader(m: Pick<typeof import("esptool-js"), "ESPLoader">) {
  return class extends m.ESPLoader {
    override async readReg(addr: number, timeout?: number): Promise<number> {
      const v = await this.checkCommand(
        "read register",
        this.ESP_READ_REG,
        this._intToByteArray(addr),
        undefined,
        undefined,
        timeout,
      );
      if (typeof v !== "number") throw new Error("The register read gave no value.");
      return v;
    }
  };
}

/** The real esptool-js, loaded on first use so the module stays out of the initial bundle. */
export const realEspSession: EspSessionFactory = async (port, link) => {
  const m = await import("esptool-js");
  const transport = new m.Transport(port);
  const loader = new (checkedLoader(m))({
    transport,
    ...espLinkOptions(link),
    // esptool-js's chatter (progress lines, register values) is not shown; errors are thrown.
    terminal: { clean: () => undefined, write: () => undefined, writeLine: () => undefined },
  });
  return { loader, transport };
};

/** The em-web functions this driver uses. */
export interface EspEm extends EspBoardEm {
  /** The board checks; null with an em-web that does not have them. */
  readonly espChecks: EspChecks | null;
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

/** The board names a PSRAM contradiction points to. */
function looksLike(c: Extract<EspPsramCheck, { kind: "contradiction" }>): string {
  return [c.looksLike, c.alsoLooksLike]
    .filter((b) => b !== null)
    .map(boardLabel)
    .join(" or ");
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
  readonly #filters: SerialPortFilter[];
  /** Behind a USB-UART bridge (Heltec V3), not the chip's own USB. */
  readonly #bridge: boolean;
  #port: SerialPort | null = null;
  #session: EspSession | null = null;
  #mac: string | null = null;
  #wrote = false;
  /** A write began and no reset has followed: the flash may be half written. */
  #unfinished = false;
  /** The partition table identify read last. */
  #table: Uint8Array | null = null;
  /** The start of the booted app, when identify's board gate read it. */
  #appHead: Uint8Array | null = null;

  constructor(
    readonly board: BoardInfo,
    em: EspEm,
    o: Esp32s3Options = {},
  ) {
    this.#em = em;
    this.#broker = o.broker ?? new PortBroker();
    this.#factory = o.session ?? realEspSession;
    this.#grace = o.reacquireGraceMs ?? 8000;
    this.#bridge = board.usb === "uart-bridge";
    const ids = board.usbIds ?? [];
    this.#filters = (ids.length > 0 ? ids : [USB_IDS.esp32s3UsbJtag]).map((id) => ({
      usbVendorId: id.vid,
      usbProductId: id.pid,
    }));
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
    // "Serial data stream stopped" is what esptool-js makes of an unplug. A silent chip gives it
    // too; taking that for a lost port only means the next try looks the port up again.
    if (
      name === "NetworkError" ||
      /device has been lost|port.*(closed|lost)|serial data stream stopped/i.test(msg)
    ) {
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
      const err = this.#map(e, code, what);
      // Whatever esptool-js or the browser threw, or a broken link: the session may be dead or out
      // of step, so the next call connects again (#mac stays, to compare).
      if (!(e instanceof DeviceError) || LINK_BROKEN.includes(err.code)) {
        const s = this.#session;
        this.#session = null;
        if (s) await this.#release(s);
        if (err.code === "SERIAL_LOST") this.#port = null;
        // Without the session startApp cannot reset a bridge board out of its loader.
        if (s) throw this.#withResetHint(err);
      }
      throw err;
    }
  }

  /** A bridge board left in the loader stays off the air until reset: say how (not mid-write). */
  #withResetHint(e: DeviceError): DeviceError {
    if (!this.#bridge || this.#unfinished) return e;
    return new DeviceError(
      e.code,
      e.state,
      `${e.message.replace(/\.?$/, ".")} Press RST to start its firmware again.`,
      { cause: e.cause },
    );
  }

  /** Let go of the port; a stream that never unlocks does not hold up the caller for good. */
  async #release(s: EspSession): Promise<void> {
    const done = new AbortController();
    await Promise.race([
      s.transport.disconnect().catch(() => undefined),
      sleep(RELEASE_MS, done.signal).catch(() => undefined),
    ]);
    done.abort();
  }

  #checkAbort(ctx: RunCtx): void {
    if (isAborted(ctx.signal)) throw this.#err("ABORTED", "Cancelled.");
  }

  // ---- connection --------------------------------------------------------------------------

  async #getPort(ctx: RunCtx): Promise<SerialPort> {
    const name = boardLabel(this.board.name);
    if (!this.#bridge) {
      return this.#broker.get(this.#filters, ctx, {
        purpose: `Choose the ${name} in the browser's list, then press Connect.`,
        state: this.#state,
      });
    }
    // Many devices have this bridge, and a remembered port does not say which one it is: ask.
    const listed = isCp2102(this.board)
      ? `"CP2102 USB to UART Bridge" (the ${name})`
      : `the USB to UART bridge of the ${name}`;
    const port = await ctx.ui.pickPort({
      purpose: `Choose ${listed} in the browser's list, then press Connect. Unplug other devices with that name first: the browser cannot tell them apart.`,
      filters: this.#filters,
    });
    this.#checkAbort(ctx);
    return port;
  }

  async #connect(ctx: RunCtx): Promise<EspSession> {
    if (this.#session) return this.#session;
    this.#checkAbort(ctx);
    if (espUncheckable(this.board, this.#em.espChecks !== null)) {
      throw this.#err(
        "ESP_BOARD_UNCHECKED",
        `This version of the site cannot check that a device is a ${boardLabel(this.board.name)}, so it does not connect to one.`,
      );
    }
    const port = this.#port ?? (await this.#getPort(ctx));
    this.#port = port;
    let session: EspSession | null = null;
    try {
      session = await this.#factory(port, { bridge: this.#bridge });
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
      if (session) {
        // Our own refusal (another chip, another device): behind a bridge, start its app again.
        if (this.#bridge && e instanceof DeviceError) await this.#restartBridge(session);
        await this.#release(session);
      }
      // The next try looks again: after an unplug this port object is dead, and behind a bridge
      // it may not be the board's.
      this.#port = null;
      const hint = boardUi(this.board.name)?.downloadMode ?? "hold BOOT while plugging in";
      const err = this.#map(
        e,
        "ESP_CONNECT_FAILED",
        `Could not connect to the chip (${hint}, then retry)`,
      );
      // connect's own reset puts the chip in its loader, before the sync that may then fail.
      throw session !== null && !(e instanceof DeviceError) ? this.#withResetHint(err) : err;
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
    this.#unfinished = true;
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

  // ---- board checks ------------------------------------------------------------------------

  /** One eFuse word as unsigned, or undefined when it could not be read (never 0 for that). */
  async #efuse(s: EspSession, addr: number, ctx: RunCtx): Promise<number | undefined> {
    let v: unknown;
    try {
      v = await s.loader.readReg(addr);
    } catch {
      // Unread is a warning, not a refusal, as in xtask; a cancel still cancels.
      v = undefined;
    }
    this.#checkAbort(ctx);
    return typeof v === "number" && Number.isInteger(v) ? v >>> 0 : undefined;
  }

  /**
   * The PSRAM in the chip's package against the board's. A contradiction refuses, before anything
   * else is read. Returns the fact to show, or null when em-web has nothing to check.
   */
  async #checkPsram(s: EspSession, ctx: RunCtx): Promise<{ label: string; value: string } | null> {
    const checks = this.#em.espChecks;
    if (checks === null || this.board.embeddedPsram == null) return null;
    const word4 = await this.#efuse(s, PSRAM_WORD4, ctx);
    const word5 = word4 === undefined ? undefined : await this.#efuse(s, PSRAM_WORD5, ctx);
    const got = word4 === undefined ? null : checks.espPsramCheck(this.board.name, word4, word5);
    if (got?.kind === "match") return { label: "PSRAM", value: got.found };
    if (got?.kind === "contradiction") {
      const like = looksLike(got);
      throw this.#err(
        "ESP_PSRAM_MISMATCH",
        `This is not a ${boardLabel(this.board.name)}: its chip has ${got.found}, that board has ${got.expected}.${like === "" ? "" : ` It looks like a ${like}, or another board with the same memory.`} Nothing was read or written. Choose the board you really have. ${this.#bridge ? "It was told to start its firmware again; if it does not, press its reset button." : "To start its firmware again, press its reset button or replug it."}`,
      );
    }
    ctx.log(
      "warn",
      `The chip's PSRAM could not be read, so it could not be compared with the ${boardLabel(this.board.name)}. Make sure this is the board you have.`,
    );
    return { label: "PSRAM", value: "Not read: make sure this is the board you chose" };
  }

  // ---- DeviceDriver ------------------------------------------------------------------------

  async identify(ctx: RunCtx): Promise<Identity> {
    try {
      return await this.#identify(ctx);
    } catch (e) {
      if (e instanceof DeviceError && WRONG_BOARD.includes(e.code)) await this.startApp();
      throw e;
    }
  }

  async #identify(ctx: RunCtx): Promise<Identity> {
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

      const psram = await this.#checkPsram(s, ctx);
      const table = await this.#readRange(s, TABLE_ADDR, TABLE_LEN, "Reading partition table", ctx);
      this.#table = table;
      let kind: TableKind;
      try {
        kind = this.#em.espTableKind(this.board.name, table);
      } catch (e) {
        throw this.#err("ESP_TABLE_CLASSIFY", "The partition table could not be classified.", e);
      }
      // Which board its firmware is for. A read that fails here fails the operation: the gate is
      // never skipped.
      const checks = this.#em.espChecks;
      const read = (addr: number, len: number): Promise<Uint8Array> =>
        this.#readRange(s, addr, len, "Reading which board the firmware is for", ctx);
      const got =
        checks === null ? null : await readEspNode(this.board, table, this.#em, checks, read);
      this.#appHead = got?.head ?? null;
      const node = got?.node ?? null;
      const firmware: Identity["firmware"] =
        kind.kind === "ours" ? "embermesh" : kind.kind === "blank" ? "blank" : "foreign";
      const tableFact =
        kind.kind === "ours"
          ? "EmberMesh layout"
          : kind.kind === "blank"
            ? "Blank (erased)"
            : node?.layout === "other"
              ? `EmberMesh layout of the ${node.layoutOf.map(boardLabel).join(" or ")}`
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
          ...(psram === null ? [] : [psram]),
          { label: "Partition table", value: tableFact },
          ...this.#boardFacts(node),
        ],
        source: this.#bridge
          ? "web flasher (esptool-js, USB-UART bridge)"
          : "web flasher (esptool-js, USB Serial/JTAG)",
        espNode: node,
        espTable: table,
      };
    });
  }

  /** Whose image the node runs, and what the person should check when nothing on it says so. */
  #boardFacts(node: EspNode | null): Identity["facts"] {
    const ui = boardUi(this.board.name);
    const made = node?.app.kind === "marked" ? node.app.board : null;
    const facts: Identity["facts"] = [];
    if (made !== null) facts.push({ label: "Firmware made for", value: boardLabel(made) });
    if (ui?.check !== undefined && made !== this.board.name) {
      facts.push({ label: "Check the board", value: ui.check });
    }
    if (ui?.antenna !== undefined) facts.push({ label: "Antenna", value: ui.antenna });
    return facts;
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
    const version = id.firmware === "blank" ? null : await this.#version(ctx);
    await this.reset(ctx);
    const fallback =
      id.firmware === "embermesh"
        ? "EmberMesh"
        : id.firmware === "blank"
          ? null
          : id.espNode?.layout === "other"
            ? "EmberMesh for another board"
            : "Other firmware (not EmberMesh)";
    const value =
      fallback === null
        ? "Nothing installed (blank)"
        : version !== null || id.firmware === "embermesh"
          ? firmwareText(version, fallback)
          : fallback;
    return { ...id, facts: [...id.facts, { label: "Firmware", value }], version };
  }

  /** From the app head identify read, if it read one; else read now. */
  async #version(ctx: RunCtx): Promise<NodeVersion | null> {
    const head = this.#appHead;
    if (head === null) return this.#readVersion(ctx);
    const desc = parseAppDesc(head.subarray(APP_DESC_OFFSET));
    return desc === null ? null : descVersion(desc);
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
      name: x.name ?? "image",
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
      this.#unfinished = true;
      ctx.progress({ step: "Erasing the whole chip", done: 0, total: 1 });
      await s.loader.eraseFlash();
      ctx.progress({ step: "Erasing the whole chip", done: 1, total: 1 });
    });
  }

  async reset(ctx: RunCtx): Promise<void> {
    const s = await this.#guard("ESP_RESET_FAILED", "Reset", () => this.#connect(ctx));
    const old = this.#port;
    await this.#guard("ESP_RESET_FAILED", "Reset", async () => {
      if (this.#bridge) await s.loader.after("custom_reset", undefined, BRIDGE_RESET);
      else await s.loader.after("hard_reset");
    });
    this.#unfinished = false;
    // The port object is dead after the reset (Chrome): drop esptool's hold on it first.
    this.#session = null;
    await this.#release(s);
    // The bridge has its own power and USB: its port is still there, and still the picked one.
    if (this.#bridge) return;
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

  /** Pulses EN through the bridge; best effort. */
  async #restartBridge(s: EspSession): Promise<void> {
    await s.loader.after("custom_reset", undefined, BRIDGE_RESET).catch(() => undefined);
  }

  /** As xtask's reset_refused: only a bridge can start the app without touching a register. */
  async startApp(): Promise<void> {
    const s = this.#session;
    if (!this.#bridge || s === null || this.#unfinished) return;
    this.#session = null;
    await this.#restartBridge(s);
    await this.#release(s);
  }

  async close(): Promise<void> {
    await this.startApp();
    const s = this.#session;
    this.#session = null;
    this.#port = null;
    if (s) await this.#release(s);
  }
}
