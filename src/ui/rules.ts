// Pure rules behind the panels: which regions an action lights, and when it may start.
import {
  BackupError,
  checkNewPassphrase,
  MIN_PASSPHRASE_CODE_POINTS,
  passphraseLength,
} from "../backup/envelope";
import type { Chip } from "../wasm/types";
import type {
  Op,
  RegionId,
  RestoreFile,
  RegionKind,
  TabId,
  UiBoard,
  UiState,
  WipeChoice,
} from "./state";

/** Key under which the external-flash bar is lit (it is one bar, not per region). */
export const EXT_KEY = "ext";

export interface LightingBoard {
  chip: Chip;
  regions: { id: RegionId; kind: RegionKind }[];
  hasExt: boolean;
  otafix: boolean;
  /** The bootloader is in; only the wipe, data and app of the update are left. */
  otafixFinish?: boolean;
}

export interface LightingOptions {
  keep: boolean;
  wipe: WipeChoice;
  restore: Pick<RestoreFile, "full"> | null;
  blNone: boolean;
}

/**
 * What each action does to each region: read, write or erase. Keyed by region id, plus
 * `EXT_KEY` for the external flash. Regions not in the result are untouched.
 *
 * ESP has one "app" region that holds the boot loader, partition table and app slots, so
 * install lights it whole. On nRF52 the SoftDevice and bootloader are never part of a backup.
 */
export function regionOps(
  board: LightingBoard,
  tab: TabId,
  o: LightingOptions,
): Record<string, Op> {
  const ops: Record<string, Op> = {};
  const esp = board.chip === "ESP32-S3";
  const has = (id: RegionId): boolean => board.regions.some((r) => r.id === id);

  if (tab === "install") {
    ops["app"] = "write";
    if (!o.keep) {
      ops["bonds"] = "erase";
      ops["lfs"] = "erase";
      if (!esp && board.hasExt) ops[EXT_KEY] = "erase";
    }
  }
  if (tab === "backup") {
    for (const r of board.regions) {
      if (esp || r.kind === "app" || r.kind === "data") ops[r.id] = "read";
    }
    if (board.hasExt) ops[EXT_KEY] = "read";
  }
  if (tab === "restore" && o.restore !== null) {
    for (const r of board.regions) {
      if (r.kind === "data" || (o.restore.full && r.kind === "app")) ops[r.id] = "write";
    }
    if (board.hasExt) ops[EXT_KEY] = "write";
  }
  if (tab === "recover") {
    // Whole chip: erased, then the full backup is written back.
    for (const r of board.regions) ops[r.id] = "write";
  }
  if (tab === "erase") {
    if (o.wipe.bonds && has("bonds")) ops["bonds"] = "erase";
    if (o.wipe.lfs) ops["lfs"] = "erase";
    if (board.hasExt && o.wipe.ext) ops[EXT_KEY] = "erase";
  }
  if (tab === "bootloader" && (!board.otafix || board.otafixFinish === true)) {
    if (board.otafixFinish !== true) ops["boot"] = "write";
    ops["app"] = o.blNone ? "erase" : "write";
    ops["bonds"] = "erase";
    ops["lfs"] = "erase";
    if (board.hasExt) ops[EXT_KEY] = "erase";
  }
  return ops;
}

export function lightingFor(board: UiBoard, tab: TabId, s: UiState): Record<string, Op> {
  return regionOps(
    {
      chip: board.chip,
      regions: board.regions,
      hasExt: board.ext !== null,
      otafix: board.otafix === "current",
      otafixFinish: board.otafixFinish === true,
    },
    tab,
    { keep: s.keep, wipe: s.wipe, restore: s.bk, blNone: s.blFw === "none" },
  );
}

/** The short code typed to confirm an erase: the last four characters of the device id. */
export function confirmCode(deviceId: string): string {
  return deviceId.replace(/[^0-9A-Za-z]/g, "").slice(-4);
}

