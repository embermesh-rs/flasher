// Device driver contract (FLASHER-DESIGN.md, "Device drivers").
/// <reference types="w3c-web-usb" />
import type { BackupFileName, BoardInfo, Chip, Region } from "../wasm/types";
import type { EspNode } from "./esp-board";
import type { AppVerdict } from "./nrf52/app-proof";

/**
 * What the running firmware said about itself (Connect only, read-only). `version` is in the
 * firmware's display form, `1.19.0.1` (embermesh/src/version.rs).
 */
export interface NodeVersion {
  /** "EmberMesh" when the firmware's version text names it, else null. */
  product: string | null;
  /** Null when the node answered but gave no version. */
  version: string | null;
  /** The build date as the firmware gives it, or null. */
  build: string | null;
  /** The `get role` name (repeater, room_server, companion, sensor, observer), or null. */
  role: string | null;
}

export interface Identity {
  chip: Chip;
  board: string /*selected, checked where possible*/;
  deviceId: string | null; // ESP MAC 12 hex; nRF FICR 16 hex (known once maint ran)
  firmware: "embermesh" | "maint" | "wipe" | "foreign" | "blank" | "unknown";
  facts: { label: string; value: string }[]; // shown before any write
  source: string; // board.txt source line
  /**
   * nRF52: the bootloader drive's Board-ID, set only when em-web does not know it for any board.
   * Text from the drive. Absent when known, or when the drive was not read (Connect).
   */
  unknownBootloader?: string;
  /**
   * nRF52840, from `identify`: whether the app area holds a complete app the page can name. If
   * not, the node's data is unproven (ops/unproven.ts). Absent when the drive was not read.
   */
  app?: AppVerdict;
  /** Connect's read of the running firmware: null when asked and not reported, absent when not asked. */
  version?: NodeVersion | null;
  /** ESP32-S3: which board the node's table and app are for; null when em-web cannot tell. */
  espNode?: EspNode | null;
  /** ESP32-S3: the partition table as read now (0x1000 bytes), to compare a backup with. */
  espTable?: Uint8Array;
}
export interface RunCtx {
  signal: AbortSignal; // honoured only between blocks/sectors
  progress(p: { step: string; done: number; total: number }): void;
  /** The step last reported by `progress` is over (before the user is asked something). */
  endStep?(): void;
  /** Called by an operation before each step that may change the node. */
  wrote?(): void;
  log(level: "info" | "warn" | "error", text: string): void; // never payload bytes or keys
  ui: UserPort;
}
/**
 * What the user went on with: a backup file opened in the dialog, or what was at hand already
 * (the data on the node, or the file the question was about).
 */
export type DataChoice =
  { from: "file"; name: string; bytes: Uint8Array; passphrase: string | null } | { from: "hand" };

export interface UserPort {
  // implemented in ui/userport.ts; gestures happen in its buttons
  pickPort(r: { purpose: string; filters: SerialPortFilter[] }): Promise<SerialPort>;
  pickDrive(r: { purpose: string }): Promise<{ infoUf2: string; currentUf2: Uint8Array }>;
  instruct(r: { title: string; body: string; action: string }): Promise<void>;
  /**
   * `action`: the label of the yes button (default: Confirm, or the typed word's action).
   * `cancel`: the label of the no button (default: Cancel), for a question whose no is an answer.
   */
  confirm(r: {
    title: string;
    body: string;
    typed?: string;
    action?: string;
    cancel?: string;
  }): Promise<boolean>;
  /**
   * Which data goes onto the node: opening a backup file (`open`, the default) or going on with
   * what is at hand (`goOn`; the default with `goOnFirst`). `error`: why the file opened last
   * cannot be used. Null: cancelled.
   */
  chooseData(r: {
    title: string;
    body: string;
    open: string;
    goOn: string;
    goOnFirst?: boolean;
    error?: string;
  }): Promise<DataChoice | null>;
  /** WebUSB requestDevice() inside a user gesture (the nRF54L15's on-board CMSIS-DAP probe). */
  pickUsbDevice?(r: { purpose: string; filters: USBDeviceFilter[] }): Promise<USBDevice>;
}
export type InstallImage =
  // `writes` go on in the given order; `blankOtadata` (a foreign plan's last step) after them.
  // `name` is for the progress text.
  | {
      kind: "esp";
      writes: { addr: number; data: Uint8Array; name?: string }[];
      blankOtadata: Region | null;
    }
  | {
      kind: "nrf-dfu";
      bin: Uint8Array;
      dat: Uint8Array;
      label: "app" | "maint" | "wipe" | "bootloader";
    }
  | { kind: "nrf54"; spans: { addr: number; data: Uint8Array }[] }; // reserved; internals after the spike
