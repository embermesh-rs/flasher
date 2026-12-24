// nRF52840 driver: serial DFU through the Adafruit bootloader, data through the maint tool image
// (FLASHER-DESIGN.md, "Nrf52", and Addendum item 10).
//
// The board moves through modes and the driver keeps track of where it is:
//   app --1200-baud touch--> bootloader --DFU maint--> maint --TO_BOOTLOADER--> bootloader
//       --DFU app--> app
// - identify: note the running app's USB ids (EmberMesh is 2fe3:0004/0006), touch, take the
//   bootloader port, then read INFO_UF2.TXT and CURRENT.UF2 from the bootloader drive. The drive's
//   Board-ID is the board check; CURRENT.UF2 gives app.bin, kept in memory. No writes. An app on
//   Adafruit's Arduino core (239a:80xx, stock MeshCore) answers the touch with the bootloader's
//   serial-only mode, which has no drive: the user is asked to double-press reset for it.
// - read: app.bin from the drive; the other files through maint, entered once per driver session
//   (DFU maint, INFO checked against the host layout, which also gives the device id). The first
//   INFO after a drive read also compares the drive with the port (`#checkDrive`). Without that
//   proof that they are one node, `#dfu` alone decides whether an app goes on unasked.
// - writeData / eraseData: WRITE_SECTOR of changed sectors only, then a SHA-256 compare.
// - install: from wherever the board is, get to the bootloader and DFU the package.
// - reset: put an app back (the last one installed, else the app read from the drive) when the
//   app area was replaced; otherwise ask for a reset button press to leave the bootloader.
//
// An app goes on last, after all data: a node with a complete app counts as one with complete data
// (app-proof.ts). `#dfu` alone sends apps, and it sends none while `#unfinished` holds a file.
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
  serialNumberOf,
  sleep,
  touch1200,
  waitBack,
  waitGone,
  withPort,
  type SerialLike,
  type TouchOptions,
} from "../../transport/serial";
import { boardUsb, isAdafruitApp, listsArduinoApps, type BoardUsb } from "../../transport/usb-ids";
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
  type InstallOptions,
  type RunCtx,
  type WriteOptions,
} from "../types";
import { boardLabel, emCode, isAborted, messageOf, restate, sha256Hex } from "../util";
import { firmwareText } from "../node-version";
import { judgeApp, type AppVerdict } from "./app-proof";
import { queryAppVersion, type AppQueryOptions } from "./app-query";
import { drivePrint, showsData, type DrivePrint } from "./drive-print";
import { DFU_BAUD, dfuDurationMs, dfuSend, type DfuPackage, type DfuTiming } from "./dfu";
import { NRF52840_UNLOCK_REV, makeInitPacket, parseInitPacket, readDfuZip } from "./dfupkg";
import {
  bootKindOfVersion,
  noAppText,
  doublePressText,
  drivePromptText,
  driveText,
  leaveBootloaderText,
  lowerFirst as lower,
  restartText,
  UNPLUG_OTHERS_TEXT,
  WAITING_IN_BOOTLOADER,
  waitingInBootloaderText,
} from "./hints";
import {
  MAINT_BAUD,
  MaintClient,
  PROTOCOL_VERSION,
  SECTOR,
  syncRegion,
  writeDisabledText,
  type MaintCodec,
  type MaintTimeouts,
} from "./maint";
import { sharedBootloaderWarning } from "./shared-bootloader";

/** The em-web functions this driver calls. */
export interface Nrf52Em extends MaintCodec {
  parseBootInfo(text: string): BootInfo;
  checkBootInfo(board: string, info: BootInfo): "match" | "unknown";
  appFromCurrentUf2(board: string, current: Uint8Array): Uint8Array;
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
  /**
   * After a bootloader update: how long to leave the board alone once its port has gone, while
   * the MBR copies the new bootloader into place. Default 5000 ms.
   */
  bootloaderCopyMs?: number;
  /** After the user double-pressed reset: how long to wait for the bootloader port before the chooser. Default 8000 ms. */
  doubleTapMs?: number;
  /**
   * After the wipe tool on a board with external flash: how long to wait for the bootloader port
   * while it erases that flash (about 15 s for 2 MiB) before asking for a double-press. Default
   * 30000 ms. Boards without external flash use `portGraceMs`.
   */
  wipeWaitMs?: number;
  /** Timing of the version query at Connect (app-query.ts); `false` skips it. */
  versionQuery?: Pick<AppQueryOptions, "budgetMs" | "quietMs"> | false;
}

/** The code of the error for a drive that is not of the node on the port. */
export const OTHER_NODES_DRIVE = "OTHER_NODES_DRIVE";
const OTHER_NODES_DRIVE_TEXT =
  "The drive you opened belongs to another node. Unplug the other node and start again.";

/** Added to a refusal over unfinished data: what this page saw stop, another tool may have mended. */
const REPAIRED_TEXT =
  "If another tool has put the node right since, choose Disconnect, then Connect, and start again.";

/** Said while the wipe tool erases a board's external flash (a press then would spoil it). */
export const WIPE_EXT_TEXT = "Wiping the external flash, about 15 s. Don't press anything.";

/** An open that reports busy (a port just re-enumerated, a stale handle) is retried this long. */
const OPEN_RETRY_MS = 3000;

type Mode = "unknown" | "app" | "bootloader" | "maint";
type DfuLabel = Extract<InstallImage, { kind: "nrf-dfu" }>["label"];

const EMBERMESH_APP_PIDS: readonly number[] = [0x0004, 0x0006];
const EMBERMESH_VID = 0x2fe3;

function hex4(n: number | undefined): string {
  return n === undefined ? "????" : n.toString(16).padStart(4, "0");
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => b[i] === x);
}

function roundUp(n: number, to: number): number {
  return Math.ceil(n / to) * to;
}

/** The length of `b` without its trailing erased (0xFF) bytes. */
function dataEnd(b: Uint8Array): number {
  let end = b.length;
  while (end > 0 && b[end - 1] === 0xff) end--;
  return end;
}

/** Whether a port's USB ids are an app on Adafruit's Arduino core (usb-ids.ts isAdafruitApp). */
function isArduinoApp(port: SerialPort): boolean {
  const i = port.getInfo();
  return isAdafruitApp(i.usbVendorId, i.usbProductId);
}

interface UsbSeen {
  vid: number | undefined;
  pid: number | undefined;
  /** The port the app or the maint tool had. */
  port: SerialPort;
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
  readonly #copyMs: number;
  readonly #tapMs: number;
  readonly #wipeMs: number;
  readonly #versionQuery: Pick<AppQueryOptions, "budgetMs" | "quietMs"> | false;

