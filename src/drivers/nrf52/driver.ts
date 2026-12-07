// nRF52840 driver: serial DFU through the Adafruit bootloader, data through the maint tool image
// (FLASHER-DESIGN.md, "Nrf52", and Addendum item 10).
//
// The board moves through modes and the driver keeps track of where it is:
//   app --1200-baud touch--> bootloader --DFU maint--> maint --TO_BOOTLOADER--> bootloader
//       --DFU app--> app
// - identify: note the running app's USB ids (EmberMesh is 2fe3:0004/0006), touch, take the
//   bootloader port, then read INFO_UF2.TXT and CURRENT.UF2 from the bootloader drive. The drive's
//   Board-ID is the board check; CURRENT.UF2 gives app.bin, kept in memory. No writes.
// - read: app.bin from the drive; the other files through maint, entered once per driver session
//   (DFU maint, INFO checked against the host layout, which also gives the device id).
// - writeData / eraseData: WRITE_SECTOR of changed sectors only, then a SHA-256 compare.
// - install: from wherever the board is, get to the bootloader and DFU the package.
// - reset: put an app back (the last one installed, else the app read from the drive) when the
//   app area was replaced; otherwise ask for a reset button press to leave the bootloader.
//
// DeviceError state: "untouched" while the app runs (or nothing was done yet), "in-bootloader"
// once the bootloader port is in hand, "in-maint" while maint runs (data writes included: the
// node is still in maint and the same flow can finish), "interrupted" after a DFU that failed
// after START (the app area may be half written) until a later DFU completes.
//
// Payload bytes are never logged. CURRENT.UF2 is zeroed as soon as app.bin is cut out of it;
// app.bin, app packages and region buffers this driver owns are zeroed when done or on close().
import { VerifiedImage } from "../../catalog/manifest";
import {
  PortBroker,
  matchesFilters,
  touch1200,
  waitBack,
  waitGone,
  withPort,
  type SerialLike,
  type TouchOptions,
} from "../../transport/serial";
import { boardUsb, type BoardUsb } from "../../transport/usb-ids";
import type {
  BackupFile,
  BackupFileName,
  BoardInfo,
  BootInfo,
  MaintChecked,
  MaintRegion,
} from "../../wasm/types";
import {
  DeviceError,
  type DeviceDriver,
  type DeviceState,
  type Identity,
  type InstallImage,
  type RunCtx,
} from "../types";
import { DFU_BAUD, dfuSend, type DfuPackage, type DfuTiming } from "./dfu";
import { currentUf2Window, makeInitPacket, readDfuZip } from "./dfupkg";
import {
  MAINT_BAUD,
  MaintClient,
  PROTOCOL_VERSION,
  SECTOR,
  sha256Hex,
  syncRegion,
  writeDisabledText,
  type MaintCodec,
  type MaintTimeouts,
} from "./maint";

/** The em-web functions this driver calls. */
export interface Nrf52Em extends MaintCodec {
  parseBootInfo(text: string): BootInfo;
  checkBootInfo(board: string, info: BootInfo): "match" | "unknown";
  appFromCurrentUf2(board: string, current: Uint8Array): Uint8Array;
  classifyApp(board: string, app: Uint8Array): "embermesh" | "maint" | "wipe" | "foreign" | "blank";
  maintCheckInfo(board: string, infoPayload: Uint8Array, expectDevice: string | null): MaintChecked;
}

/** Where the driver gets the board's maint tool package (a manifest entry of kind maint-dfu). */
export interface Nrf52Tools {
  maint(board: string): Promise<VerifiedImage>;
}

export interface Nrf52Options {
  broker?: PortBroker;
  serial?: SerialLike;
  dfuTiming?: Partial<DfuTiming>;
  maintTimeouts?: Partial<MaintTimeouts>;
  touch?: Omit<TouchOptions, "signal" | "state">;
  /** How long to wait for a re-enumerated port before asking the user. Default 4000 ms. */
  portGraceMs?: number;
  /** How long to wait for a port to go away after a reset. Default 3000 ms. */
  goneMs?: number;
}

type Mode = "unknown" | "app" | "bootloader" | "maint";
type DfuLabel = Extract<InstallImage, { kind: "nrf-dfu" }>["label"];

