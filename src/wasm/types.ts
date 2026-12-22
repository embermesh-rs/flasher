// em-web TS-facing types (FLASHER-DESIGN.md, "Interfaces / em-web").
// Every throwing function throws `EmError`. Codes are the `E_*` strings of the underlying crate.
// Board names are the em-flashrules canonical names.
// The functions are declarations only; the implementation is the vendored wasm (src/wasm/em.ts).

export interface EmError {
  code: string;
  message: string;
}

export type Chip = "ESP32-S3" | "nRF52840" | "nRF54L15";
export interface Region {
  addr: number;
  len: number;
}
export type BackupFileName = "lfs.bin" | "bond.bin" | "app.bin" | "ext.bin" | "full.bin";
export interface BackupFile {
  name: BackupFileName;
  space: "flash" | "qspi" | "esp-flash" | "rram";
  addr: number;
  size: number;
}
/**
 * How far a board has come, as em-web reports it: "released" is proven on hardware, "untested"
 * ships but has not been proven on real hardware, "unreleased" is never shipped.
 */
export type BoardReleaseStatus = "released" | "untested" | "unreleased";
/** A USB id the browser's port chooser filters on; `pid` null: any product of that vendor. */
export interface UsbFilter {
  vid: number;
  pid: number | null;
}
export interface BoardPorts {
  /** The running app's port. */
  app: UsbFilter[];
  /** The port in the bootloader. */
  bootloader: UsbFilter[];
  /** Ids that only ever mean the bootloader's serial-only DFU mode. */
  serialOnly: UsbFilter[];
  /** The maint tool's port. */
  maint: UsbFilter[];
}
/** How to bring an nRF52840 board's bootloader up by hand. */
export interface BootloaderHints {
  /** The reset control as a noun phrase; null: the board has none. */
  reset: string | null;
  /** No reset button: how to open the bootloader, an imperative phrase with no full stop. */
  enter: string | null;
  /** No reset button: how to force a restart, an imperative phrase with no full stop. */
  restart: string | null;
  /** The OTAFIX Bluetooth DFU name. */
  bleName: string | null;
  /** The OTAFIX drive label. */
  drive: string | null;
  /** The vendor bootloader's drive label where it differs. */
  stockDrive: string | null;
  /** Extra sentences for when the drive's Board-ID is unknown. */
  unknownIdNote: string | null;
}
/** Everything the site shows about a board (embermesh em-web/src/board_page.rs). */
export interface BoardPage {
  title: string;
  maker: string;
  /** Other search words, space separated; "" for none. */
  aliases: string;
  check: string | null;
  antenna: string | null;
  connect: string | null;
  downloadMode: string | null;
  /** All empty for the nRF54L15 (a WebUSB probe). */
  ports: BoardPorts;
  /** nRF52840 only, null elsewhere. */
  hints: BootloaderHints | null;
  /** The OTAFIX update passed on the bench on this board. */
  otafixTested: boolean;
  /** The GDFU install passed on the bench. Absent in an older em-web: not tested. */
  gdfuTested?: boolean;
}
export interface BoardInfo {
  name: string;
  alias: string;
  chip: Chip;
  flashSize: number;
  app: Region;
  data: Region[];
  ext: Region | null;
  backupFiles: BackupFile[];
  /** Absent in an em-web that predates it: policy then falls back to HIDDEN_BOARDS. */
  status?: BoardReleaseStatus;
  // The next four are absent in an em-web older than the ESP32-S3 board checks (EspChecks).
  /** How an ESP32-S3 board's USB port reaches the chip; null for the nRF boards. */
  usb?: "usb-serial-jtag" | "uart-bridge" | null;
  /** USB ids of that port (the bridge's, or the chip's own). */
  usbIds?: { vid: number; pid: number }[];
  /** Bytes of PSRAM inside the chip's package (0: none); null when the board does not say. */
  embeddedPsram?: number | null;
  /** How the project name of this board's images starts; null when they carry no marker. */
  appMarker?: string | null;
  /** Absent in an older em-web. Use it only through src/catalog/board-data.ts, which checks it. */
  page?: BoardPage;
}
export declare function boards(): BoardInfo[];

// em-flashrules
export type Format = "EspMerged" | "EspApp" | "Uf2" | "IntelHex" | "Elf" | "RawBin";
export type Step =
  | { kind: "write"; addr: number; from: number; len: number }
  | { kind: "eraseOtadata"; addr: number; len: number }
  | { kind: "program"; format: Format; spans: Region[] };