  #mode: Mode = "unknown";
  /** A DFU failed after START; cleared by the next DFU that completes. */
  #broken = false;
  /** Something was DFU'd this session, so the app area no longer holds what the drive showed. */
  #appAreaChanged = false;
  #bootPort: SerialPort | null = null;
  /**
   * The bootloader port in hand is known to be the device maint reported: it came back by itself
   * (one granted match), or its USB serial number is that id, or no id was known yet. A port the
   * user chose by hand once the id was known is not, and the wipe and the updater refuse it.
   */
  #bootTrusted = false;
  /** The user's word in this run that only the right node is attached (`#askNode`); null: not asked. */
  #rightNode: boolean | null = null;
  /**
   * The bootloader port in hand was only found: already in its bootloader, the one remembered port
   * that fitted. Nothing ties it to the drive that was checked (see #refuseAmbiguous).
   */
  #bootFound = false;
  /**
   * The remembered ports of other devices, noted before this one was last told to restart: none of
   * them can be the port it comes back with, so the waits for that port pass them over.
   */
  #others: readonly SerialPort[] = [];
  /** The last #getPort / waitBootloader went through the port chooser. */
  #picked = false;
  /**
   * The wipe tool was sent and is erasing the external flash: the next wait for the bootloader
   * port gives it `wipeWaitMs`. Cleared once that wait has run or a bootloader port is in hand.
   */
  #wiping = false;
  #maintPort: SerialPort | null = null;
  #bootInfo: BootInfo | null = null;
  /** INFO_UF2.TXT as read at the last identify. */
  #bootInfoText: string | null = null;
  #identity: Identity | null = null;
  #app: Uint8Array | null = null;
  /**
   * What the drive read at identify showed of the node's data, until the maint tool on the port has
   * reported the same (`#checkDrive`). Null: compared already, or changed since.
   */
  #print: DrivePrint | null = null;
  /**
   * Nothing shows that the drive read last is of the node on the port. What shows it: data, not
   * erased, that is the same on both (`#checkDrive`), or its app seen running here. What the drive
   * says may else be true of another node only, so `#dfu` sends no app on its word unasked.
   */
  #driveUntied = false;
  #appRestorable = false;
  /** Exactly the bytes of #app were seen running as an app (app-proof.ts `judgeApp`). */
  #appRan = false;
  /** The FICR id maint reported since the drive was last read (never carried across a re-read). */
  #deviceId: string | null = null;
  /** The id the next maint INFO must report (`expectDevice`), not yet confirmed by maint. */
  #expectId: string | null = null;
  #maintPkg: (DfuPackage & { sdReq: number[] }) | null = null;
  #appPkg: DfuPackage | null = null;
  /**
   * The data files a run began to change and did not finish: all files of the run from its first
   * WRITE_SECTOR on, and all of the board's once the wipe tool was sent. A file leaves when it is
   * written or erased in full. A failure, a Stop, another run or a new identify takes none out.
   */
  readonly #unfinished = new Set<BackupFileName>();
  /** The device id of the node that #unfinished is about, if it was known. */
  #unfinishedOn: string | null = null;
  /**
   * How far into the app area the board may hold data (bytes from the app base): the app the drive
   * showed, raised by every image sent since (maint, wipe, an interrupted DFU), set to the new app's
   * data end by a completed app DFU. An app DFU is padded with 0xFF up to it, so no page of a
   * longer earlier image is left behind.
   */
  #appEnd = 0;
  #noAppLeft: "bootloader" | "maint" | null = null;
  #leftUnwritten = false;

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
    this.#copyMs = o.bootloaderCopyMs ?? 5000;
    this.#tapMs = o.doubleTapMs ?? 8000;
    this.#wipeMs = o.wipeWaitMs ?? 30000;
    this.#versionQuery = o.versionQuery ?? {};
  }

  /** What the board is running now, as far as this driver knows ("unknown" before it was seen). */
  get mode(): "unknown" | "app" | "bootloader" | "maint" {
    return this.#mode;
  }

  /** The FICR device id (16 upper hex), known once maint has answered INFO. */
  get deviceId(): string | null {
    return this.#deviceId;
  }

  /** Whether a run left the node's data half written or half erased: then no app goes on. */
  get dataUnfinished(): boolean {
    return this.#unfinished.size > 0;
  }

  /** What INFO_UF2.TXT said at identify. */
  get bootInfo(): BootInfo | null {
    return this.#bootInfo;
  }

  /** INFO_UF2.TXT as text, as read at identify (for em-web's bootloader checks). */
  get bootInfoText(): string | null {
    return this.#bootInfoText;
  }

  /**
   * The device the next maint INFO must report. Seeded from a session backup that was matched by
   * its app.bin (so before maint ran): a different chip is then refused at INFO, before any data
   * is read or written. Not reported as `deviceId` until maint confirms it.
   */
  expectDevice(id: string): void {
    this.#expectId = id.toUpperCase();
  }

  /** Start maint (DFU) if it is not running, and return the device id its INFO reports. */
  async learnDeviceId(ctx: RunCtx): Promise<string> {
    try {
      return await this.#session(ctx, (_c, checked) => Promise.resolve(checked.deviceId));
    } catch (e) {
      throw this.#restate(e, "READ_FAILED", "Reading the device id");
    }
  }

  /**
   * Wait for the bootloader port to come back (after a bootloader update, or a tool that resets
   * into the bootloader) and take it. Without `pick` only the usual grace period; with `pick`
   * (the user has just double-pressed reset) a longer wait, then the port chooser with `purpose`.
   * False when no port came or the chooser was closed; a Stop still throws.
   */
  async waitBootloader(ctx: RunCtx, o: { pick: boolean; purpose?: string }): Promise<boolean> {
    this.#checkAbort(ctx);
    let port: SerialPort;
    this.#picked = false;
    try {
      port = o.pick
        ? await this.#getPort(
            this.#usb.bootloader,
            ctx,
            o.purpose ??
              `Choose the ${boardLabel(this.board.name)}'s bootloader port in the list, then press Connect. ${UNPLUG_OTHERS_TEXT}`,
            this.#tapMs,
          )
        : await waitBack(this.#usb.bootloader, this.#autoWaitMs(ctx), {
            serial: this.#serial(),
            signal: ctx.signal,
            state: this.#state,
            exclude: this.#others,
          });
    } catch (e) {
      this.#checkAbort(ctx);
      if (e instanceof DeviceError && e.code !== "SERIAL_TIMEOUT") {
        throw this.#restate(e, "NO_PORT", "Waiting for the bootloader");
      }
      // A timeout, or the chooser closed without a port: the board did not come back (yet).
      return false;
    }
    this.#checkAbort(ctx);
    this.#atBootloader(port, this.#picked);
    return true;
  }

  /**
   * How long to wait for the bootloader port to come back by itself: the usual grace period, or
   * (once, right after the wipe tool went to a board with external flash) long enough for its
   * erase, said in the log and the progress so the user leaves the board alone.
   */
  #autoWaitMs(ctx: RunCtx): number {
    if (!this.#wiping) return this.#grace;
    this.#wiping = false;
    ctx.log("info", WIPE_EXT_TEXT);
    ctx.progress({ step: WIPE_EXT_TEXT, done: 0, total: 1 });
    return Math.max(this.#grace, this.#wipeMs);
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
    if (e instanceof DeviceError) return restate(e, this.#state);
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

  /** Note the attached ports that are not `own`, right before the device on `own` restarts. */
  async #noteOthers(own: SerialPort): Promise<void> {
    this.#others = (await this.#serial().getPorts()).filter((p) => p !== own);
  }

  /**
   * Before a write: a port that was only found is refused while a second bootloader of this kind is
   * attached, unless its USB serial number is the device's. The drive that was checked may be the
   * other board's.
   */
  async #refuseAmbiguous(port: SerialPort): Promise<void> {
    if (!this.#bootFound) return;
    const known = this.#deviceId ?? this.#expectId;
    if (known !== null && serialNumberOf(port)?.toUpperCase() === known.toUpperCase()) return;
    if ((await this.#otherBootloaders(port)).length === 0) return;
    throw this.#err(
      "DEVICE_AMBIGUOUS",
      `More than one board that could be the ${boardLabel(this.board.name)} is in its bootloader, and the browser cannot tell which one was checked. Nothing was sent. Unplug the other board and run this again.`,
    );
  }

  /** The other attached ports the page may use that are a bootloader of this kind. */
  async #otherBootloaders(own: SerialPort | null): Promise<SerialPort[]> {
    return (await this.#serial().getPorts()).filter(
      (p) => p !== own && matchesFilters(p, this.#usb.bootloader) && !isArduinoApp(p),
    );
  }

  async #getPort(
    filters: SerialPortFilter[],
    ctx: RunCtx,
    purpose: string,
    graceMs = this.#grace,
  ): Promise<SerialPort> {
    // Note whether the chooser was used: such a port is the user's word, not a proven device.
    this.#picked = false;
    const ui = ctx.ui;
    const tracked: RunCtx = {
      ...ctx,
      ui: {
        ...ui,
        pickPort: (r) => {
          this.#picked = true;
          return ui.pickPort(r);
        },
      },
    };
    const known = this.#deviceId ?? this.#expectId;
    const port = await this.#broker.get(filters, tracked, {
      purpose,
      graceMs,
      state: this.#state,
      exclude: this.#others,
      ...(known === null ? {} : { serialNumber: known }),
      ...(this.#serialOpt ? { serial: this.#serialOpt } : {}),
    });
    // The search skips #others, but the chooser lists them too. A USB serial number that is the
    // device's proves the port is its own after all.
    if (
      this.#others.includes(port) &&
      (known === null || serialNumberOf(port)?.toUpperCase() !== known.toUpperCase())
    ) {
      throw this.#err(
        "DEVICE_CHANGED",
        "That port belongs to another node that was already attached. Nothing was written to it. Unplug the other node and try again.",
      );
    }
    return port;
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

  /**
   * The bootloader port is in hand (found, picked or come back). Whatever board shows up there
   * has to be identified again, so the cached identity goes; the device id stays only as what
   * the next maint INFO must match.
   */
  #atBootloader(port: SerialPort | null, picked = false): void {
    this.#mode = "bootloader";
    this.#bootPort = port;
    this.#bootFound = false;
    if (port !== null) this.#wiping = false;
    this.#identity = null;
    this.#bootTrusted = port !== null && this.#isTheDevice(port, picked);
  }

  /**
   * Whether a bootloader port is the device maint reported (see #bootTrusted). A USB serial number
   * (the Adafruit bootloader's is the FICR id) that names another device is refused outright.
   */
  #isTheDevice(port: SerialPort, picked: boolean): boolean {
    const known = this.#deviceId ?? this.#expectId;
    const sn = serialNumberOf(port);
    if (known !== null && sn !== null) {
      if (sn.toUpperCase() !== known.toUpperCase()) {
        this.#bootPort = null;
        throw this.#err(
          "DEVICE_CHANGED",
          `The bootloader port belongs to device ${sn}, but ${known} was expected: a different board answered. Nothing was written to it.`,
        );
      }
      return true;
    }
    return !picked || known === null;
  }

  /**
   * From the running app (or a port the user picks): touch it and take the bootloader port. With
   * `ask` the user picks even when one remembered port fits; so too when a node is in the maint
   * tool and another one is attached, since Connect may have read that other one.
   */
  async #appToBootloader(ctx: RunCtx, ask = false): Promise<UsbSeen | null> {
    const running = (await this.#serial().getPorts()).filter((p) =>
      matchesFilters(p, [...this.#usb.app, ...this.#usb.maint]),
    );
    const choose =
      ask || (running.length > 1 && running.some((p) => matchesFilters(p, this.#usb.maint)));
    const maint = choose ? null : await this.#grantedUnique(this.#usb.maint);
    if (maint) {
      this.#mode = "maint";
      this.#maintPort = maint;
      const info = maint.getInfo();
      await this.#maintToBootloader(ctx);
      return { vid: info.usbVendorId, pid: info.usbProductId, port: maint };
    }
    // The chooser lists the app and bootloader ports: the port Connect used (an app on Adafruit's
    // Arduino core is only matched by the bootloader's vendor filter) is reused when it is the one
    // granted port that fits, so the user is not asked for a port already paired.
    const filters = [...this.#usb.app, ...(choose ? this.#usb.maint : []), ...this.#usb.bootloader];
    const granted = choose
      ? null
      : ((await this.#grantedUnique(this.#usb.app)) ?? (await this.#grantedUnique(filters)));
    const picked = granted === null;
    const port =
      granted ??
      (await ctx.ui.pickPort({
        purpose: `${choose ? "More than one node is attached: choose the one you want to work on. " : ""}Choose the ${boardLabel(this.board.name)}'s serial port in the browser's list, then press Connect. ${UNPLUG_OTHERS_TEXT}\n\n${this.#otherFirmwareText()}\n\n${this.#waitText()}`,
        filters,
      }));
    this.#checkAbort(ctx);
    const info = port.getInfo();
    const seen: UsbSeen = { vid: info.usbVendorId, pid: info.usbProductId, port };
    if (await this.#isBootloader(port, ctx)) {
      this.#atBootloader(port, picked);
      this.#bootFound = !picked;
      // Left in the serial-only mode (by an earlier touch of an Arduino-core app): no drive there.
      if (this.#isSerialOnly(port)) {
        await this.#noteOthers(port);
        await this.#doublePressForDrive(ctx, port);
      }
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
    await this.#noteOthers(port);
    await touch1200(port, { ...this.#touch, signal: ctx.signal, state: this.#state });
    // The touch worked: the board is in its bootloader now, whether or not its port is found.
    this.#atBootloader(null);
    await this.#waitGone(port, ctx);
    if (isAdafruitApp(seen.vid, seen.pid)) {
      // An Arduino-core app's touch always gives the serial-only mode (usb-ids.ts isAdafruitApp),
      // whatever id that mode has: go straight to the double-press, no port to choose first.
      await this.#doublePressForDrive(ctx, port);
      return seen;
    }
    const boot = await this.#orWaiting(
      ctx,
      this.#getPort(
        this.#usb.bootloader,
        ctx,
        `The ${boardLabel(this.board.name)} restarted into its bootloader. Choose its bootloader port in the list, then press Connect. If none appears, ${lower(doublePressText(this.board.name))}. ${UNPLUG_OTHERS_TEXT}`,
      ),
    );
    this.#atBootloader(boot, this.#picked);
    if (this.#isSerialOnly(boot)) await this.#doublePressForDrive(ctx, boot);
    return seen;
  }

  /** What the port chooser says about a node running firmware other than EmberMesh. */
  #otherFirmwareText(): string {
    const press = lower(doublePressText(this.board.name));
    return listsArduinoApps(this.#usb)
      ? `If it runs other firmware built on Adafruit's Arduino core (such as MeshCore), its port is listed too: choose it. If it shows no port at all, ${press} so its bootloader appears, then choose that port.`
      : `If it runs other firmware, or shows no port at all, it is not listed: ${press} so its bootloader appears, then choose that port.`;
  }

  /**
   * The bootloader is in its serial-only mode (no drive): ask for a double press of reset, wait for
   * the bootloader to come back in its drive mode, and take that port. `old` is the port that goes
   * away with the press (the app's or the serial-only bootloader's). Cancelling leaves the board
   * waiting in its bootloader, and the error says how to get back to the app.
   */
  async #doublePressForDrive(ctx: RunCtx, old: SerialPort): Promise<void> {
    const name = this.board.name;
    await this.#orWaiting(
      ctx,
      ctx.ui.instruct({
        ...drivePromptText(name),
        action: "Continue",
      }),
    );
    this.#checkAbort(ctx);
    await this.#waitGone(old, ctx);
    const boot = await this.#orWaiting(
      ctx,
      this.#getPort(
        this.#drivePortFilters(),
        ctx,
        `Choose the ${boardLabel(name)}'s bootloader port in the list (it came with ${driveText(name)}), then press Connect. ${UNPLUG_OTHERS_TEXT}`,
        this.#tapMs,
      ),
    );
    if (this.#isSerialOnly(boot) || isArduinoApp(boot)) {
      // Still the serial updater (the presses were too slow), or its app started (one press).
      this.#bootPort = null;
      throw this.#err(
        WAITING_IN_BOOTLOADER,
        `The ${name} did not come back with its drive. ${waitingInBootloaderText(name)} Then run this again and ${lower(doublePressText(name))} when asked.`,
      );
    }
    this.#atBootloader(boot, this.#picked);
  }

  /** Whether a bootloader port's id is one that only its serial-only mode (no drive) has. */
  #isSerialOnly(port: SerialPort): boolean {
    // Guarded: an empty filter list matches every port.
    return this.#usb.serialOnly.length > 0 && matchesFilters(port, this.#usb.serialOnly);
  }

  /** The bootloader filters without the ids that only mean the serial-only mode. */
  #drivePortFilters(): SerialPortFilter[] {
    const serialOnly = this.#usb.serialOnly;
    const drive = this.#usb.bootloader.filter(
      (f) =>
        !serialOnly.some(
          (x) => x.usbVendorId === f.usbVendorId && x.usbProductId === f.usbProductId,
        ),
    );
    // An empty filter list matches every port.
    if (drive.length === 0) {
      throw this.#err(
        "NO_USB_ID",
        `No USB id is known for the ${this.board.name}'s bootloader drive.`,
      );
    }
    return drive;
  }

  /**
   * A dialog shown with the board in its bootloader (after the touch: a port, the double press,
   * the drive): closing it leaves the board there, so the error says so and how to get back to
   * the app, instead of a bare "Cancelled". A DeviceError (a Stop, a lost port) passes as it is.
   */
  async #orWaiting<T>(ctx: RunCtx, p: Promise<T>): Promise<T> {
    try {
      return await p;
    } catch (e) {
      this.#checkAbort(ctx);
      if (e instanceof DeviceError || this.#mode !== "bootloader") throw e;
      throw this.#err(
        WAITING_IN_BOOTLOADER,
        `Stopped. ${waitingInBootloaderText(this.board.name)}`,
      );
    }
  }

  /**
   * Whether a port the user picked is the bootloader. A bootloader filter with a product id
   * decides, and an Adafruit-VID id of 0x8000 or more is an app on Adafruit's Arduino core
   * (usb-ids.ts isAdafruitApp). Any other id that only a vendor-only filter matches (boards whose
   * stock bootloader PID is unverified) may be either, so the user is asked.
   */
  async #isBootloader(port: SerialPort, ctx: RunCtx): Promise<boolean> {
    const exact = this.#usb.bootloader.filter((f) => f.usbProductId !== undefined);
    if (exact.length > 0 && matchesFilters(port, exact)) return true;
    if (isArduinoApp(port)) return false;
    const loose = this.#usb.bootloader.filter((f) => f.usbProductId === undefined);
    if (loose.length === 0 || !matchesFilters(port, loose)) return false;
    const yes = await ctx.ui.confirm({
      title: "Is the board in its bootloader?",
      body: `This port could be the ${boardLabel(this.board.name)}'s bootloader or the app running on it. Answer yes only if its bootloader drive (with INFO_UF2.TXT) is showing right now.`,
      action: "Yes, in its bootloader",
      cancel: "No",
    });
    this.#checkAbort(ctx);
    return yes;
  }

  /** From maint: TO_BOOTLOADER, then the bootloader port (a double-tap if it does not come). */
  async #maintToBootloader(ctx: RunCtx): Promise<void> {
    const port =
      this.#maintPort ??
      (await this.#getPort(
        this.#usb.maint,
        ctx,
        `Choose the maintenance tool's port in the list, then press Connect. It is the port the board shows while the backup tool runs in place of the app. ${UNPLUG_OTHERS_TEXT}`,
      ));
    await this.#noteOthers(port);
    const done = { asked: false };
    try {
      await withPort(
        port,
        { baudRate: MAINT_BAUD, state: this.#state, busyRetryMs: OPEN_RETRY_MS },
        async (io) => {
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
        },
      );
    } catch (e) {
      // The port vanishing with the reset is the expected outcome, not a failure.
      if (!(done.asked && e instanceof DeviceError && /^SERIAL_(IO|LOST)$/.test(e.code))) {
        ctx.log("warn", `maint did not take the bootloader request (${messageOf(e)}).`);
      }
    }
    this.#maintPort = null;
    await this.#waitGone(port, ctx);
    const boot = await this.#bootPortOrDoubleTap(ctx);
    this.#atBootloader(boot, this.#picked);
  }

  /** The bootloader port if it shows up on its own, else after the user double-taps reset. */
  async #bootPortOrDoubleTap(ctx: RunCtx): Promise<SerialPort> {
    this.#picked = false;
    try {
      const port = await waitBack(this.#usb.bootloader, this.#autoWaitMs(ctx), {
        serial: this.#serial(),
        signal: ctx.signal,
        state: this.#state,
        exclude: this.#others,
      });
      // A vendor-only filter also matches an Arduino-core app (the board was reset into it).
      if (!isArduinoApp(port)) return port;
    } catch (e) {
      if (!(e instanceof DeviceError && e.code === "SERIAL_TIMEOUT")) throw e;
    }
    await ctx.ui.instruct({
      title: "Put the board in its bootloader",
      body: `${doublePressText(this.board.name)} so its bootloader drive appears, then continue.\n\nIf it shows nothing on USB: ${this.#waitText()}`,
      action: "Continue",
    });
    this.#checkAbort(ctx);
    return this.#getPort(
      this.#usb.bootloader,
      ctx,
      `Choose the ${boardLabel(this.board.name)}'s bootloader port in the list, then press Connect. ${UNPLUG_OTHERS_TEXT}`,
    );
  }

  /** Why the node may show nothing on USB, for the bootloader last read (if any). */
  #waitText(): string {
    const v = this.bootInfo?.version;
    return noAppText(this.board.name, v === undefined ? undefined : bootKindOfVersion(v));
  }

  async #toBootloader(ctx: RunCtx): Promise<SerialPort> {
    this.#checkAbort(ctx);
    if (this.#mode === "maint") await this.#maintToBootloader(ctx);
    else if (this.#mode !== "bootloader") await this.#appToBootloader(ctx);
    if (this.#bootPort === null) {
      const boot = await this.#bootPortOrDoubleTap(ctx);
      this.#atBootloader(boot, this.#picked);
    }
    if (this.#bootPort === null) throw this.#err("NO_PORT", "The bootloader port was not found.");
    return this.#bootPort;
  }

  // ---- DFU ---------------------------------------------------------------------------------

  /**
   * Before an app goes on while the page can't tell that this is its node: the bootloader port was
   * chosen by hand after maint had proved the device, or (`untied`) the drive was never compared
   * with the port. Asked once in a run, however often its cleanup tries. `putBack`: it is the
   * node's old app, which another run would no longer find on the node.
   */
  async #askNode(ctx: RunCtx, untied: boolean, putBack: boolean): Promise<void> {
    const board = boardLabel(this.board.name);
    this.#rightNode ??= await ctx.ui.confirm({
      title: "Is this the right node?",
      body: `${
        untied
          ? "The page could not check that the drive you opened belongs to the node on this port. Another node's app would make unfinished data look complete."
          : `The app goes to the bootloader port you chose by hand. The page can't tell whether that is the ${board} this run began with. Another node would get the wrong app.`
      }\n\n${UNPLUG_OTHERS_TEXT}`,
      action: "Only this node is attached",
      cancel: "Send no app",
    });
    this.#checkAbort(ctx);
    if (this.#rightNode) return;
    throw this.#err(
      "DEVICE_UNVERIFIED",
      `No app was sent, because ${
        untied
          ? "the page could not check that the drive you opened belongs to the node on this port"
          : "the bootloader port was chosen by hand"
      }. The ${board} waits in its bootloader. Unplug other nodes of the same kind${putBack ? ", then restore the backup or install firmware" : " and run this again"}.`,
    );
  }

  /**
   * After a run that left data unfinished the drive shows a complete app, put on since by another
   * tab or tool. Once the node on the port is shown to be the one it is on, its data is complete.
   */
  async #proveRepaired(ctx: RunCtx): Promise<void> {
    const print = this.#identity?.app?.proven === true ? this.#print : null;
    if (!this.dataUnfinished || print === null || !showsData(print)) return;
    await this.#session(ctx, () => Promise.resolve());
  }

  async #dfu(
    pkg: DfuPackage,
    label: DfuLabel,
    ctx: RunCtx,
    { settled = false, byDrive = false }: InstallOptions = {},
    putBack = false,
  ): Promise<void> {
    if (label === "app" && !settled) {
      await this.#proveRepaired(ctx);
      if (this.dataUnfinished) {
        throw this.#err(
          "DATA_UNFINISHED",
          `The data on the node is only partly written or erased, so no app was sent to it. ${REPAIRED_TEXT}`,
        );
      }
    }
    const port = await this.#toBootloader(ctx);
    if ((label === "wipe" || label === "bootloader") && !this.#bootTrusted) {
      // Between maint (which proved the device) and this write the port was chosen by hand: it
      // may be another board's, and these two cannot be taken back.
      throw this.#err(
        "DEVICE_UNVERIFIED",
        `The bootloader port had to be chosen by hand, so it cannot be shown to be the board that was backed up (${this.#deviceId ?? this.#expectId ?? "unknown"}). Nothing was sent. Unplug other boards of this kind and run it again.`,
      );
    }
    await this.#refuseAmbiguous(port);
    if (label === "app") {
      // The one place every app goes through, and the one condition. On the word of the drive an
      // app needs the drive to be this node's. For any other, maint must have answered here since
      // the drive was read: then the data under the app is what the run put or found on this node.
      const untied = this.#driveUntied && (byDrive || this.#deviceId === null);
      if (untied || !this.#bootTrusted) await this.#askNode(ctx, untied, putBack);
    }
    await this.#noteOthers(port);
    // The app or the wipe tool changes the data, so it can't be compared with the drive any more.
    if (label !== "maint") this.#giveUpPrint();
    const padded = label === "app" ? this.#coverPrevious(pkg) : null;
    const send = padded ?? pkg;
    if (padded !== null) {
      ctx.log(
        "info",
        `The image there before reaches further than this app: the DFU also clears ${String(Math.ceil((padded.bin.length - pkg.bin.length) / 1024))} KiB past it, so it takes longer.`,
      );
    }
    const secs = Math.max(1, Math.round(dfuDurationMs(send.bin.length, this.#dfuTiming) / 1000));
    ctx.log(
      "info",
      `Sending ${label} (${String(send.bin.length)} bytes) over serial DFU; this takes about ${String(secs)} s.`,
    );
    const restart = restartText(this.board.name);
    const done = { sent: false };
    try {
      await withPort(
        port,
        { baudRate: DFU_BAUD, state: this.#state, busyRetryMs: OPEN_RETRY_MS },
        async (io) => {
          await dfuSend(
            io,
            {
              bin: send.bin,
              dat: send.dat,
              kind: label === "bootloader" ? "bootloader" : "application",
            },
            ctx,
            this.#dfuTiming,
            restart === null ? null : { restart, enter: doublePressText(this.board.name) },
          );
          done.sent = true;
        },
      );
    } catch (e) {
      // After STOP the bootloader resets, so releasing the port may fail; the update is done.
      if (!(done.sent && e instanceof DeviceError && /^SERIAL_(IO|LOST)$/.test(e.code))) {
        if (e instanceof DeviceError && e.state === "interrupted") {
          this.#broken = true;
          this.#appAreaChanged = true;
          this.#bootPort = null;
          // Part of the image may be on the board now.
          if (label !== "bootloader") this.#appEnd = Math.max(this.#appEnd, send.bin.length);
          // Or all of it, with only the last answer lost: then it runs.
          if (label === "wipe" && !settled) this.#leaveUnfinished(this.#dataFiles());
        }
        throw this.#restate(e, "DFU_FAILED", `Sending ${label}`);
      }
    } finally {
      padded?.bin.fill(0);
    }
    if (label === "wipe" && !settled) this.#leaveUnfinished(this.#dataFiles());
    else if (label === "app" || settled) this.#unfinished.clear();
    this.#broken = false;
    this.#appAreaChanged = true;
    this.#bootPort = null;
    this.#wiping = false;
    if (label === "app") this.#appEnd = dataEnd(pkg.bin);
    else if (label !== "bootloader") this.#appEnd = Math.max(this.#appEnd, pkg.bin.length);
    // The node runs what was sent from here on, also when a Stop ends the wait below.
    if (label === "app") {
      this.#mode = "app";
      // Not the app on the drive any more.
      this.#driveUntied = false;
    } else if (label === "maint") {
      this.#mode = "maint";
      this.#maintPort = null;
    }
    try {
      await this.#waitGone(port, ctx);
    } catch (e) {
      // The app goes on last, so there is nothing left to stop, and nothing to put back.
      if (label !== "app") throw e;
    }
    if (label === "wipe") {
      // The wipe image erases the data and returns to the bootloader by itself; with external
      // flash that erase takes longer than the usual grace period (about 15 s for 2 MiB).
      this.#mode = "bootloader";
      this.#wiping = this.board.ext !== null;
    } else if (label === "bootloader") {
      // The board resets and the MBR copies the new bootloader into place: leave it alone for
      // that. It then waits for an update on its own link (OTAFIX: Bluetooth, GDFU: LoRa), so the port comes
      // back only once the user double-presses reset (waitBootloader). The drive must be read
      // again.
      this.#atBootloader(null);
      await sleep(this.#copyMs, ctx.signal, this.#state);
    }
  }

  /** The data the drive showed can't be compared with the port any more: if it never was, no proof. */
  #giveUpPrint(): void {
    if (this.#print === null) return;
    this.#print = null;
    this.#driveUntied = true;
  }

  /**
   * An app package padded with 0xFF up to #appEnd (rounded up to a 4 KiB page, at most the app
   * area), with its init packet made again for the longer image, so the DFU also erases every
   * page of a longer image that was there before; null when the package covers it already. The
   * rule of xtask (embermesh-flasher xtask/src/backup/nrf52/mod.rs flash_foreign
   * `app_to_uf2(&new, current.end_addr())` and restore `cover`; em-backup src/uf2.rs app_to_uf2:
   * the end is the new app's data end or the old image's, whichever is higher). The cost is DFU
   * time: about 47 s when it reaches the whole app area.
   */
  #coverPrevious(pkg: DfuPackage): DfuPackage | null {
    const want = Math.min(this.board.app.len, roundUp(this.#appEnd, SECTOR));
    // The bootloader erases each page the image touches, so its last page is covered whole.
    if (want <= roundUp(pkg.bin.length, SECTOR)) return null;
    const bin = new Uint8Array(want).fill(0xff);
    bin.set(pkg.bin);
    try {
      const init = parseInitPacket(pkg.dat);
      const dat = makeInitPacket({
        bin,
        sdReq: init.sdReq,
        deviceType: init.deviceType,
        deviceRev: init.deviceRev,
        appVersion: init.appVersion,
      });
      return { bin, dat };
    } catch (e) {
      bin.fill(0);
      throw this.#restate(e, "DFU_PACKAGE", "Padding the app");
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
    if (z.kind !== "application") {
      throw this.#err("MAINT_IMAGE", "The maint tool package does not hold an application.");
    }
    this.#maintPkg = {
      bin: z.bin,
      dat: z.dat,
      sdReq: z.manifest.image.initPacket.softdeviceReq,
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

  /** The board's data files (all but the app). */
  #dataFiles(): BackupFileName[] {
    return this.board.backupFiles.map((f) => f.name).filter((n) => n !== "app.bin");
  }

  #leaveUnfinished(files: readonly BackupFileName[]): void {
    for (const f of files) this.#unfinished.add(f);
    this.#unfinishedOn = (this.#deviceId ?? this.#expectId)?.toUpperCase() ?? null;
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
      `Choose the maintenance tool's port in the list, then press Connect. The ${boardLabel(this.board.name)} now runs the backup tool in place of its app. ${UNPLUG_OTHERS_TEXT}`,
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

  /**
   * The first talk with maint after a drive was read: the node on the port must hold the data that
   * the drive showed. Otherwise the drive was another node's, and so are the app read from it and
   * what was judged by it: none of that is used any more, and no app goes to this node.
   */
  async #checkDrive(
    c: MaintClient,
    regions: ReadonlyMap<BackupFileName, MaintRegion>,
    ctx: RunCtx,
  ): Promise<void> {
    const print = this.#print;
    if (print === null) return;
    for (const [name, part] of print) {
      const region = regions.get(name);
      if (region === undefined) continue;
      if ((await c.sha(region, 0, part.len)) === part.sha256) continue;
      this.#disownDrive();
      throw this.#err(OTHER_NODES_DRIVE, OTHER_NODES_DRIVE_TEXT);
    }
    this.#print = null;
    // Erased data is the same on any node without data in reach of the drive: that proves nothing.
    const proves = showsData(print);
    if (proves) this.#driveUntied = false;
    // The node decides: a complete app was put on it since, by another tab or another tool.
    if (proves && this.#identity?.app?.proven === true) this.#unfinished.clear();
    if (!print.has("lfs.bin")) {
      ctx.log(
        print.size === 0 ? "warn" : "info",
        `The bootloader drive's CURRENT.UF2 does not reach the node's identity and contacts, so ${print.size === 0 ? "the drive and the port could not be cross-checked: they may be two nodes" : "only the Bluetooth pairings were cross-checked between the drive and the port"}.`,
      );
    }
  }

  /**
   * Before the app read from the drive goes back: the comparison that a run which ended early left
   * out, while maint still runs. What stands in its way is only logged, for `#dfu` then asks.
   */
  async #compareNow(ctx: RunCtx): Promise<void> {
    if (this.#print === null || this.#mode !== "maint" || !this.#appRestorable) return;
    try {
      await this.#session(ctx, () => Promise.resolve());
    } catch (e) {
      this.#checkAbort(ctx);
      ctx.log("warn", messageOf(e));
    }
  }

  /** The drive read last is not of the node on the port: forget all that came from it. */
  #disownDrive(): void {
    this.#print = null;
    this.#driveUntied = true;
    this.#app?.fill(0);
    this.#app = null;
    this.#appRestorable = false;
    this.#appRan = false;
    this.#appPkg?.bin.fill(0);
    this.#appPkg = null;
    this.#identity = null;
    this.#bootInfo = null;
    this.#bootInfoText = null;
    this.#deviceId = null;
    this.#expectId = null;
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
    return withPort(
      port,
      { baudRate: MAINT_BAUD, state: this.#state, busyRetryMs: OPEN_RETRY_MS },
      async (io) => {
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
              () => this.#em.maintCheckInfo(this.board.name, payload, null),
              "E_MAINT_INFO",
              "maint INFO",
            );
          } finally {
            payload.fill(0);
          }
          const regions = this.#regions(checked);
          await this.#checkDrive(c, regions, ctx);
          // The device must be the one identified (or the one the caller expects), whatever port
          // or double-tap brought maint back. A different chip is refused before anything else.
          const want = this.#deviceId ?? this.#expectId;
          if (want !== null && checked.deviceId.toUpperCase() !== want.toUpperCase()) {
            this.#deviceId = null;
            this.#expectId = null;
            throw this.#err(
              "DEVICE_CHANGED",
              `maint reports device ${checked.deviceId}, but ${want} was expected: a different board answered.`,
            );
          }
          if (this.#deviceId === null) {
            ctx.log(
              "info",
              `maint: device ${checked.deviceId}${checked.wdtMs > 0 ? `, watchdog ${String(checked.wdtMs)} ms` : ""}.`,
            );
          }
          this.#deviceId = checked.deviceId;
          // Another node than the one a run left unfinished.
          if (
            this.#unfinishedOn !== null &&
            this.#unfinishedOn !== checked.deviceId.toUpperCase()
          ) {
            this.#unfinished.clear();
          }
          return await fn(c, checked, regions);
        } finally {
          c.dispose();
        }
      },
    );
  }

  /** A maint session that may write. A write-disabled maint gets one power-cycle and a retry. */
  async #writableSession<T>(
    ctx: RunCtx,
    fn: (c: MaintClient, regions: Map<BackupFileName, MaintRegion>) => Promise<T>,
  ): Promise<T> {
    const guarded = (c: MaintClient, ch: MaintChecked, r: Map<BackupFileName, MaintRegion>) => {
      if (ch.writeDisabled) {
        const text = writeDisabledText(ch.wdtMs, restartText(this.board.name));
        throw this.#err("MAINT_WRITE_DISABLED", text);
      }
      return fn(c, r);
    };
    try {
      return await this.#session(ctx, guarded);
    } catch (e) {
      if (!(e instanceof DeviceError && e.code === "MAINT_WRITE_DISABLED")) throw e;
      await ctx.ui.instruct({
        title: "Power-cycle the board",
        body: `${e.message} Nothing was written. ${
          restartText(this.board.name) === null
            ? `Unplug the ${boardLabel(this.board.name)}, plug it back in, then continue.`
            : "Restart it that way, then continue."
        }`,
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

  /**
   * Identify the board. In the bootloader (or from the app) the drive is read again every time,
   * so a board swapped while connected is seen as what it is: INFO_UF2.TXT and CURRENT.UF2 are
   * compared with the copy read before, and the device id is never carried across the re-read
   * (maint reports it again). While maint runs (an earlier run did not finish) the drive is not
   * showing; then maint's INFO must report the device id known before, or the board is taken
   * through its bootloader and its drive read.
   */
  async identify(ctx: RunCtx): Promise<Identity> {
    this.#checkAbort(ctx);
    // A new run: the answer given in the last one says nothing of what is attached now.
    this.#rightNode = null;
    if (this.#identity !== null && this.#mode === "maint" && this.#deviceId !== null) {
      try {
        await this.#session(ctx, () => Promise.resolve());
      } catch (e) {
        throw this.#restate(e, "IDENTIFY_FAILED", "Identify");
      }
      // The tool holds the app area now, whatever was there when the drive was read. With no app to
      // put back, the node has none.
      const id = this.#identityNow();
      const gone = this.#appPkg === null && (this.#app === null || !this.#appRestorable);
      return {
        ...id,
        ...(gone ? { firmware: "maint" } : {}),
        app: { proven: false, why: "maint" },
      };
    }
    try {
      const seen = await this.#reachBootloaderForIdentify(ctx);

      const name = this.board.name;
      const drive = await this.#orWaiting(
        ctx,
        ctx.ui.pickDrive({
          purpose: `Open the drive that appeared on your computer (${driveText(name)}). The flasher only reads its two files, to confirm the board.\n\n${UNPLUG_OTHERS_TEXT}\n\nNo drive? ${doublePressText(name)}, then choose it.`,
        }),
      );
      this.#checkAbort(ctx);
      let info: BootInfo;
      let known: "match" | "unknown";
      let app: Uint8Array;
      let print: DrivePrint;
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
        print = await drivePrint(
          drive.currentUf2,
          this.board.backupFiles.filter((f) => f.space === "flash" && f.name !== "app.bin"),
        );
      } finally {
        drive.currentUf2.fill(0);
      }
      const usbText = seen ? `${hex4(seen.vid)}:${hex4(seen.pid)}` : null;
      const wasMaint =
        seen !== null &&
        this.#usb.maint.some((f) => f.usbVendorId === seen.vid && f.usbProductId === seen.pid);

      // The same board shows the same drive unless this driver changed its app area.
      const before = this.#app;
      const sameDrive =
        before !== null &&
        !this.#appAreaChanged &&
        this.#bootInfoText === drive.infoUf2 &&
        sameBytes(before, app);
      // These very bytes were running here: just now, or before this driver left the board in its
      // bootloader. With a second node attached the port may be another one's since.
      this.#appRan =
        (seen !== null && !wasMaint && (await this.#onlyNode(seen.port))) ||
        (sameDrive && this.#appRan && !(await this.#otherNodes()));
      let verdict: AppVerdict = wasMaint
        ? { proven: false, why: "maint" }
        : judgeApp(app, this.board.app.addr, this.#appRan);
      // Erased data is the same on every blank node, so it can't tie this drive to the port.
      if (
        verdict.proven &&
        print.size > 0 &&
        !showsData(print) &&
        (await this.#otherBootloaders(this.#bootPort)).length > 0
      ) {
        verdict = { proven: false, why: "not-seen-running", name: verdict.name };
      }
      const kind = verdict.proven ? null : verdict.why;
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
      if (kind === "cut-off") appFact = "Only half written (an earlier run did not finish)";

      if (before !== null && !this.#appAreaChanged && !sameDrive) {
        ctx.log(
          "warn",
          "The bootloader drive differs from the one read before: this is treated as a different board.",
        );
      }
      // Re-identifying a board this driver left in its bootloader sees no running app. If the
      // last identify saw the EmberMesh app and the drive (bootloader text and every app byte) is
      // unchanged, it is still that EmberMesh app.
      if (firmware === "unknown" && sameDrive && this.#identity?.firmware === "embermesh") {
        firmware = "embermesh";
        appFact = "EmberMesh (seen when connected; the drive is unchanged)";
      }
      // Never carry the device id across a re-read of the drive: maint reports it again.
      this.#deviceId = null;
      this.#expectId = null;
      this.#app?.fill(0);
      this.#app = app;
      this.#print = print;
      this.#driveUntied = !this.#appRan;
      // A DFU this driver cut short left a half-written app on the drive: never put that back.
      this.#appRestorable =
        !this.#broken &&
        firmware !== "blank" &&
        firmware !== "maint" &&
        firmware !== "wipe" &&
        kind !== "cut-off";
      this.#appPkg?.bin.fill(0);
      this.#appPkg = null;
      this.#appAreaChanged = false;
      this.#bootInfo = info;
      this.#bootInfoText = drive.infoUf2;
      if (known === "unknown") {
        ctx.log(
          "warn",
          `Board-ID ${info.boardId} is not one known for a ${this.board.name}; check that this is the right board.`,
        );
      }
      const used = dataEnd(app);
      // What the board holds now: a later app DFU covers at least this much.
      this.#appEnd = used;
      const facts: Identity["facts"] = [
        { label: "Chip", value: "nRF52840" },
        { label: "Bootloader", value: info.version },
      ];
      if (info.model !== "") facts.push({ label: "Model", value: info.model });
      if (info.softdevice != null && info.softdevice !== "") {
        facts.push({ label: "SoftDevice", value: info.softdevice });
      }
      facts.push({
        label: "Board-ID",
        value: known === "match" ? info.boardId : `${info.boardId} (not one known for this board)`,
      });
      // A fact, so it is in the confirm before the first write and in the device panel. It never
      // blocks: the refusals are em-web's.
      const shared = sharedBootloaderWarning(this.board.name, info);
      if (shared !== null) {
        ctx.log("warn", shared);
        facts.push({ label: "Check the board", value: shared });
      }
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
        app: verdict,
        source: `web flasher; bootloader=${info.version}; board-id=${info.boardId}; model=${info.model}`,
        ...(known === "unknown" ? { unknownBootloader: info.boardId } : {}),
      };
      return this.#identityNow();
    } catch (e) {
      throw this.#restate(e, "IDENTIFY_FAILED", "Identify");
    }
  }

  /**
   * Connect: the node's port, what USB says about it and, for an EmberMesh app, the version it
   * reports over its CLI (app-query.ts: `get role` and `ver`, read-only, at most about 2 s; no
   * answer is "version not reported", never a failure). The port is the one already granted
   * (one match) or the user's pick. The board is not restarted, no bootloader port or drive is
   * asked for, nothing is written, and the node keeps running its app. The Board-ID, the
   * bootloader and the device id are checked by `identify`, the first step of every action.
   * Driver state is left as it was.
   */
  async connect(ctx: RunCtx): Promise<Identity> {
    this.#checkAbort(ctx);
    try {
      const granted =
        (await this.#grantedUnique(this.#usb.app)) ?? (await this.#grantedUnique(this.#usb.maint));
      const port =
        granted ??
        (await ctx.ui.pickPort({
          purpose: `Choose the ${boardLabel(this.board.name)}'s serial port in the browser's list, then press Connect. ${UNPLUG_OTHERS_TEXT} Connecting reads which port it is and asks the firmware for its version: the board is not restarted and nothing is written. ${this.#otherFirmwareText()}\n\n${this.#waitText()}`,
          filters: [...this.#usb.app, ...this.#usb.maint, ...this.#usb.bootloader],
        }));
      this.#checkAbort(ctx);
      const info = port.getInfo();
      const usbText = `${hex4(info.usbVendorId)}:${hex4(info.usbProductId)}`;
      let firmware: Identity["firmware"];
      let appFact: string;
      let version: Identity["version"] = undefined;
      if (
        info.usbVendorId === EMBERMESH_VID &&
        info.usbProductId !== undefined &&
        EMBERMESH_APP_PIDS.includes(info.usbProductId)
      ) {
        firmware = "embermesh";
        // Ask the app itself, read-only (app-query.ts); silence is "not reported", never a failure.
        version =
          this.#versionQuery === false
            ? null
            : await queryAppVersion(port, {
                ...this.#versionQuery,
                signal: ctx.signal,
                // PID 0x0004 is only ever the repeater (fw-nrf wired.rs usb_cfg).
                ...(info.usbProductId === 0x0004 ? { role: "repeater" } : {}),
              });
        this.#checkAbort(ctx);
        appFact = firmwareText(version, "EmberMesh");
      } else if (matchesFilters(port, this.#usb.maint)) {
        firmware = "maint";
        appFact = "The EmberMesh maint tool (an earlier run did not finish)";
      } else if (isArduinoApp(port)) {
        // Before the bootloader check: the vendor-only Adafruit filter matches these apps too.
        firmware = "foreign";
        appFact = "Not EmberMesh: other firmware on Adafruit's Arduino core (such as MeshCore)";
      } else if (matchesFilters(port, this.#usb.bootloader)) {
        firmware = "unknown";
        appFact = "Not running: the board is in its bootloader";
      } else {
        firmware = "foreign";
        appFact = "Not EmberMesh (from its USB ids)";
      }
      const later = "Checked when an action starts";
      return {
        chip: this.board.chip,
        board: this.board.name,
        deviceId: null,
        firmware,
        facts: [
          { label: "Chip", value: "nRF52840" },
          { label: "Port", value: `USB ${usbText}` },
          { label: "Firmware", value: appFact },
          { label: "Bootloader", value: later },
          { label: "Board-ID", value: later },
          { label: "Device ID", value: later },
        ],
        source: `web flasher; usb=${usbText}; connect only`,
        ...(version === undefined ? {} : { version }),
      };
    } catch (e) {
      throw this.#restate(e, "CONNECT_FAILED", "Connect");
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
      // A second node with its app (or maint) running may be the one Connect read: let the user say.
      const running = [...this.#usb.app, ...this.#usb.maint];
      const ports = await this.#serial().getPorts();
      if (ports.some((p) => p !== boot && matchesFilters(p, running))) {
        return this.#appToBootloader(ctx, true);
      }
      this.#atBootloader(boot);
      this.#bootFound = true;
      return null;
    }
    return this.#appToBootloader(ctx);
  }

  /**
   * Whether the node whose app ran on `was` is the only one the drive just read can belong to, as
   * far as the browser shows: its port went away with the restart, the bootloader's port does not
   * name another device, and no other node of this kind was or is attached.
   */
  async #onlyNode(was: SerialPort): Promise<boolean> {
    const now = await this.#serial().getPorts();
    if (now.includes(was)) return false;
    const boot = this.#bootPort;
    const ran = serialNumberOf(was)?.toUpperCase();
    const here = boot === null ? undefined : serialNumberOf(boot)?.toUpperCase();
    if (ran !== undefined && here !== undefined && ran !== here) return false;
    return !this.#others.some((p) => p !== boot && this.#isKin(p)) && !(await this.#otherNodes());
  }

  /** Whether a port may be a node of this kind, whatever it runs. */
  #isKin(p: SerialPort): boolean {
    const { app, maint, bootloader } = this.#usb;
    return matchesFilters(p, [...app, ...maint, ...bootloader]);
  }

  /** Whether another node of this kind is attached, as far as the browser shows. */
  async #otherNodes(): Promise<boolean> {
    const now = await this.#serial().getPorts();
    return now.some((p) => p !== this.#bootPort && this.#isKin(p));
  }

  /** What the last identify (and maint since) said, or null before the first identify. */
  get identity(): Identity | null {
    return this.#identity === null ? null : this.#identityNow();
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

  async writeData(
    w: { file: BackupFileName; data: Uint8Array }[],
    ctx: RunCtx,
    o: WriteOptions = {},
  ): Promise<void> {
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
    await this.#sync(items, "Writing", ctx, o.skipPreRead === true);
    if (o.settled === true) {
      this.#unfinished.clear();
      // The data is the file's now, so no app can make it look like more than it is.
      this.#driveUntied = false;
    }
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
    erased = false,
  ): Promise<void> {
    const files = items.map((x) => x.f.name);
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
          // Known erased: compare against 0xFF (the SHA-256 check after the writes still runs).
          const current = erased
            ? new Uint8Array(f.size).fill(0xff)
            : await c.readRegion(region, f.size, {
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
                between: () => {
                  between();
                  this.#leaveUnfinished(files); // a WRITE_SECTOR follows
                },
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
      for (const f of files) this.#unfinished.delete(f);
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

  async install(img: InstallImage, ctx: RunCtx, o: InstallOptions = {}): Promise<void> {
    if (img.kind !== "nrf-dfu") {
      throw this.#err("BAD_IMAGE", `An nRF52840 cannot install a ${img.kind} image.`);
    }
    if (img.label === "bootloader") {
      // The bootloader takes a bootloader image only with the unlock revision; check it here too.
      let rev: number;
      try {
        rev = parseInitPacket(img.dat).deviceRev;
      } catch (e) {
        throw this.#restate(e, "DFU_PACKAGE", "The bootloader package");
      }
      if (rev !== NRF52840_UNLOCK_REV) {
        throw this.#err(
          "DFU_PACKAGE",
          "The bootloader package lacks the nRF52840 unlock revision.",
        );
      }
    }
    try {
      await this.#dfu({ bin: img.bin, dat: img.dat }, img.label, ctx, o);
    } catch (e) {
      throw this.#restate(e, "INSTALL_FAILED", "Install");
    }
    if (img.label === "app") {
      // The app to put back after a later maint run: padded like #packageAppOrNull, so it also
      // rewrites every page maint used. Without the maint tool (no release) keep it as installed.
      this.#appPkg?.bin.fill(0);
      this.#appPkg = null;
      try {
        this.#appPkg = await this.#packageAppOrNull(img.bin);
      } catch {
        this.#appPkg = { bin: img.bin.slice(), dat: img.dat.slice() };
      }
    }
  }

  get leftWithoutApp(): "bootloader" | "maint" | null {
    return this.#noAppLeft;
  }

  get leftUnwritten(): boolean {
    return this.#leftUnwritten;
  }

  async reset(ctx: RunCtx): Promise<void> {
    this.#noAppLeft = null;
    this.#leftUnwritten = false;
    try {
      if (this.#mode === "app" || this.#mode === "unknown") {
        ctx.log("info", "The board is running its app.");
        return;
      }
      if (!this.#appAreaChanged && !this.#broken && this.#mode === "bootloader") {
        await ctx.ui.instruct({
          title: "Restart the board",
          body: leaveBootloaderText(this.board.name),
          action: "Done",
        });
        this.#mode = "unknown";
        this.#bootPort = null;
        this.#leftUnwritten = true;
        return;
      }
      await this.#compareNow(ctx);
      this.#giveUpPrint();
      const pkg = this.dataUnfinished ? null : await this.#appToRestore();
      if (pkg === null) {
        this.#noAppLeft = this.#mode === "maint" ? "maint" : "bootloader";
        const where = this.#mode === "maint" ? "in the maint tool" : "in its bootloader";
        ctx.log(
          "warn",
          this.dataUnfinished
            ? `The data on the node is only partly written or erased. With an app the node would look complete, so none was put back. The node stays ${where}. To finish a bootloader update, choose "Finish bootloader update" on the Bootloader tab. After anything else, run the same action again, or use Restore with your backup file. ${REPAIRED_TEXT}`
            : `There is no app to put back, so the board stays ${where}. Install firmware to finish.`,
        );
        return;
      }
      ctx.log("info", "Putting the app back.");
      await this.#dfu(pkg, "app", ctx, { byDrive: true }, true);
    } catch (e) {
      if (e instanceof DeviceError && e.code === "DEVICE_UNVERIFIED")
        this.#noAppLeft = "bootloader";
      throw this.#restate(e, "RESET_FAILED", "Reset");
    }
  }

  close(): Promise<void> {
    this.#appEnd = 0;
    this.#unfinished.clear();
    this.#deviceId = null;
    this.#expectId = null;
    this.#identity = null;
    this.#app?.fill(0);
    this.#app = null;
    this.#print = null;
    this.#driveUntied = false;
    this.#rightNode = null;
    this.#appPkg?.bin.fill(0);
    this.#appPkg = null;
    this.#bootPort = null;
    this.#maintPort = null;
    this.#others = [];
    return Promise.resolve();
  }
}
