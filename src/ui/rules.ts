// Pure rules behind the panels: which regions an action lights, and when it may start.
import {
  BackupError,
  checkNewPassphrase,
  MIN_PASSPHRASE_CODE_POINTS,
  passphraseLength,
} from "../backup/envelope";
import type { BootKind } from "../catalog/types";
import type { Chip } from "../wasm/types";
import type {
  Op,
  RegionId,
  RestoreFile,
  RegionKind,
  TabId,
  UiBoard,
  UiGdfu,
  UiGdfuPackage,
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

/**
 * The bootloader the tab is about: the one a stopped run was installing, else the one chosen,
 * else OTAFIX, or GDFU when the node runs it (or it is all there is).
 */
export function bootChoice(board: UiBoard, s: UiState): BootKind {
  const g = board.gdfu;
  if (!g) return "otafix";
  return (
    board.lockedBoot ??
    s.bootChoice ??
    (g.installed || (board.otafixPin ?? null) === null ? "gdfu" : "otafix")
  );
}

/**
 * The node runs GDFU and the person has not chosen OTAFIX: the preselection alone must not
 * replace GDFU (ops/otafix.ts enforces it).
 */
export function otafixUnchosen(board: UiBoard, s: UiState): boolean {
  return board.runsGdfu === true && s.bootChoice !== "otafix";
}

/**
 * The bootloader choices that do not outlive a run: the band, the acknowledgement, the reinstall
 * and the consent to replace GDFU with OTAFIX.
 */
export function bootAsksAfterRun(s: UiState): Partial<UiState> {
  return {
    bootChoice: s.bootChoice === "otafix" ? null : s.bootChoice,
    blBand: null,
    blAck: false,
    blReinstall: false,
  };
}

/** The GDFU package of the chosen band, and one to describe before a band is chosen. */
export function gdfuSelected(
  g: UiGdfu,
  s: UiState,
): { chosen: UiGdfuPackage | null; shown: UiGdfuPackage | null } {
  const chosen = s.blBand === null ? null : (g.packages[s.blBand] ?? null);
  return { chosen, shown: chosen ?? Object.values(g.packages)[0] ?? null };
}

/** Whether GDFU's check leaves nothing to install with this package. */
function gdfuIdle(p: UiGdfuPackage | null, s: UiState): boolean {
  const state = p?.offer?.state;
  return state === "newer" || state === "refused" || (state === "same" && !s.blReinstall);
}

export function lightingFor(board: UiBoard, tab: TabId, s: UiState): Record<string, Op> {
  const g = bootChoice(board, s) === "gdfu" ? board.gdfu : null;
  const otafix = g
    ? { done: !g.finish && gdfuIdle(gdfuSelected(g, s).shown, s), finish: g.finish }
    : { done: board.otafix === "current", finish: board.otafixFinish === true };
  return regionOps(
    {
      chip: board.chip,
      regions: board.regions,
      hasExt: board.ext !== null,
      otafix: otafix.done,
      otafixFinish: otafix.finish,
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
  if (board.mustBackUp != null) return false;
  if (s.src === "local" || !s.keep) return true;
  return board.firmware !== "EmberMesh";
}

/** Whether the install skips the backup: offered, and ticked by the user. */
export function skipBackupChosen(board: UiBoard, s: UiState, hasBackup: boolean): boolean {
  return newNodeOffered(board, s, hasBackup) && s.newNode === true;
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
      // The update can stop part way (before the drive is back, or after the wipe), so the backup is
      // always saved as a file; finishing may use a backup file opened on the Restore tab instead.
      const g = bootChoice(board, s) === "gdfu" ? board.gdfu : null;
      const finishing = g ? g.finish : board.otafixFinish === true;
      const fileOpened = finishing && s.bk?.parsed !== undefined && s.bk.bytes !== undefined;
      if (!s.blSave && !fileOpened) return false;
      if (s.blSave && s.enc && !passphraseOk(s.pw1, s.pw2)) return false;
      if (finishing) return true;
      if (!g) return board.otafix !== "current" && !otafixUnchosen(board, s);
      const { chosen } = gdfuSelected(g, s);
      return chosen !== null && (g.tested || s.blAck) && !gdfuIdle(chosen, s);
    }
  }
}