export interface Finding {
  code: string;
  detail: string;
}
export interface Verdict {
  format: Format | null;
  plan: { format: Format; steps: Step[]; touches: Region[] } | null;
  needsNodeTable: boolean;
  confirm: ("ReplaceBootloader" | "BoardUnverified")[];
  warnings: Finding[];
  refusals: Finding[];
}
export declare function checkForeign(
  board: string,
  image: Uint8Array,
  espTable?: Uint8Array,
): Verdict;
export type TableKind = { kind: "ours" } | { kind: "foreign"; why: string } | { kind: "blank" };
export declare function espTableKind(
  board: string,
  table: Uint8Array /*0x1000 @0x8000*/,
): TableKind;
export interface EspReleaseLayout {
  boot: Region /*0..0x9000*/;
  appSlot: Region;
  appInMerged: Region;
  otadata: Region;
}
// throws unless table is ours for board
export declare function espReleaseLayout(board: string, merged: Uint8Array): EspReleaseLayout;

/** Which board an ESP32-S3 app's descriptor marks; `board` is the canonical name. */
export type EspAppBoard =
  { kind: "none" } | { kind: "unmarked" } | { kind: "marked"; alias: string; board: string };
export type EspBoardGate = "pass" | "needs-backup" | "E_ESP_OTHER_BOARD";
export type EspPsramCheck =
  | { kind: "notChecked" }
  | { kind: "match"; found: string }
  | { kind: "unread"; expected: string }
  | {
      kind: "contradiction";
      expected: string;
      found: string;
      looksLike: string | null;
      alsoLooksLike: string | null;
    };
/**
 * The ESP32-S3 board checks. Optional exports: an older em-web has none of them, so they are not
 * declared as functions here; src/wasm/esp-checks.ts looks for them.
 */
export interface EspChecks {
  /** `head`: the first bytes of the app, at least 0x70. */
  espAppBoard(head: Uint8Array): EspAppBoard;
  /** May an image for `board` go on a node of ours whose booted app starts with `head`. */
  espBoardGate(board: string, head: Uint8Array): EspBoardGate;
  /** eFuse block 1 words 4 and 5; leave `word5` undefined when it was not read. */
  espPsramCheck(board: string, word4: number, word5: number | undefined): EspPsramCheck;
}

// ota_image (role = xtask role name; em-web maps it to the header spelling)
export interface OtaInfo {
  board: string;
  role: string;
  version: string;
  bodyOffset: 160;
  bodyLen: number;
}
export declare function verifyOta(
  pkg: Uint8Array,
  board: string,
  role: string,
  otaPubkey: Uint8Array,
): OtaInfo;
export interface OtaInspect {
  board: string;
  role: string;
  version: string;
  bodyOffset: 160;
  bodyLen: number;
  /** SHA-256 of the app image after the header: 64 lowercase hex characters. */
  sha256: string;
  unsigned: boolean;
}
/** Structure, size, app prefix and hash like verifyOta, but no signature check (the device does that). */
export declare function inspectOta(pkg: Uint8Array, board: string, role: string): OtaInspect;
export declare function verifyManifest(
  pubkey: Uint8Array,
  manifest: Uint8Array,
  sig: Uint8Array,
): boolean;
/** Parses a manifest .sig file: exactly 128 lowercase hex chars and an optional final newline. Throws E_SIG. */
export declare function parseManifestSig(text: string): Uint8Array;

// nRF52 bootloader drive (em-backup)
export interface BootInfo {
  version: string;
  model: string;
  boardId: string;
  /** The `SoftDevice:` line (e.g. "S140 version 6.1.1"); null when the bootloader prints none. */
  softdevice?: string | null;
}
export declare function parseBootInfo(text: string): BootInfo;
// throws E_BOOT_OTHER_BOARD
export declare function checkBootInfo(board: string, info: BootInfo): "match" | "unknown";
// exact app.bin size
export declare function appFromCurrentUf2(board: string, current: Uint8Array): Uint8Array;
export declare function classifyApp(
  board: string,
  app: Uint8Array,
): "embermesh" | "maint" | "wipe" | "foreign" | "blank";
/** The board's bond.bin (exact size) out of CURRENT.UF2; E_UF2 when the window is not covered. */
export declare function bondFromCurrentUf2(board: string, current: Uint8Array): Uint8Array;

