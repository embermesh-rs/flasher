/* tslint:disable */
/* eslint-disable */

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
export type BoardReleaseStatus = "released" | "untested" | "unreleased";

/** A USB id the browser's port chooser filters on; `pid` null: any product of that vendor. */
export interface UsbFilter { vid: number; pid: number | null }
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
    /** No reset button: how to open the bootloader, imperative phrase, no full stop. */
    enter: string | null;
    /** No reset button: how to force a restart, imperative phrase, no parentheses, no full stop. */
    restart: string | null;
    /** OTAFIX Bluetooth DFU name. */
    bleName: string | null;
    /** OTAFIX drive label. */
    drive: string | null;
    /** The vendor bootloader's drive label where it differs. */
    stockDrive: string | null;
    /** Extra sentences when the drive's Board-ID is unknown. */
    unknownIdNote: string | null;
}
export interface BoardPage {
    /** The name a person knows the board by. */
    title: string;
    maker: string;
    /** Other search words, space separated, "" for none. */
    aliases: string;
    check: string | null;
    antenna: string | null;
    connect: string | null;
    downloadMode: string | null;
    /** All empty for nRF54L15 (WebUSB probe). */
    ports: BoardPorts;
    /** nRF52840 only, null elsewhere. */
    hints: BootloaderHints | null;
    /** The OTAFIX update passed on the bench on this board. */
    otafixTested: boolean;
    /** The GDFU install passed on the bench on this board. */
    gdfuTested: boolean;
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
    status: BoardReleaseStatus;
    /** How the board's USB port reaches the chip; null for the nRF boards (no ESP32-S3). */
    usb: "usb-serial-jtag" | "uart-bridge" | null;
    /** USB vendor and product ids of the port in `usb` (the bridge's, or the chip's own). */
    usbIds: { vid: number; pid: number }[];
    /** Bytes of PSRAM inside the chip's package, as the board's chip variant has it; null when the board does not declare it. */
    embeddedPsram: number | null;
    /** The start of the project name in the app descriptor of this board's images; null for a board whose images carry no marker. */
    appMarker: string | null;
    /** What the flasher shows for the board. */
    page: BoardPage;
}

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
export type TableKind = { kind: "ours" } | { kind: "foreign"; why: string } | { kind: "blank" };
/** What an ESP32-S3 app's descriptor says about its board; `board` is the canonical name. */
export type EspAppBoard =
| { kind: "none" }
| { kind: "unmarked" }
| { kind: "marked"; alias: string; board: string };
/** The board gate for an image onto a node whose table is ours: go on, go on only with a current backup of the node, or the refusal code. */
export type EspBoardGate = "pass" | "needs-backup" | "E_ESP_OTHER_BOARD";
/** The chip's embedded PSRAM against the board's. In a contradiction, `alsoLooksLike` is a second board with the same chip as `looksLike`, which the eFuse cannot tell apart; name both. */
export type EspPsramCheck =
| { kind: "notChecked" }
| { kind: "match"; found: string }
| { kind: "unread"; expected: string }
| { kind: "contradiction"; expected: string; found: string; looksLike: string | null; alsoLooksLike: string | null };
export interface EspReleaseLayout {
    boot: Region;
    appSlot: Region;
    appInMerged: Region;
    otadata: Region;
}

export interface OtaInfo {
    board: string;
    role: string;
    version: string;
    bodyOffset: 160;
    bodyLen: number;
}

export interface OtaInspect {
    board: string;
    role: string;
    version: string;
    bodyOffset: 160;
    bodyLen: number;
    sha256: string;
    unsigned: boolean;
}

export interface BootInfo {
    version: string;
    model: string;
    boardId: string;
    softdevice?: string | null;
}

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

export interface GdfuPlan {
    from: string;
    to: string;
    appBase: number;
    /** The installed bootloader is not GDFU. */
    switching: boolean;
    /** The same version is installed again (to change the radio band). */
    reinstall: boolean;
}

export type MaintCmd = 1 | 2 | 3 | 4 | 5;
export type MaintRegion = 1 | 2 | 3;
export interface MaintChecked {
    deviceId: string;
    board: string;
    files: { file: BackupFileName; region: MaintRegion; len: number }[];
    writeDisabled: boolean;
    wdtMs: number;
}

