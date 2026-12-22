// The OTAFIX bootloader update rules: whether the pinned bootloader may go on over the installed
// one (Board-ID, version order, SoftDevice against the board's app base), and whether the update
// took. They are em-web's (`otafixCheck`, `otafixAfterCheck`, shared with the CLI); this module
// only turns their verdicts into what the operation and the Bootloader tab show.
import type { OtafixBootloader } from "../catalog/types";
import { emCode, messageOf } from "../drivers/util";
import type { OtafixPinned, OtafixPlan } from "../wasm/types";
import { opsDeps } from "./deps";

/** The em-web view of a manifest's `bootloader` object (only the fields the rules read). */
export function pinnedJson(p: OtafixBootloader): string {
  const out: OtafixPinned = {
    name: p.name,
    version: p.version,
    boardId: p.boardId,
    softdevice: p.softdevice,
  };
  if (p.replacesBoardIds !== undefined) out.replacesBoardIds = [...p.replacesBoardIds];
  return JSON.stringify(out);
}

export function sentence(text: string): string {
  const t = text.trim();
  const s = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?]$/.test(s) ? s : `${s}.`;
}

export type OtafixVerdict =
  | { ok: true; plan: OtafixPlan }
  /** `current`: the installed bootloader is already the pinned one or newer (nothing to do). */
  | { ok: false; current: boolean; code: string; why: string };

/** May `pinned` go on `board` over the bootloader whose INFO_UF2.TXT is `infoText`. */
export function otafixVerdict(
  board: string,
  infoText: string,
  pinned: OtafixBootloader,
): OtafixVerdict {
  try {
    return { ok: true, plan: opsDeps().em.otafixCheck(board, infoText, pinnedJson(pinned)) };
  } catch (e) {
    const code = emCode(e) ?? "E_OTAFIX_INPUT";
    return { ok: false, current: code === "E_OTAFIX_NOT_NEWER", code, why: sentence(messageOf(e)) };
  }
}

/** After the update: null when INFO_UF2.TXT shows the pinned version and Board-ID, else why not. */
export function otafixNotApplied(infoText: string, pinned: OtafixBootloader): string | null {
  try {
    opsDeps().em.otafixAfterCheck(infoText, pinnedJson(pinned));
    return null;
  } catch (e) {
    return sentence(messageOf(e));
  }
}
