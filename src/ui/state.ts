// UI state and the shapes the panels share.
import type { BootKind, GdfuBand, GdfuBootloader, OtafixBootloader } from "../catalog/types";
import type { NodeVersion } from "../drivers/types";
import type { Chip } from "../wasm/types";
import type { FileCheck } from "./inspect-file";

export type TabId = "install" | "backup" | "restore" | "erase" | "bootloader" | "recover";
export type RoleId = "companion" | "repeater" | "room-server" | "sensor" | "kiss" | "observer";
export type RegionKind = "sys" | "app" | "data" | "boot" | "free";
export type Op = "read" | "write" | "erase";
/** "untested": ships, but is not yet proven on real hardware (the picker and panels say so). */
export type BoardStatus = "ok" | "untested" | "soon" | "experimental";

/** What a region is for. The lit-region rules key on this, never on the display name. */
export type RegionId = "sys" | "app" | "bonds" | "lfs" | "boot" | "free" | "ext";

export interface UiRegion {
  id: RegionId;
  name: string;
  start: number;
  end: number;
  kind: RegionKind;
}

/** What the node's bootloader allows for one GDFU package (em-web's gdfuCheck). */
export type GdfuOffer =
  | { state: "ok" }
  /** The installed version: only "Reinstall to change the radio band" applies. */
  | { state: "same" }
  | { state: "newer"; why: string }
  | { state: "refused"; why: string };

export interface UiGdfuPackage {
  path: string;
  pin: GdfuBootloader;
  /** Absent until the drive has been read. */
  offer?: GdfuOffer;
}

/** The GDFU choice of the Bootloader tab: the release's packages for this board, by band. */
export interface UiGdfu {
  packages: Partial<Record<GdfuBand, UiGdfuPackage>>;
  /** The GDFU install passed on the bench on this board. */
  tested: boolean;
  /** The drive reports a GDFU bootloader. */
  installed: boolean;
  /** A GDFU update stopped after the new bootloader went on. */
  finish: boolean;
}

/** What the panels need to know about a board. Layout and names are the catalog's; the device facts are not known until a driver connects. */
export interface UiBoard {
  id: string;
  name: string;
  maker: string;
  chip: Chip;
  status: BoardStatus;
  /** How the browser talks to it, e.g. "Web Serial, USB-Serial-JTAG (303A:1001)". */
  via: string;
  /** What the identifier below is: "MAC", "USB serial", "Device ID". */
  idKind: string;
  deviceId: string;
  firmware: string;
  bootloader: string;
  flash: string;
  /** "current" = OTAFIX installed, "stock" = update suggested, "na" = no such bootloader. */
  otafix: "current" | "stock" | "na";
  regions: UiRegion[];
  ext: UiRegion[] | null;
  tabs: TabId[];
  roles: RoleId[];
  defaultRole: RoleId;
  /** Manifest path of the install image of each role, for display. */
  images: Partial<Record<RoleId, string>>;
  /** Roles the release has for this board that the site cannot install, as the manifest spells them. */
  notOffered?: readonly string[];
  /** Manifest path of the OTAFIX updater package, if the release has one. */
  otafixImage: string | null;
  /** The bootloader that package installs (from the signed manifest). */
  otafixPin?: OtafixBootloader | null;
  /** Why the connected node cannot take that update (wrong Board-ID, not older, SoftDevice). */
  otafixBlock?: string | null;
  /**
   * The new bootloader is on the node but the update did not finish (the journal says so, or the
   * app area is blank): the Bootloader tab offers "Finish bootloader update".
   */
  otafixFinish?: boolean;
  /** The drive reports a GDFU bootloader (set once an identify has read it). */
  runsGdfu?: boolean;
  /** GDFU, when the release and em-web offer it for this board; absent or null otherwise. */
  gdfu?: UiGdfu | null;
  /** The bootloader a stopped run was installing: it is finished before another is chosen. */
  lockedBoot?: BootKind;
  /** Manifest path of the board's wipe .uf2 (a plain download), if the release has one. */
  wipeUf2?: string | null;
  /** The firmware version the connected node reported at Connect (null: not reported). */
  nodeVersion?: NodeVersion | null;
  /** Other words the picker's search finds it by. */
  aliases?: string;
  /** What to know before connecting this board (look-alikes, antenna, how to connect). */
  notes?: string[];
  /** A screen that EmberMesh does not drive yet. Only where EmberMesh gets installed: another firmware may drive it. */
  screen?: string;
  /** The release's firmware files of this board, by role; absent or empty without a release. */
  downloads?: readonly UiRoleFiles[];
  /** Behind a USB-UART bridge: reading the flash takes longer. */
  slowLink?: boolean;
  /**
   * ESP32-S3: why every install on the connected node needs a backup (nothing on it says it is
   * this board); null when that is not so. "This is a new node" is then not offered
   * (ops/esp-board.ts enforces it).
   */
  mustBackUp?: string | null;
}