export interface BackupMeta {
    board: string;
    chip: Chip;
    source: string;
    device: string | null;
    files: BackupFileName[];
}
export interface EnvelopeParams {
    kdf: 1;
    mKib: number;
    t: number;
    p: number;
    salt: Uint8Array;
    iv: Uint8Array;
}



/**
 * Collects the bytes of the device's replies and yields the frames in them.
 */
export class MaintReceiver {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Forgets everything held and wipes the buffer.
     */
    clear(): void;
    /**
     * The line was idle for the recovery gap: ends the discarding a bad frame began.
     */
    gap(): void;
    /**
     * An empty receiver.
     */
    constructor();
    /**
     * The next reply: `null` when more bytes are needed. Throws `E_MAINT_*` for a bad frame
     * (the receiver then drops input until `gap`).
     */
    next(): { status: number; seq: number; payload: Uint8Array } | null;
    /**
     * Adds bytes; returns how many were taken (all of them while a bad frame is being
     * discarded). Call `next` until it returns `null`, then push the rest.
     */
    push(b: Uint8Array): number;
}

/**
 * The board's `app.bin` (exact size) out of the bootloader's `CURRENT.UF2`.
 */
export function appFromCurrentUf2(board: string, current: Uint8Array): Uint8Array;

/**
 * The text of `board.txt` for a backup.
 */
export function boardText(board: string, source: string, device: string | null): string;

/**
 * Every board: name, alias, chip, flash size, app window, data windows, external flash, the
 * files a backup of it holds and what the flasher shows for it. The single source of the site's
 * boards.
 */
export function boards(): BoardInfo[];

/**
 * The board's `bond.bin` (exact size) out of the bootloader's `CURRENT.UF2`; `E_UF2` when the
 * file does not cover the whole bond window.
 */
export function bondFromCurrentUf2(board: string, current: Uint8Array): Uint8Array;

/**
 * Checks the bootloader's description against the board: `"match"`, `"unknown"` (a Board-ID
 * this tool does not know), or throws `E_BOOT_OTHER_BOARD`.
 */
export function checkBootInfo(board: string, info: BootInfo): "match" | "unknown";

/**
 * Judges a foreign image for a board (`cargo xtask flash --foreign` rules). `espTable` is the
 * node's 0x1000 bytes at 0x8000, for an ESP32-S3 app image.
 */
export function checkForeign(board: string, image: Uint8Array, espTable?: Uint8Array | null): Verdict;

/**
 * What an `app.bin` is. Without the tool images to compare against, only `"blank"` (erased) and
 * `"foreign"` come out of the bytes; the driver decides `"embermesh"` from the USB identity.
 */
export function classifyApp(board: string, app: Uint8Array): "embermesh" | "maint" | "wipe" | "foreign" | "blank";

/**
 * Opens a T-Deck backup file (age v1, one scrypt passphrase stanza, work factor up to 2^18)
 * and returns its payload (JSON Lines). The passphrase is taken by value and zeroed, and so
 * is the plaintext once copied out; the returned array is the caller's to drop.
 * Throws `E_AGE_FORMAT`, `E_AGE_WORK_FACTOR`, `E_AGE_BAD_PASSPHRASE`, `E_AGE_CORRUPT` or
 * `E_NO_MEMORY`.
 */
export function decryptBackup(file: Uint8Array, passphrase: string): Uint8Array;

/**
 * The 48 bytes of an envelope header (also the AAD of the encryption) for `p`.
 */
export function envelopeHeader(p: EnvelopeParams): Uint8Array;

/**
 * The parameters in the header of an envelope file; the ciphertext starts at
 * `ciphertextOffset` (48).
 */
export function envelopeParse(file: Uint8Array): EnvelopeParams & { ciphertextOffset: 48 };

/**
 * Which board the app descriptor at the start of an ESP32-S3 app (`head`: the first bytes of
 * the slot the bootloader starts, at least 0x70) marks. Never throws: a short or hostile
 * buffer is `{ kind: "none" }` or `{ kind: "unmarked" }`.
 */
export function espAppBoard(head: Uint8Array): EspAppBoard;

/**
 * The board gate (`cargo xtask flash`'s) for an image for `board` onto a node of ours (its
 * partition table is ours for `board`: `espTableKind` said `ours`) whose active app starts with
 * `head`: `"pass"`, `"needs-backup"` (go on only with a current backup of the node) or the
 * refusal code `"E_ESP_OTHER_BOARD"` (refused, backup or not). Throws `E_BOARD_UNKNOWN` for an
 * unknown board and `E_INPUT` for a board that is not an ESP32-S3.
 */
