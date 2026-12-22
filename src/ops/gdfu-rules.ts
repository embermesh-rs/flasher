// The GDFU bootloader update rules: em-web's `gdfuCheck` and `gdfuAfterCheck`, turned into what
// the operation and the Bootloader tab show. With an em-web that has no such rules nothing passes.
import type { GdfuBootloader } from "../catalog/types";
import { emCode, messageOf } from "../drivers/util";
import type { GdfuPlan } from "../wasm/types";
import { opsDeps } from "./deps";
import { pinnedJson, sentence } from "./otafix-rules";

const NO_RULES = "This version of the flasher cannot check a GDFU bootloader.";

export type GdfuVerdict = { ok: true; plan: GdfuPlan } | { ok: false; code: string; why: string };

/**
 * May `pinned` go on `board` over the bootloader whose INFO_UF2.TXT is `infoText`. `reinstall`:
 * also allow the version already installed (to change the radio band).
 */
export function gdfuVerdict(
  board: string,
  infoText: string,
  pinned: GdfuBootloader,
  reinstall: boolean,
): GdfuVerdict {
  const rules = opsDeps().em.gdfu;
  if (rules === null) return { ok: false, code: "E_UNSUPPORTED", why: NO_RULES };
  try {
    return { ok: true, plan: rules.gdfuCheck(board, infoText, pinnedJson(pinned), reinstall) };
  } catch (e) {
    return { ok: false, code: emCode(e) ?? "E_GDFU_INPUT", why: sentence(messageOf(e)) };
  }
}

/** After the update: null when INFO_UF2.TXT shows the pinned version and Board-ID, else why not. */
export function gdfuNotApplied(infoText: string, pinned: GdfuBootloader): string | null {
  const rules = opsDeps().em.gdfu;
  if (rules === null) return NO_RULES;
  try {
    rules.gdfuAfterCheck(infoText, pinnedJson(pinned));
    return null;
  } catch (e) {
    return sentence(messageOf(e));
  }
}