// OTAFIX bootloader update rules (em-web)
/** The manifest's `bootloader` object of an otafix-dfu entry. */
export interface OtafixPinned {
  name: string;
  version: string;
  boardId: string;
  replacesBoardIds?: string[];
  softdevice: string;
}
export interface OtafixPlan {
  stock: boolean;
  from: string;
  to: string;
  appBase: number;
}
/**
 * May the pinned OTAFIX bootloader (`pinnedJson`, an OtafixPinned as JSON) go on `board` over the
 * one `infoText` (INFO_UF2.TXT) describes. Throws E_OTAFIX_BOARD, E_OTAFIX_VERSION,
 * E_OTAFIX_NOT_NEWER, E_OTAFIX_SD, E_OTAFIX_INPUT, E_BOOT_INFO or E_LAYOUT.
 */
export declare function otafixCheck(
  board: string,
  infoText: string,
  pinnedJson: string,
): OtafixPlan;
/** INFO_UF2.TXT after the update must show the pinned version and Board-ID: E_OTAFIX_NOT_APPLIED. */
export declare function otafixAfterCheck(infoText: string, pinnedJson: string): void;

// GDFU bootloader update rules (em-web). The pin is an OtafixPinned whose name is "GDFU".
export interface GdfuPlan {
  from: string;
  to: string;
  appBase: number;
  /** The installed bootloader is not GDFU. */
  switching: boolean;
  /** The installed version is the pinned one. */
  reinstall: boolean;
}
/**
 * Optional exports: an older em-web has none, so they are not declared as functions here;
 * src/wasm/gdfu-checks.ts looks for them.
 */
export interface GdfuChecks {
  /** Throws E_GDFU_*, E_BOOT_INFO or E_LAYOUT. */
  gdfuCheck(board: string, infoText: string, pinnedJson: string, reinstall: boolean): GdfuPlan;
  gdfuAfterCheck(infoText: string, pinnedJson: string): void;
}

// maint codec (em-maint); the host retry policy is in TS
export type MaintCmd = 1 | 2 | 3 | 4 | 5;
export type MaintRegion = 1 | 2 | 3;
export declare function maintEncode(cmd: MaintCmd, seq: number, payload: Uint8Array): Uint8Array;
export declare class MaintReceiver {
  constructor();
  push(b: Uint8Array): number;
  gap(): void;
  clear(): void;
  next(): { status: number; seq: number; payload: Uint8Array } | null;
}
export declare function maintReadArgs(r: MaintRegion, offset: number, len: number): Uint8Array;
export declare function maintWriteArgs(
  r: MaintRegion,
  offset: number,
  sector: Uint8Array,
): Uint8Array;
export declare function maintShaArgs(r: MaintRegion, offset: number, len: number): Uint8Array;
export interface MaintChecked {
  deviceId: string /*16 upper hex*/;
  board: string /*cleaned*/;
  files: { file: BackupFileName; region: MaintRegion; len: number }[];
  writeDisabled: boolean;
  wdtMs: number;
}
// port of check_info
export declare function maintCheckInfo(
  board: string,
  infoPayload: Uint8Array,
  expectDevice: string | null,
): MaintChecked;

// backup archive (em-backup)
export interface BackupMeta {
  board: string;
  chip: Chip;
  source: string;
  device: string | null;
  files: BackupFileName[];
}
export declare function boardText(board: string, source: string, device: string | null): string;
// adds .crc, validates names/sizes
export declare function packArchive(board: string, files: Record<string, Uint8Array>): Uint8Array;
export declare function unpackArchive(
  board: string,
  tar: Uint8Array,
): { meta: BackupMeta; files: Record<string, Uint8Array> };
export interface EnvelopeParams {
  kdf: 1;
  mKib: number;
  t: number;
  p: number;
  salt: Uint8Array;
  iv: Uint8Array;
}
// 48 bytes = AAD
export declare function envelopeHeader(p: EnvelopeParams): Uint8Array;
export declare function envelopeParse(file: Uint8Array): EnvelopeParams & { ciphertextOffset: 48 };

// em-age: opens a T-Deck backup file (age v1, passphrase). Throws EmError with E_AGE_FORMAT,
// E_AGE_WORK_FACTOR, E_AGE_BAD_PASSPHRASE, E_AGE_CORRUPT or E_NO_MEMORY.
export declare function decryptBackup(file: Uint8Array, passphrase: string): Uint8Array;