export function espBoardGate(board: string, head: Uint8Array): EspBoardGate;

/**
 * Judges the chip's embedded PSRAM, from eFuse block 1 words 4 and 5 (`0x60007054` and
 * `0x60007058`), for `board`. Leave `word5` out (`undefined` or `null`) when it was not read:
 * the result is then `unread` (warn and go on), never a reading of "no PSRAM". `contradiction`
 * refuses. Throws `E_BOARD_UNKNOWN` for an unknown board, `E_INPUT` for a board that is not an
 * ESP32-S3 or a word that is not a 32-bit unsigned integer.
 */
export function espPsramCheck(board: string, word4: number, word5: number | undefined): EspPsramCheck;

/**
 * Where the parts of a merged ESP32-S3 release go on the flash. Throws unless the image's
 * partition table is EmberMesh's own for the board.
 */
export function espReleaseLayout(board: string, merged: Uint8Array): EspReleaseLayout;

/**
 * Whether an ESP32-S3 partition table (0x1000 bytes at 0x8000) is EmberMesh's own for the board.
 */
export function espTableKind(board: string, table: Uint8Array): TableKind;

/**
 * Checks the `INFO_UF2.TXT` read after a GDFU install: it must show the pinned version and
 * Board-ID, else `E_GDFU_NOT_APPLIED`.
 */
export function gdfuAfterCheck(infoText: string, pinnedJson: string): void;

/**
 * Decides whether the pinned GDFU bootloader (`pinnedJson`: the manifest's `bootloader`
 * object) may be installed on `board` over the one `infoText` (`INFO_UF2.TXT`) describes.
 * `reinstall` allows the installed version again, to change the radio band. Throws
 * `E_GDFU_INPUT`, `E_GDFU_BOARD`, `E_GDFU_SD`, `E_GDFU_NOT_NEWER`, `E_GDFU_VERSION`, or
 * `E_BOOT_INFO` / `E_LAYOUT`.
 */
export function gdfuCheck(board: string, infoText: string, pinnedJson: string, reinstall: boolean): GdfuPlan;

/**
 * Checks an ESP32-S3 OTA package for `board` and `role` (the xtask role name) without its
 * signature, which the device checks itself: for a page that sends a local file to a device.
 */
export function inspectOta(pkg: Uint8Array, board: string, role: string): OtaInspect;

/**
 * Checks the payload of a maint INFO reply against the board's layout. If `expectDevice` is
 * given (16 hex digits) the device id must equal it.
 */
export function maintCheckInfo(board: string, infoPayload: Uint8Array, expectDevice: string | null): MaintChecked;

/**
 * A request frame of the maint protocol.
 */
export function maintEncode(cmd: MaintCmd, seq: number, payload: Uint8Array): Uint8Array;

/**
 * The payload of a READ request.
 */
export function maintReadArgs(r: MaintRegion, offset: number, len: number): Uint8Array;

/**
 * The payload of a SHA256 request.
 */
export function maintShaArgs(r: MaintRegion, offset: number, len: number): Uint8Array;

/**
 * The payload of a WRITE_SECTOR request.
 */
export function maintWriteArgs(r: MaintRegion, offset: number, sector: Uint8Array): Uint8Array;

/**
 * Checks the `INFO_UF2.TXT` read after the update: it must show the pinned version and
 * Board-ID, else `E_OTAFIX_NOT_APPLIED`.
 */
export function otafixAfterCheck(infoText: string, pinnedJson: string): void;

/**
 * Decides whether the pinned OTAFIX bootloader (`pinnedJson`: the manifest's `bootloader`
 * object) may be installed on `board` over the one `infoText` (`INFO_UF2.TXT`) describes.
 * Throws `E_OTAFIX_BOARD`, `E_OTAFIX_VERSION`, `E_OTAFIX_NOT_NEWER`, `E_OTAFIX_SD`,
 * `E_OTAFIX_INPUT`, or `E_BOOT_INFO` / `E_LAYOUT`.
 */
export function otafixCheck(board: string, infoText: string, pinnedJson: string): OtafixPlan;

