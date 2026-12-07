// UI state and the shapes the panels share.
import type { Chip } from "../wasm/types";

export type TabId = "install" | "backup" | "restore" | "erase" | "bootloader";
export type RoleId = "companion" | "repeater" | "room_server" | "sensor" | "kiss" | "observer";
export type RegionKind = "sys" | "app" | "data" | "boot" | "free";
export type Op = "read" | "write" | "erase";
export type BoardStatus = "ok" | "dev" | "soon" | "experimental";

export interface UiRegion {
  name: string;
  start: number;
  end: number;
  kind: RegionKind;
}

/** What the panels need to know about a board. The catalog task supplies the real ones. */
export interface UiBoard {
  id: string;
  name: string;
  maker: string;
  chip: Chip;
  status: BoardStatus;
  /** How the browser talks to it, e.g. "Web Serial, USB-Serial-JTAG (303A:1001)". */
  via: string;
  /** What the identifier below is: "MAC", "USB serial", "Probe serial". */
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
  /** Release file stem, e.g. "xiao_esp32s3". */
  stem: string;
}

export interface RestoreFile {
  name: string;
  from: string;
  same: boolean;
  full: boolean;
  content: string;
}

export interface SavedBackup {
  boardId: string;
  name: string;
  enc: boolean;
  size: string;
  hash: string;
  viaBootloader: boolean;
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
  blFw: RoleId | "none" | null;
  blAfter: "restore" | "fresh";
  blSave: boolean;
  lastBk: SavedBackup | null;
  running: boolean;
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
    lastBk: null,
    running: false,
  };
}

export const TAB_NAMES: Record<TabId, string> = {
  install: "Install",
  backup: "Back up",
  restore: "Restore",
  erase: "Erase",
  bootloader: "Bootloader",
};

export const ROLE_NAMES: Record<RoleId | "none", string> = {
  companion: "Companion",
  repeater: "Repeater",
  room_server: "Room server",
  sensor: "Sensor",
  kiss: "KISS modem",
  observer: "Observer",
  none: "No firmware",
};

export const ROLE_BLURBS: Record<RoleId | "none", string> = {
  companion: "Phone app over BLE",
  repeater: "Relays mesh traffic",
  room_server: "Shared message board",
  sensor: "Telemetry node",
  kiss: "Radio modem for a host",
  observer: "Listens and reports to MQTT",
  none: "Wipe only, stay in bootloader",
};
