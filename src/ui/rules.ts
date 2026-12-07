// Pure rules behind the panels: which regions an action lights, and when it may start.
import type { Chip } from "../wasm/types";
import type { Op, RestoreFile, RegionKind, TabId, UiBoard, UiState, WipeChoice } from "./state";

/** Key under which the external-flash bar is lit (it is one bar, not per region). */
export const EXT_KEY = "ext";

export interface LightingBoard {
  chip: Chip;
  regions: { name: string; kind: RegionKind }[];
  hasExt: boolean;
  otafix: boolean;
}

export interface LightingOptions {
  keep: boolean;
  wipe: WipeChoice;
  restore: Pick<RestoreFile, "full"> | null;
  blNone: boolean;
}

/**
 * What each action does to each region: read, write or erase. Keyed by region name, plus
 * `EXT_KEY` for the external flash. Regions not in the result are untouched.
 *
 * Region names below are the demo catalog's; the catalog task keys this by region role instead.
 */
export function regionOps(
  board: LightingBoard,
  tab: TabId,
  o: LightingOptions,
): Record<string, Op> {
  const ops: Record<string, Op> = {};
  const esp = board.chip === "ESP32-S3";
  const has = (n: string): boolean => board.regions.some((r) => r.name === n);

  if (tab === "install") {
    if (esp) {
      ops["Boot + table"] = "write";
      ops["otadata"] = "erase";
      ops["ota_0 (app)"] = "write";
    } else {
      ops["App"] = "write";
    }
    if (!o.keep) {
      ops["Bonds"] = "erase";
      ops["/lfs"] = "erase";
      if (!esp && board.hasExt) ops[EXT_KEY] = "erase";
    }
  }
  if (tab === "backup") {
    for (const r of board.regions) {
      if (esp || (r.kind !== "free" && r.kind !== "boot")) ops[r.name] = "read";
    }
    if (board.hasExt) ops[EXT_KEY] = "read";
  }
  if (tab === "restore" && o.restore !== null) {
    for (const r of board.regions) {
      if (r.kind === "data" || (o.restore.full && r.kind !== "free" && r.kind !== "boot")) {
        ops[r.name] = "write";
      }
    }
    if (board.hasExt) ops[EXT_KEY] = "write";
  }
  if (tab === "erase") {
    if (o.wipe.bonds && has("Bonds")) ops["Bonds"] = "erase";
    if (o.wipe.lfs) ops["/lfs"] = "erase";
    if (board.hasExt && o.wipe.ext) ops[EXT_KEY] = "erase";
  }
  if (tab === "bootloader" && !board.otafix) {
    ops["Bootloader"] = "write";
    ops["App"] = o.blNone ? "erase" : "write";
    ops["Bonds"] = "erase";
    ops["/lfs"] = "erase";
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

export const MIN_PASSPHRASE = 8;

export function passphraseOk(pw1: string, pw2: string): boolean {
  return pw1.length >= MIN_PASSPHRASE && pw1 === pw2;
}

/** Whether the action button of the current tab is enabled. */
export function canStart(board: UiBoard, s: UiState): boolean {
  if (s.running) return false;
  switch (s.tab) {
    case "install":
      return board.status !== "soon";
    case "backup":
      return !s.enc || passphraseOk(s.pw1, s.pw2);
    case "restore":
      return s.bk !== null && (s.bk.same || s.clone);
    case "erase": {
      const w = s.wipe;
      const any = w.bonds || w.lfs || (board.ext !== null && w.ext);
      return any && typedMatches(s.confirm, confirmCode(board.deviceId));
    }
    case "bootloader":
      return board.otafix !== "current" && (!s.blSave || !s.enc || passphraseOk(s.pw1, s.pw2));
  }
}