/**
 * Packs a backup: `files` maps file names (`board.txt` and the board's files) to bytes. Adds
 * `.crc`, and checks names, sizes and `board.txt`. The copies of the files and the tar held in
 * this module's memory are zeroed before they are freed; a buffer that cannot be allocated
 * throws `E_NO_MEMORY`.
 */
export function packArchive(board: string, files: Record<string, Uint8Array>): Uint8Array;

/**
 * Parses the text of `INFO_UF2.TXT`.
 */
export function parseBootInfo(text: string): BootInfo;

/**
 * The 64 signature bytes in the text of a `.sig` file (what `cargo xtask sign-manifest`
 * writes): exactly 128 lowercase hex digits and at most one final `\n`. Throws `E_SIG` on
 * anything else.
 */
export function parseManifestSig(text: string): Uint8Array;

/**
 * What to check before going on with `board` when the bootloader drive `info` describes may be
 * another board's too. `null` means that no warning is defined for this case, not that the identity
 * is unique: the RAK3401 and the RAK4631 share a stock bootloader, and the RAK3401 gets `null`. A
 * warning only: [`check_boot_info_js`] makes the refusals. Throws `E_BOARD_UNKNOWN` for an unknown board.
 */
export function sharedBootloaderWarning(board: string, info: BootInfo): string | null;

/**
 * Reads and checks a backup archive (a ustar tar) for the board. The tar is taken by value
 * and zeroed before it is freed, so the files (private keys) do not stay in this module's
 * memory.
 */
export function unpackArchive(board: string, tar: Uint8Array): { meta: BackupMeta; files: Record<string, Uint8Array> };

/**
 * Whether `sig` (64 bytes) is `pubkey`'s Ed25519 signature of the manifest bytes under the
 * manifest domain. A key that cannot verify gives `false`; wrong lengths throw. The site calls
 * it once per key of its key set.
 */
export function verifyManifest(pubkey: Uint8Array, manifest: Uint8Array, sig: Uint8Array): boolean;

/**
 * Checks an ESP32-S3 OTA package as the device does, under the OTA public key. `role` is the
 * xtask role name.
 */
export function verifyOta(pkg: Uint8Array, board: string, role: string, otaPubkey: Uint8Array): OtaInfo;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_maintreceiver_free: (a: number, b: number) => void;
    readonly appFromCurrentUf2: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly boardText: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly boards: () => any;
    readonly bondFromCurrentUf2: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly checkBootInfo: (a: number, b: number, c: any) => [number, number, number, number];
    readonly checkForeign: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly classifyApp: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly decryptBackup: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly envelopeHeader: (a: any) => [number, number, number, number];
    readonly envelopeParse: (a: number, b: number) => [number, number, number];
    readonly espAppBoard: (a: number, b: number) => any;
    readonly espBoardGate: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly espPsramCheck: (a: number, b: number, c: any, d: any) => [number, number, number];
    readonly espReleaseLayout: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly espTableKind: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly gdfuAfterCheck: (a: number, b: number, c: number, d: number) => [number, number];
    readonly gdfuCheck: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number];
    readonly inspectOta: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly maintCheckInfo: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly maintEncode: (a: any, b: any, c: number, d: number) => [number, number, number, number];
    readonly maintReadArgs: (a: any, b: any, c: any) => [number, number, number, number];
    readonly maintShaArgs: (a: any, b: any, c: any) => [number, number, number, number];
    readonly maintWriteArgs: (a: any, b: any, c: number, d: number) => [number, number, number, number];
    readonly maintreceiver_clear: (a: number) => void;
    readonly maintreceiver_gap: (a: number) => void;
    readonly maintreceiver_new: () => number;
    readonly maintreceiver_next: (a: number) => [number, number, number];
    readonly maintreceiver_push: (a: number, b: number, c: number) => number;
    readonly otafixAfterCheck: (a: number, b: number, c: number, d: number) => [number, number];
    readonly otafixCheck: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly packArchive: (a: number, b: number, c: any) => [number, number, number];
    readonly parseBootInfo: (a: number, b: number) => [number, number, number];
    readonly parseManifestSig: (a: number, b: number) => [number, number, number, number];
    readonly sharedBootloaderWarning: (a: number, b: number, c: any) => [number, number, number];
    readonly unpackArchive: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly verifyManifest: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly verifyOta: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number];
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