export interface WriteOptions {
  /**
   * The regions are known to be erased (0xFF), as right after `eraseChip`: skip reading them
   * before the write. What is written is still read back and compared.
   */
  skipPreRead?: boolean;
  /**
   * nRF52: with these files the node's data is complete. What an earlier run left unfinished in
   * the other files stays as it is, and the user agreed to that (ops/unproven.ts).
   */
  settled?: boolean;
}
export interface InstallOptions {
  /**
   * nRF52: the data is what the run or the user wants under this image, though a run left some of
   * it unfinished: it was wiped on purpose, or the user agreed to keep it (ops/unproven.ts).
   * Without this the driver refuses an app then.
   */
  settled?: boolean;
  /**
   * nRF52: only the bootloader drive speaks for this app: the app was read from it, or the node
   * keeps its own data, which was judged by the drive before the maint tool had answered. The
   * driver then asks first, unless the drive is shown to be of the node on the port.
   */
  byDrive?: boolean;
}
export interface DeviceDriver {
  readonly board: BoardInfo;
  readonly caps: { appReadable: boolean; eraseChip: boolean };
  /**
   * The light Connect: read-only, leaves the node running its app, and may say less than
   * `identify` (nRF52: the port's USB ids only). Absent: Connect uses `identify`. An ESP32-S3 on
   * its own USB stays in its loader until an action or `close`, unless it runs EmberMesh made for
   * the chosen board.
   */
  connect?(ctx: RunCtx): Promise<Identity>;
  /** The full check that starts every action. No writes. */
  identify(ctx: RunCtx): Promise<Identity>;
  read(files: BackupFileName[], ctx: RunCtx): Promise<Map<BackupFileName, Uint8Array>>; // one pass, transport-verified
  /** Given order, changed sectors only, read-back verified; never app.bin on nRF52. */
  writeData(
    w: { file: BackupFileName; data: Uint8Array }[],
    ctx: RunCtx,
    o?: WriteOptions,
  ): Promise<void>;
  eraseData(files: BackupFileName[], ctx: RunCtx): Promise<void>; // 0xFF + verify blank
  install(img: InstallImage, ctx: RunCtx, o?: InstallOptions): Promise<void>;
  eraseChip?(ctx: RunCtx): Promise<void>; // ESP recover only
  reset(ctx: RunCtx): Promise<void>;
  /**
   * After a refusal: start the node's app again, where that takes no more than a pin (an ESP32-S3
   * behind a USB-UART bridge). Does nothing elsewhere, or after a write that did not finish.
   * Never rejects.
   */
  startApp?(): Promise<void>;
  /**
   * nRF52: after `reset`, where the board was left because no app was put back
   * (null or absent: the app is running, or the user was asked to restart the board).
   */
  readonly leftWithoutApp?: "bootloader" | "maint" | null;
  /**
   * nRF52: true when `reset` found nothing written and only asked the user to restart the board,
   * so no app was put back (the board may still be in its bootloader).
   */
  readonly leftUnwritten?: boolean;
  /** Let go of the device. An ESP32-S3 left in its loader starts its app again, where safe. */
  close(): Promise<void>;
}

export type DeviceState = "untouched" | "interrupted" | "in-maint" | "in-bootloader";

export class DeviceError extends Error {
  code: string;
  state: DeviceState;
  constructor(code: string, state: DeviceState, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DeviceError";
    this.code = code;
    this.state = state;
  }
}