export interface RestoreFile {
  name: string;
  from: string;
  same: boolean;
  /**
   * "Everything" is chosen: the whole flash (ESP32-S3, nRF54L15), or on an nRF52 the app too
   * (`hasApp`). False: data only.
   */
  full: boolean;
  /** nRF52: the backup holds app.bin, so the app can go back with the data. */
  hasApp?: boolean;
  content: string;
  /** What parseBackup reported; absent until the file has been parsed. */
  parsed?: { unencrypted: boolean; warning: string | null };
  /** The file's bytes, as picked (real runs only). Parsed again by the operation itself. */
  bytes?: Uint8Array;
  /** True when the file starts with the encrypted-envelope magic: it needs a passphrase. */
  encrypted?: boolean;
}

/** Where one file of the release stands on its way to the user's computer. */
export interface FileDownload {
  busy: boolean;
  /** What is said under the button: the check going on, or how it went. */
  note: string;
  /** Show this on the button that is on the page now. */
  show(): void;
}

/** The kinds of release file that are a role's firmware, in the order the site lists them. */
export type FirmwareKind = "nrf-uf2" | "nrf-dfu" | "esp-ota" | "esp-merged" | "nrf54-hex";

/** The firmware files the release has of one role, for download. */
export interface UiRoleFiles {
  role: string;
  files: readonly { kind: FirmwareKind; path: string }[];
}

/** A firmware file the user picked from their computer. Never verified. */
export interface LocalFile {
  name: string;
  bytes: Uint8Array;
}

export interface SavedBackup {
  boardId: string;
  name: string;
  enc: boolean;
  size: string;
  hash: string;
  viaBootloader: boolean;
}

/**
 * The backup file that "Flash other firmware" keeps of this node, still encrypted: the last one
 * saved before a run began to change the node.
 */
export interface SealedBackup {
  boardId: string;
  /** The node it was read from. */
  deviceId: string;
  name: string;
  bytes: Uint8Array;
  /** The hash of `bytes`, as in the session backup's `savedSha256`: tells a later save apart. */
  savedSha256: Promise<string>;
  /** What it was sealed with: the fields may hold another passphrase by the time it is needed. */
  passphrase: string;
  /** False: it holds no firmware (an nRF52840 without an app), only data. */
  hasApp: boolean;
  /** The page could not tell whether the node's firmware and data were complete (nRF52840). */
  unverified: boolean;
  /** A run since then began to change the node: a newer backup may be of a half-written one. */
  wrote: boolean;
}

/** How the last run of "Flash other firmware" ended, for the page that says so. */
export interface OtherDone {
  /** The name of the firmware file that went on. */
  file: string;
  /** The backup file saved by that run; null when it used the one in this tab. */
  backup: SavedBackup | null;
  /** A bootloader update that was finished with an earlier file: see actions.ts `ActionResult`. */
  earlier?: string | null;
  /** The bootloader that went on with it, if any. */
  boot: BootKind | null;
  /** "Put the old firmware back": not tried, cut short, or done. */
  back: "no" | "stopped" | "done";
  /** The backup that was put back was an unverified one. */
  unverified?: boolean;
}

export interface WipeChoice {
  bonds: boolean;
  lfs: boolean;
  ext: boolean;
}