const EMBERMESH_APP_PIDS: readonly number[] = [0x0004, 0x0006];
const EMBERMESH_VID = 0x2fe3;

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function emCode(e: unknown): string | null {
  return typeof e === "object" && e !== null && "code" in e && typeof e.code === "string"
    ? e.code
    : null;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function hex4(n: number | undefined): string {
  return n === undefined ? "????" : n.toString(16).padStart(4, "0");
}

function roundUp(n: number, to: number): number {
  return Math.ceil(n / to) * to;
}

interface UsbSeen {
  vid: number | undefined;
  pid: number | undefined;
}

export class Nrf52 implements DeviceDriver {
  readonly caps = { appReadable: true, eraseChip: false } as const;
  readonly #em: Nrf52Em;
  readonly #tools: Nrf52Tools;
  readonly #usb: BoardUsb;
  readonly #broker: PortBroker;
  readonly #serialOpt: SerialLike | undefined;
  readonly #dfuTiming: Partial<DfuTiming>;
  readonly #maintTimeouts: Partial<MaintTimeouts>;
  readonly #touch: Omit<TouchOptions, "signal" | "state">;
  readonly #grace: number;
  readonly #goneMs: number;

  #mode: Mode = "unknown";
  /** A DFU failed after START; cleared by the next DFU that completes. */
  #broken = false;
  /** Something was DFU'd this session, so the app area no longer holds what the drive showed. */
  #appAreaChanged = false;
  #bootPort: SerialPort | null = null;
  #maintPort: SerialPort | null = null;
  #bootInfo: BootInfo | null = null;
  #identity: Identity | null = null;
  #app: Uint8Array | null = null;
  /** The bond window as CURRENT.UF2 showed it at identify (null: the drive does not cover it). */
  #driveBond: Uint8Array | null = null;
  #appRestorable = false;
  #deviceId: string | null = null;
  #maintPkg: (DfuPackage & { sdReq: number[] }) | null = null;
  #appPkg: DfuPackage | null = null;

  constructor(
    readonly board: BoardInfo,
    em: Nrf52Em,
    tools: Nrf52Tools,
    o: Nrf52Options = {},
  ) {
    const usb = boardUsb(board.name);
    if (board.chip !== "nRF52840" || usb === null || usb.maint.length === 0) {
      throw new Error(`${board.name} is not an nRF52840 board this driver knows`);
    }
    this.#em = em;
    this.#tools = tools;
    this.#usb = usb;
    this.#serialOpt = o.serial;
    this.#broker = o.broker ?? new PortBroker(o.serial);
    this.#dfuTiming = o.dfuTiming ?? {};
    this.#maintTimeouts = o.maintTimeouts ?? {};
    this.#touch = o.touch ?? {};
    this.#grace = o.portGraceMs ?? 4000;
    this.#goneMs = o.goneMs ?? 3000;
  }

  /** The FICR device id (16 upper hex), known once maint has answered INFO. */
  get deviceId(): string | null {
    return this.#deviceId;
  }

  /**
   * A copy of the bond store as the bootloader's CURRENT.UF2 showed it at identify, for the
   * backup's cross-check against maint's bond.bin; null when the drive file does not cover it.
   */
  get bondFromDrive(): Uint8Array | null {
    return this.#driveBond?.slice() ?? null;
  }

  /** What INFO_UF2.TXT said at identify. */
  get bootInfo(): BootInfo | null {
    return this.#bootInfo;
  }

  get #state(): DeviceState {
    if (this.#broken) return "interrupted";
    switch (this.#mode) {
      case "bootloader":
        return "in-bootloader";
      case "maint":
        return "in-maint";
      default:
        return "untouched";
    }
  }

  // ---- errors and helpers ------------------------------------------------------------------

  #err(code: string, message: string, cause?: unknown): DeviceError {
    return new DeviceError(code, this.#state, message, cause === undefined ? undefined : { cause });
  }

  /** Any error as a DeviceError; one from a lower layer keeps its code and gets the current state. */
  #restate(e: unknown, code: string, what: string): DeviceError {
    if (e instanceof DeviceError) {
      return e.state === this.#state || e.state === "interrupted"
        ? e
        : new DeviceError(e.code, this.#state, e.message, { cause: e });
    }
    return this.#err(emCode(e) ?? code, `${what}: ${messageOf(e)}`, e);
  }

  #em_<T>(fn: () => T, code: string, what: string): T {
    try {
      return fn();
    } catch (e) {
      throw this.#err(emCode(e) ?? code, `${what}: ${messageOf(e)}`, e);
    }
  }

  #checkAbort(ctx: RunCtx): void {
    if (isAborted(ctx.signal)) throw this.#err("ABORTED", "Cancelled.");
  }

  #serial(): SerialLike {
    if (this.#serialOpt) return this.#serialOpt;
    if (typeof navigator !== "undefined" && "serial" in navigator) return navigator.serial;
    throw this.#err(
      "SERIAL_UNSUPPORTED",
      "Web Serial is not available in this browser (use Chrome or Edge).",
    );
  }

  /** The one granted, attached port matching `filters` right now, or null. */
  async #grantedUnique(filters: SerialPortFilter[]): Promise<SerialPort | null> {
    const ports = (await this.#serial().getPorts()).filter((p) => matchesFilters(p, filters));
    return ports.length === 1 ? (ports[0] ?? null) : null;
  }

  #getPort(filters: SerialPortFilter[], ctx: RunCtx, purpose: string): Promise<SerialPort> {
    return this.#broker.get(filters, ctx, {
      purpose,
      graceMs: this.#grace,
      state: this.#state,
      ...(this.#serialOpt ? { serial: this.#serialOpt } : {}),
    });
  }

  async #waitGone(port: SerialPort, ctx: RunCtx): Promise<void> {
    try {
      await waitGone(port, this.#goneMs, {
        serial: this.#serial(),
        signal: ctx.signal,
        state: this.#state,
      });
    } catch (e) {
      // Not gone yet is fine (the same object may come back); a cancel is not.
      if (e instanceof DeviceError && e.code === "SERIAL_ABORTED") throw e;
    }
  }

  #file(name: BackupFileName): BackupFile {
    const f = this.board.backupFiles.find((x) => x.name === name);
    if (f === undefined || (f.space !== "flash" && f.space !== "qspi")) {
      throw this.#err("BAD_FILE", `${name} is not a file of ${this.board.name}.`);
    }
    return f;
  }

  /** A data file (not app.bin) that can go through WRITE_SECTOR. */
  #dataFile(name: BackupFileName): BackupFile {
    if (name === "app.bin") {
      throw this.#err(
        "APP_NOT_WRITABLE",
        "app.bin is never written as data on an nRF52; it is installed through the bootloader.",
      );
    }
    const f = this.#file(name);
    if (f.size === 0 || f.size % SECTOR !== 0) {
      throw this.#err("BAD_RANGE", `${name} is not a whole number of 4 KiB sectors.`);
    }
    return f;
  }

  // ---- getting to the bootloader -----------------------------------------------------------

  /** From the running app (or a port the user picks): touch it and take the bootloader port. */
  async #appToBootloader(ctx: RunCtx): Promise<UsbSeen | null> {
    const maint = await this.#grantedUnique(this.#usb.maint);
    if (maint) {
      this.#mode = "maint";
      this.#maintPort = maint;
      const info = maint.getInfo();
      await this.#maintToBootloader(ctx);
      return { vid: info.usbVendorId, pid: info.usbProductId };
    }
    const port =
      (await this.#grantedUnique(this.#usb.app)) ??
      (await ctx.ui.pickPort({
        purpose: `Select the ${this.board.name}'s serial port (the app running on it). If it only shows its bootloader, select that.`,
        filters: [],
      }));
    this.#checkAbort(ctx);
    const info = port.getInfo();
    const seen: UsbSeen = { vid: info.usbVendorId, pid: info.usbProductId };
    if (await this.#isBootloader(port, ctx)) {
      this.#bootPort = port;
      this.#mode = "bootloader";
      return null; // already in the bootloader: no app was seen
    }
    if (matchesFilters(port, this.#usb.maint)) {
      this.#mode = "maint";
      this.#maintPort = port;
      await this.#maintToBootloader(ctx);
      return seen;
    }
    ctx.log(
      "info",
      `Restarting the board into its bootloader (USB ${hex4(seen.vid)}:${hex4(seen.pid)}).`,
    );
    await touch1200(port, { ...this.#touch, signal: ctx.signal, state: this.#state });
    await this.#waitGone(port, ctx);
    this.#bootPort = await this.#getPort(
      this.#usb.bootloader,
      ctx,
      `Select the ${this.board.name}'s bootloader port (it restarted into its bootloader). If none appears, double-tap its reset button.`,
    );
    this.#mode = "bootloader";
    return seen;
  }

  /**
   * Whether a port the user picked is the bootloader. A bootloader filter with a product id
   * decides; a vendor-only one (boards whose bootloader PID is unverified) also matches apps that
   * use the Adafruit VID, so the user is asked.
   */
  async #isBootloader(port: SerialPort, ctx: RunCtx): Promise<boolean> {
    const exact = this.#usb.bootloader.filter((f) => f.usbProductId !== undefined);
    if (exact.length > 0 && matchesFilters(port, exact)) return true;
    const loose = this.#usb.bootloader.filter((f) => f.usbProductId === undefined);
    if (loose.length === 0 || !matchesFilters(port, loose)) return false;
    const yes = await ctx.ui.confirm({
      title: "Is the board in its bootloader?",
      body: `This port could be the ${this.board.name}'s bootloader or the app running on it. Answer yes only if its bootloader drive (with INFO_UF2.TXT) is showing right now.`,
    });
    this.#checkAbort(ctx);
    return yes;
  }

  /** From maint: TO_BOOTLOADER, then the bootloader port (a double-tap if it does not come). */
  async #maintToBootloader(ctx: RunCtx): Promise<void> {
    const port =
      this.#maintPort ??
      (await this.#getPort(this.#usb.maint, ctx, "Select the EmberMesh maint tool's port"));
    const done = { asked: false };
    try {
      await withPort(port, { baudRate: MAINT_BAUD, state: this.#state }, async (io) => {
        const c = new MaintClient(io, this.#em, {
          timeouts: this.#maintTimeouts,
          state: this.#state,
          log: (level, text) => {
            ctx.log(level, text);
          },
        });
        try {
          await c.requestBootloader();
          done.asked = true;
        } finally {
          c.dispose();
        }
      });
    } catch (e) {
      // The port vanishing with the reset is the expected outcome, not a failure.
      if (!(done.asked && e instanceof DeviceError && /^SERIAL_(IO|LOST)$/.test(e.code))) {
        ctx.log("warn", `maint did not take the bootloader request (${messageOf(e)}).`);
      }
    }
    this.#maintPort = null;
    await this.#waitGone(port, ctx);
    this.#bootPort = await this.#bootPortOrDoubleTap(ctx);
    this.#mode = "bootloader";
  }

  /** The bootloader port if it shows up on its own, else after the user double-taps reset. */
  async #bootPortOrDoubleTap(ctx: RunCtx): Promise<SerialPort> {
    try {
      return await waitBack(this.#usb.bootloader, this.#grace, {
        serial: this.#serial(),
        signal: ctx.signal,
        state: this.#state,
      });
    } catch (e) {
      if (!(e instanceof DeviceError && e.code === "SERIAL_TIMEOUT")) throw e;
    }
    await ctx.ui.instruct({
      title: "Put the board in its bootloader",
      body: `Double-tap the reset button of the ${this.board.name} so its bootloader drive appears, then continue.`,
      action: "Continue",
    });
    this.#checkAbort(ctx);
    return this.#getPort(
      this.#usb.bootloader,
      ctx,
      `Select the ${this.board.name}'s bootloader port`,
    );
  }

  async #toBootloader(ctx: RunCtx): Promise<SerialPort> {
    this.#checkAbort(ctx);
    if (this.#mode === "maint") await this.#maintToBootloader(ctx);
    else if (this.#mode !== "bootloader") await this.#appToBootloader(ctx);
    this.#bootPort ??= await this.#bootPortOrDoubleTap(ctx);
    return this.#bootPort;
  }

  // ---- DFU ---------------------------------------------------------------------------------

  async #dfu(pkg: DfuPackage, label: DfuLabel, ctx: RunCtx): Promise<void> {
    const port = await this.#toBootloader(ctx);
    ctx.log("info", `Sending ${label} (${String(pkg.bin.length)} bytes) over serial DFU.`);
    const done = { sent: false };
    try {
      await withPort(port, { baudRate: DFU_BAUD, state: this.#state }, async (io) => {
        await dfuSend(io, pkg, ctx, this.#dfuTiming);
        done.sent = true;
      });
    } catch (e) {
      // After STOP the bootloader resets, so releasing the port may fail; the update is done.
      if (!(done.sent && e instanceof DeviceError && /^SERIAL_(IO|LOST)$/.test(e.code))) {
        if (e instanceof DeviceError && e.state === "interrupted") {
          this.#broken = true;
          this.#appAreaChanged = true;
          this.#bootPort = null;
        }
        throw this.#restate(e, "DFU_FAILED", `Sending ${label}`);
      }
    }
    this.#broken = false;
    this.#appAreaChanged = true;
    this.#bootPort = null;
    await this.#waitGone(port, ctx);
    switch (label) {
      case "app":
        this.#mode = "app";
        break;
      case "maint":
        this.#mode = "maint";
        this.#maintPort = null;
        break;
      case "wipe":
        // The wipe image erases the data and returns to the bootloader by itself.
        this.#mode = "bootloader";
        this.#forgetDriveBond();
        break;
      case "otafix":
        // The updater replaces the bootloader; the drive must be read again.
        this.#mode = "bootloader";
        this.#identity = null;
        break;
    }
  }

  async #maintPackage(): Promise<DfuPackage & { sdReq: number[] }> {
    if (this.#maintPkg) return this.#maintPkg;
    let img: VerifiedImage;
    try {
      img = await this.#tools.maint(this.board.name);
    } catch (e) {
      throw this.#restate(e, "MAINT_IMAGE", "Fetching the maint tool");
    }
    if (!VerifiedImage.is(img)) {
      throw this.#err("MAINT_IMAGE", "The maint tool image was not verified against a manifest.");
    }
    const e = img.entry;
    if (e.kind !== "maint-dfu" || e.board !== this.board.name) {
      throw this.#err("MAINT_IMAGE", `That is not the maint tool of ${this.board.name}.`);
    }
    if (e.maintProtocol !== undefined && e.maintProtocol !== PROTOCOL_VERSION) {
      throw this.#err(
        "MAINT_PROTOCOL",
        `The maint tool speaks protocol ${String(e.maintProtocol)}; this site speaks ${String(PROTOCOL_VERSION)}.`,
      );
    }
    let z: ReturnType<typeof readDfuZip>;
    try {
      z = readDfuZip(img.bytes);
    } catch (err) {
      throw this.#restate(err, "DFU_PACKAGE", "The maint tool package");
    }
    this.#maintPkg = {
      bin: z.bin,
      dat: z.dat,
      sdReq: z.manifest.application.initPacket.softdeviceReq,
    };
    return this.#maintPkg;
  }

  /**
   * The app to put back: the last one installed, else the app read from the drive. Null when
   * there is none (blank, or the drive held a tool image).
   */
  async #appToRestore(): Promise<DfuPackage | null> {
    if (this.#appPkg) return this.#appPkg;
    const app = this.#app;
    if (app === null || !this.#appRestorable) return null;
    this.#appPkg = await this.#packageAppOrNull(app);
    return this.#appPkg;
  }

  /**
   * An app image (starting at the board's app base) as a DFU package: its trailing erased pages
   * dropped, but at least as long as maint (padded with 0xFF) so every page maint used is
   * rewritten, with an init packet carrying the SoftDevice ids of this board's maint. Null for an
   * all-erased image.
   */
  async #packageAppOrNull(app: Uint8Array): Promise<DfuPackage | null> {
    let last = Math.min(app.length, this.board.app.len);
    while (last > 0 && app[last - 1] === 0xff) last--;
    if (last === 0) return null;
    const maint = await this.#maintPackage();
    const end = Math.min(
      this.board.app.len,
      Math.max(roundUp(last, SECTOR), roundUp(maint.bin.length, SECTOR)),
    );
    const bin = new Uint8Array(end).fill(0xff);
    bin.set(app.subarray(0, Math.min(app.length, end)));
    let dat: Uint8Array;
    try {
      dat = makeInitPacket({ bin, sdReq: maint.sdReq });
    } catch (e) {
      bin.fill(0);
      throw this.#restate(e, "DFU_PACKAGE", "Packaging the app");
    }
    return { bin, dat };
  }

  /**
   * Package an app image (as in a backup's app.bin, or a UF2 flattened from the app base) for
   * `install` with label "app". The caller owns the result. Fetches the maint tool for its
   * SoftDevice ids, so no write happens here.
   */
  async packageApp(app: Uint8Array): Promise<{ bin: Uint8Array; dat: Uint8Array }> {
    if (app.length > this.board.app.len) {
      throw this.#err("BAD_SIZE", `The app is larger than the ${this.board.name}'s app area.`);
    }
    const pkg = await this.#packageAppOrNull(app);
    if (pkg === null) throw this.#err("BAD_IMAGE", "The app image is empty (all erased).");
    return pkg;
  }

  /** The drive's bond window no longer shows the device once data was written or wiped. */
  #forgetDriveBond(): void {
    this.#driveBond?.fill(0);
    this.#driveBond = null;
  }

  // ---- maint session -----------------------------------------------------------------------

  async #enterMaint(ctx: RunCtx): Promise<SerialPort> {
    if (this.#mode !== "maint") {
      const pkg = await this.#maintPackage();
      ctx.progress({ step: "Starting the maint tool", done: 0, total: 1 });
      await this.#dfu(pkg, "maint", ctx);
    }
    this.#maintPort ??= await this.#getPort(
      this.#usb.maint,
      ctx,
      `Select the EmberMesh maint tool's port (the ${this.board.name} now runs it)`,
    );
    return this.#maintPort;
  }

  /** The region of each data file, from a checked INFO whose sizes equal the host layout. */
  #regions(checked: MaintChecked): Map<BackupFileName, MaintRegion> {
    const out = new Map<BackupFileName, MaintRegion>();
    for (const f of checked.files) {
      const layout = this.board.backupFiles.find((x) => x.name === f.file);
      if (layout?.size !== f.len) {
        throw this.#err(
          "MAINT_LAYOUT",
          `maint offers ${f.file} with a size that differs from the ${this.board.name} layout; refusing.`,
        );
      }
      out.set(f.file, f.region);
    }
    for (const f of this.board.backupFiles) {
      if (f.name !== "app.bin" && !out.has(f.name)) {
        throw this.#err("MAINT_LAYOUT", `maint does not offer ${f.name}; refusing.`);
      }
    }
    return out;
  }

  /** Open maint, check INFO (device id included once known), and run `fn`. */
  async #session<T>(
    ctx: RunCtx,
    fn: (
      c: MaintClient,
      checked: MaintChecked,
      regions: Map<BackupFileName, MaintRegion>,
    ) => Promise<T>,
  ): Promise<T> {
    const port = await this.#enterMaint(ctx);
    return withPort(port, { baudRate: MAINT_BAUD, state: this.#state }, async (io) => {
      const c = new MaintClient(io, this.#em, {
        timeouts: this.#maintTimeouts,
        state: this.#state,
        log: (level, text) => {
          ctx.log(level, text);
        },
      });
      try {
        const payload = await c.info();
        let checked: MaintChecked;
        try {
          checked = this.#em_(
            () => this.#em.maintCheckInfo(this.board.name, payload, this.#deviceId),
            "E_MAINT_INFO",
            "maint INFO",
          );
        } finally {
          payload.fill(0);
        }
        const regions = this.#regions(checked);
        if (this.#deviceId === null) {
          ctx.log(
            "info",
            `maint: device ${checked.deviceId}${checked.wdtMs > 0 ? `, watchdog ${String(checked.wdtMs)} ms` : ""}.`,
          );
        }
        this.#deviceId = checked.deviceId;
        return await fn(c, checked, regions);
      } finally {
        c.dispose();
      }
    });
  }

  /** A maint session that may write. A write-disabled maint gets one power-cycle and a retry. */
  async #writableSession<T>(
    ctx: RunCtx,
    fn: (c: MaintClient, regions: Map<BackupFileName, MaintRegion>) => Promise<T>,
  ): Promise<T> {
    const guarded = (c: MaintClient, ch: MaintChecked, r: Map<BackupFileName, MaintRegion>) => {
      if (ch.writeDisabled) throw this.#err("MAINT_WRITE_DISABLED", writeDisabledText(ch.wdtMs));
      return fn(c, r);
    };
    try {
      return await this.#session(ctx, guarded);
    } catch (e) {
      if (!(e instanceof DeviceError && e.code === "MAINT_WRITE_DISABLED")) throw e;
      await ctx.ui.instruct({
        title: "Power-cycle the board",
        body: `${e.message} Nothing was written. Unplug the ${this.board.name}, plug it back in, then continue.`,
        action: "Continue",
      });
      this.#checkAbort(ctx);
      const old = this.#maintPort;
      this.#maintPort = null;
      if (old) await this.#waitGone(old, ctx);
      return await this.#session(ctx, guarded);
    }
  }

  // ---- DeviceDriver ------------------------------------------------------------------------

  async identify(ctx: RunCtx): Promise<Identity> {
    if (this.#identity && (this.#mode === "bootloader" || this.#mode === "maint")) {
      return this.#identityNow();
    }
    this.#checkAbort(ctx);
    try {
      const seen = await this.#reachBootloaderForIdentify(ctx);

      const drive = await ctx.ui.pickDrive({
        purpose: `Select the ${this.board.name}'s bootloader drive (it holds INFO_UF2.TXT and CURRENT.UF2)`,
      });
      let info: BootInfo;
      let known: "match" | "unknown";
      let app: Uint8Array;
      let bond: Uint8Array | null = null;
      try {
        info = this.#em_(
          () => this.#em.parseBootInfo(drive.infoUf2),
          "E_BOOT_INFO",
          "INFO_UF2.TXT",
        );
        known = this.#em_(
          () => this.#em.checkBootInfo(this.board.name, info),
          "E_BOOT_INFO",
          "Bootloader check",
        );
        app = this.#em_(
          () => this.#em.appFromCurrentUf2(this.board.name, drive.currentUf2),
          "E_UF2",
          "CURRENT.UF2",
        );
        const bf = this.board.backupFiles.find((f) => f.name === "bond.bin");
        if (bf !== undefined) bond = currentUf2Window(drive.currentUf2, bf.addr, bf.size);
      } finally {
        drive.currentUf2.fill(0);
      }
      const kind = this.#em_(() => this.#em.classifyApp(this.board.name, app), "E_APP", "app.bin");

      const usbText = seen ? `${hex4(seen.vid)}:${hex4(seen.pid)}` : null;
      const wasMaint =
        seen !== null &&
        this.#usb.maint.some((f) => f.usbVendorId === seen.vid && f.usbProductId === seen.pid);
      const wasEmbermesh =
        seen !== null &&
        seen.vid === EMBERMESH_VID &&
        seen.pid !== undefined &&
        EMBERMESH_APP_PIDS.includes(seen.pid);
      let firmware: Identity["firmware"];
      let appFact: string;
      if (kind === "blank") {
        firmware = "blank";
        appFact = "None (erased)";
      } else if (wasMaint || kind === "maint") {
        firmware = "maint";
        appFact = "The EmberMesh maint tool (an earlier run did not finish)";
      } else if (kind === "wipe") {
        firmware = "wipe";
        appFact = "The EmberMesh wipe tool";
      } else if (wasEmbermesh) {
        firmware = "embermesh";
        appFact = `EmberMesh (USB ${usbText ?? ""})`;
      } else if (usbText !== null) {
        firmware = "foreign";
        appFact = `Not EmberMesh (USB ${usbText})`;
      } else {
        firmware = "unknown";
        appFact = "Present, not identified (the board was already in its bootloader)";
      }

      this.#app?.fill(0);
      this.#app = app;
      this.#driveBond?.fill(0);
      this.#driveBond = bond;
      this.#appRestorable = firmware !== "blank" && firmware !== "maint" && firmware !== "wipe";
      this.#appPkg?.bin.fill(0);
      this.#appPkg = null;
      this.#appAreaChanged = false;
      this.#bootInfo = info;
      if (known === "unknown") {
        ctx.log(
          "warn",
          `Board-ID ${info.boardId} is not one known for a ${this.board.name}; check that this is the right board.`,
        );
      }
      let used = app.length;
      while (used > 0 && app[used - 1] === 0xff) used--;
      const facts: Identity["facts"] = [
        { label: "Chip", value: "nRF52840" },
        { label: "Bootloader", value: info.version },
      ];
      if (info.model !== "") facts.push({ label: "Model", value: info.model });
      facts.push({
        label: "Board-ID",
        value: known === "match" ? info.boardId : `${info.boardId} (not one known for this board)`,
      });
      facts.push({ label: "App", value: appFact });
      facts.push({
        label: "App size",
        value: `${String(Math.ceil(used / 1024))} KiB of ${String(app.length / 1024)} KiB`,
      });
      this.#identity = {
        chip: this.board.chip,
        board: this.board.name,
        deviceId: this.#deviceId,
        firmware,
        facts,
        source: `web flasher; bootloader=${info.version}; board-id=${info.boardId}; model=${info.model}`,
      };
      return this.#identityNow();
    } catch (e) {
      throw this.#restate(e, "IDENTIFY_FAILED", "Identify");
    }
  }

  /** Get to the bootloader, returning the USB ids of the app that was running (null: none seen). */
  async #reachBootloaderForIdentify(ctx: RunCtx): Promise<UsbSeen | null> {
    if (this.#broken || this.#mode === "bootloader") {
      await this.#toBootloader(ctx);
      return null;
    }
    const exact = this.#usb.bootloader.filter((f) => f.usbProductId !== undefined);
    const boot = exact.length > 0 ? await this.#grantedUnique(exact) : null;
    if (boot) {
      this.#bootPort = boot;
      this.#mode = "bootloader";
      return null;
    }
    return this.#appToBootloader(ctx);
  }

  #identityNow(): Identity {
    const id = this.#identity;
    if (id === null) throw this.#err("NOT_IDENTIFIED", "Identify the board first.");
    return {
      ...id,
      deviceId: this.#deviceId,
      facts: [
        ...id.facts,
        {
          label: "Device ID",
          value: this.#deviceId ?? "Read when the maint tool starts",
        },
      ],
    };
  }

  async read(files: BackupFileName[], ctx: RunCtx): Promise<Map<BackupFileName, Uint8Array>> {
    const list = files.map((n) => this.#file(n));
    const got = new Map<BackupFileName, Uint8Array>();
    try {
      const data = list.filter((f) => f.name !== "app.bin");
      if (data.length > 0) {
        await this.#session(ctx, async (c, _checked, regions) => {
          const total = data.reduce((a, f) => a + f.size, 0);
          let base = 0;
          for (const f of data) {
            const region = regions.get(f.name);
            if (region === undefined) throw this.#err("BAD_FILE", `maint has no ${f.name}.`);
            const step = `Reading ${f.name}`;
            const buf = await c.readRegion(region, f.size, {
              between: () => {
                this.#checkAbort(ctx);
              },
              progress: (d) => {
                ctx.progress({ step, done: base + d, total });
              },
            });
            got.set(f.name, buf);
            if ((await c.sha(region, 0, f.size)) !== (await sha256Hex(buf))) {
              throw this.#err(
                "MAINT_VERIFY",
                `${f.name}: the device's SHA-256 differs from what was read.`,
              );
            }
            base += f.size;
          }
        });
      }
      if (list.some((f) => f.name === "app.bin")) {
        if (this.#app === null) {
          throw this.#err(
            "NOT_IDENTIFIED",
            "Identify the board first (app.bin comes from its drive).",
          );
        }
        got.set("app.bin", this.#app.slice());
      }
      const out = new Map<BackupFileName, Uint8Array>();
      for (const f of list) {
        const b = got.get(f.name);
        if (b !== undefined) out.set(f.name, b);
      }
      return out;
    } catch (e) {
      for (const b of got.values()) b.fill(0);
      throw this.#restate(e, "READ_FAILED", "Read");
    }
  }

  async writeData(w: { file: BackupFileName; data: Uint8Array }[], ctx: RunCtx): Promise<void> {
    const items = w.map((x) => {
      const f = this.#dataFile(x.file);
      if (x.data.length !== f.size) {
        throw this.#err(
          "BAD_SIZE",
          `${f.name} must be ${String(f.size)} bytes, got ${String(x.data.length)}.`,
        );
      }
      return { f, data: x.data };
    });
    if (items.length === 0) return;
    await this.#sync(items, "Writing", ctx);
  }

  async eraseData(files: BackupFileName[], ctx: RunCtx): Promise<void> {
    const items = files.map((n) => {
      const f = this.#dataFile(n);
      return { f, data: new Uint8Array(f.size).fill(0xff) };
    });
    if (items.length === 0) return;
    await this.#sync(items, "Erasing", ctx);
  }

  /** Each file's region made equal to its data: changed sectors only, SHA-256 compared after. */
  async #sync(
    items: { f: BackupFile; data: Uint8Array }[],
    verb: string,
    ctx: RunCtx,
  ): Promise<void> {
    this.#forgetDriveBond();
    try {
      await this.#writableSession(ctx, async (c, regions) => {
        for (const { f, data } of items) {
          const region = regions.get(f.name);
          if (region === undefined) throw this.#err("BAD_FILE", `maint has no ${f.name}.`);
          const step = `${verb} ${f.name}`;
          const sectors = f.size / SECTOR;
          const between = (): void => {
            this.#checkAbort(ctx);
          };
          const current = await c.readRegion(region, f.size, {
            between,
            progress: (d) => {
              ctx.progress({ step: `${step} (comparing)`, done: d, total: f.size });
            },
          });
          try {
            const r = await syncRegion(
              c,
              region,
              data,
              current,
              {
                between,
                wrote: (n) => {
                  ctx.progress({ step, done: n, total: sectors });
                },
              },
              this.#state,
            );
            ctx.progress({ step, done: sectors, total: sectors });
            ctx.log(
              "info",
              `${f.name}: ${String(r.written)} of ${String(r.sectors)} sectors written, SHA-256 matches.`,
            );
          } finally {
            current.fill(0);
          }
        }
      });
    } catch (e) {
      throw this.#restate(e, "WRITE_FAILED", verb);
    }
  }

  /**
   * The device's SHA-256 (hex) of each data file's whole region, through maint; nothing is read
   * back. Used to check a region is blank without reading it.
   */
  async regionSha256(files: BackupFileName[], ctx: RunCtx): Promise<Map<BackupFileName, string>> {
    const list = files.map((n) => this.#dataFile(n));
    try {
      return await this.#session(ctx, async (c, _checked, regions) => {
        const out = new Map<BackupFileName, string>();
        for (const f of list) {
          this.#checkAbort(ctx);
          const region = regions.get(f.name);
          if (region === undefined) throw this.#err("BAD_FILE", `maint has no ${f.name}.`);
          out.set(f.name, await c.sha(region, 0, f.size));
        }
        return out;
      });
    } catch (e) {
      throw this.#restate(e, "READ_FAILED", "Checksum");
    }
  }

  async install(img: InstallImage, ctx: RunCtx): Promise<void> {
    if (img.kind !== "nrf-dfu") {
      throw this.#err("BAD_IMAGE", `An nRF52840 cannot install a ${img.kind} image.`);
    }
    try {
      await this.#dfu({ bin: img.bin, dat: img.dat }, img.label, ctx);
    } catch (e) {
      throw this.#restate(e, "INSTALL_FAILED", "Install");
    }
    if (img.label === "app") {
      this.#appPkg?.bin.fill(0);
      this.#appPkg = { bin: img.bin.slice(), dat: img.dat.slice() };
    }
  }

  async reset(ctx: RunCtx): Promise<void> {
    try {
      if (this.#mode === "app" || this.#mode === "unknown") {
        ctx.log("info", "The board is running its app.");
        return;
      }
      if (!this.#appAreaChanged && !this.#broken && this.#mode === "bootloader") {
        await ctx.ui.instruct({
          title: "Restart the board",
          body: `Press the reset button of the ${this.board.name} once (or unplug it and plug it back in) so it leaves its bootloader and starts its app. Nothing was written to it.`,
          action: "Done",
        });
        this.#mode = "unknown";
        this.#bootPort = null;
        return;
      }
      const pkg = await this.#appToRestore();
      if (pkg === null) {
        ctx.log(
          "warn",
          `There is no app to put back, so the board stays ${this.#mode === "maint" ? "in the maint tool" : "in its bootloader"}. Install firmware to finish.`,
        );
        return;
      }
      ctx.log("info", "Putting the app back.");
      await this.#dfu(pkg, "app", ctx);
    } catch (e) {
      throw this.#restate(e, "RESET_FAILED", "Reset");
    }
  }

  close(): Promise<void> {
    this.#app?.fill(0);
    this.#app = null;
    this.#driveBond?.fill(0);
    this.#driveBond = null;
    this.#appPkg?.bin.fill(0);
    this.#appPkg = null;
    this.#bootPort = null;
    this.#maintPort = null;
    return Promise.resolve();
  }
}