/** Does what the user typed match what was asked for? Case-insensitive, ignores outer space. */
export function typedMatches(input: string, expected: string): boolean {
  const want = expected.trim().toLowerCase();
  return want !== "" && input.trim().toLowerCase() === want;
}

/** Whether the two passphrases pass the same check the backup envelope applies when sealing. */
export function passphraseOk(pw1: string, pw2: string): boolean {
  try {
    checkNewPassphrase(pw1, pw2);
    return true;
  } catch (e) {
    if (e instanceof BackupError) return false;
    throw e;
  }
}

/** Shown before anything is typed, so the rule is known up front. */
export const PASSPHRASE_RULE = `At least ${String(MIN_PASSPHRASE_CODE_POINTS)} characters. If you forget it, the backup can't be opened.`;

/**
 * What is wrong with the passphrase pair, in words, or "" when there is nothing to say yet
 * (nothing typed) or nothing wrong. Pair with `passphraseOk` for whether to enable the button.
 */
export function passphraseProblem(pw1: string, pw2: string): string {
  if (pw1 === "" && pw2 === "") return "";
  if (passphraseLength(pw1) < MIN_PASSPHRASE_CODE_POINTS) {
    return `Passphrase must be at least ${String(MIN_PASSPHRASE_CODE_POINTS)} characters.`;
  }
  return passphraseOk(pw1, pw2) ? "" : "The two passphrases don't match.";
}

/** Whether the action button of the current tab is enabled. */
/**
 * Install: the box "This is a new node: install without a backup" is offered when a backup would
 * otherwise be required and this tab has none. Never on an nRF54L15 (its backup is always
 * required). A release install that keeps data on a node running EmberMesh needs no backup.
 */
export function newNodeOffered(board: UiBoard, s: UiState, hasBackup: boolean): boolean {
  if (s.tab !== "install" || hasBackup || board.chip === "nRF54L15") return false;
  if (s.src === "local" || !s.keep) return true;
  return board.firmware !== "EmberMesh";
}

/** True when the box is shown as this node having no firmware (pre-ticked unless unticked). */
export function newNodeBlank(board: UiBoard): boolean {
  return board.nodeBlank === true && board.chip !== "nRF54L15";
}

/** Whether the install skips the backup: offered, and ticked (a blank node starts ticked). */
export function skipBackupChosen(board: UiBoard, s: UiState, hasBackup: boolean): boolean {
  return newNodeOffered(board, s, hasBackup) && (s.newNode ?? newNodeBlank(board));
}

export function canStart(board: UiBoard, s: UiState): boolean {
  if (s.running) return false;
  switch (s.tab) {
    case "install":
      if (s.src === "local") return s.local !== null && s.localAck;
      return board.status !== "soon" && board.roles.length > 0;
    case "backup":
      return !s.enc || passphraseOk(s.pw1, s.pw2);
    case "restore":
      return s.bk?.parsed !== undefined && (s.bk.same || s.clone);
    case "recover":
      return s.bk?.parsed !== undefined && s.bk.same;
    case "erase": {
      const w = s.wipe;
      const any = w.bonds || w.lfs || (board.ext !== null && w.ext);
      const saved = !s.saveSafety || passphraseOk(s.pw1, s.pw2);
      return any && saved && typedMatches(s.confirm, confirmCode(board.deviceId));
    }
    case "bootloader": {
      // The update can stop part way (at the double-press, or after the wipe), so the backup is
      // always saved as a file; finishing may use a backup file opened on the Restore tab instead.
      const finishing = board.otafixFinish === true;
      const fileOpened = finishing && s.bk?.parsed !== undefined && s.bk.bytes !== undefined;
      if (!s.blSave && !fileOpened) return false;
      return (
        (board.otafix !== "current" || finishing) &&
        (!s.blSave || !s.enc || passphraseOk(s.pw1, s.pw2))
      );
    }
  }
}