export interface UiState {
  boardId: string | null;
  tab: TabId;
  keep: boolean;
  role: RoleId | null;
  enc: boolean;
  pw1: string;
  pw2: string;
  wipe: WipeChoice;
  confirm: string;
  bk: RestoreFile | null;
  clone: boolean;
  /** "local": the user's own file (`local`), from "Flash other firmware" only. */
  blFw: RoleId | "none" | "local" | null;
  blAfter: "restore" | "fresh";
  blSave: boolean;
  /** Which bootloader is chosen; null: the default for the node (ui/rules.ts bootChoice). */
  bootChoice: BootKind | null;
  /** GDFU's radio band. Never preselected. */
  blBand: GdfuBand | null;
  /** "A failed bootloader install needs an SWD probe", ticked for an untested board. */
  blAck: boolean;
  /** "Reinstall to change the radio band". */
  blReinstall: boolean;
  lastBk: SavedBackup | null;
  running: boolean;
  /** Install from the signed release, or from a file of the user's own (unverified). */
  src: "release" | "local";
  local: LocalFile | null;
  /** The user ticked the box that says the local file is not verified. */
  localAck: boolean;
  /** Passphrase of the backup file being opened (Restore, Recover). */
  rpass: string;
  /** Why the chosen backup file could not be opened (wrong passphrase, wrong board, ...). */
  bkError: string | null;
  /** Erase: also offer to save the safety backup as an encrypted file. */
  saveSafety: boolean;
  /**
   * The firmware and wipe files being saved, saved or refused, by path; kept here so a re-render
   * keeps them. A new map for another board or release.
   */
  downloads: Map<string, FileDownload>;
  /**
   * Install: "This is a new node: install without a backup". Null until the user touches it; then
   * it follows the node (ticked for a node with no firmware).
   */
  newNode: boolean | null;
  /** What the page can say about `local`; null while there is no file or it is being checked. */
  fileCheck: FileCheck | null;
  /** Install: the run takes and saves its own backup before it writes. */
  backupFirst: boolean;
  /** Other firmware: use the backup held in this tab, where that is offered. */
  useTabBackup: boolean;
  /**
   * The id of the ESP32-S3 whose partition table a run may have changed since the last Back up. An
   * install refuses the backups taken before that.
   */
  tableChanged: string | null;
  otherDone: OtherDone | null;
  /**
   * Kept across retries once a run has begun to change the node: after a write that stopped, the
   * next backup is of a node that is only half written.
   */
  sealed: SealedBackup | null;
}

export function initialState(boardId: string | null): UiState {
  return {
    boardId,
    tab: "install",
    keep: true,
    role: null,
    enc: true,
    pw1: "",
    pw2: "",
    wipe: { bonds: true, lfs: true, ext: true },
    confirm: "",
    bk: null,
    clone: false,
    blFw: null,
    blAfter: "restore",
    blSave: true,
    bootChoice: null,
    blBand: null,
    blAck: false,
    blReinstall: false,
    lastBk: null,
    running: false,
    src: "release",
    local: null,
    localAck: false,
    rpass: "",
    bkError: null,
    saveSafety: false,
    downloads: new Map(),
    newNode: null,
    fileCheck: null,
    backupFirst: false,
    useTabBackup: false,
    tableChanged: null,
    otherDone: null,
    sealed: null,
  };
}

export const TAB_NAMES: Record<TabId, string> = {
  install: "Install",
  backup: "Back up",
  restore: "Restore",
  erase: "Erase",
  bootloader: "Bootloader",
  recover: "Recover",
};

export const ROLE_NAMES: Record<RoleId | "none", string> = {
  companion: "Companion",
  repeater: "Repeater",
  "room-server": "Room server",
  sensor: "Sensor",
  kiss: "KISS modem",
  observer: "Observer",
  none: "No firmware",
};

/** A role of the manifest by name: one the site offers, or only knows, or its own word for it. */
export function roleName(role: string): string {
  const names: Readonly<Record<string, string>> = {
    ...ROLE_NAMES,
    "repeater-uplink": "Repeater with MQTT uplink",
    "room-server-uplink": "Room server with MQTT uplink",
  };
  return Object.hasOwn(names, role) ? (names[role] ?? role) : role;
}

export const ROLE_BLURBS: Record<RoleId | "none", string> = {
  companion: "Phone app over BLE",
  repeater: "Relays mesh traffic",
  "room-server": "Shared message board",
  sensor: "Telemetry node",
  kiss: "Radio modem for a host",
  observer: "Listens and reports to MQTT",
  none: "Wipe only, stay in bootloader",
};
