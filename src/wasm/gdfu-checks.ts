// em-web's GDFU bootloader rules (`gdfuCheck`, `gdfuAfterCheck`). An em-web older than GDFU
// exports neither; then `gdfu` is null and the site offers no GDFU. The plan is checked here, at
// the wasm boundary: an answer this site does not know is never a pass.
import type { EmError, GdfuChecks, GdfuPlan } from "./types";

function plan(v: unknown): GdfuPlan {
  if (typeof v === "object" && v !== null) {
    const o: Record<string, unknown> = Object.fromEntries(Object.entries(v));
    const { from, to, appBase, switching, reinstall } = o;
    if (
      typeof from === "string" &&
      typeof to === "string" &&
      typeof appBase === "number" &&
      typeof switching === "boolean" &&
      typeof reinstall === "boolean"
    ) {
      return { from, to, appBase, switching, reinstall };
    }
  }
  const unknown: EmError & Error = Object.assign(
    new Error("gdfuCheck gave an answer this site does not know"),
    { code: "E_GDFU_INPUT" },
  );
  throw unknown;
}

/** The two checks of an em-web module, or null unless it exports both. */
export function readGdfuChecks(mod: object): GdfuChecks | null {
  const check: unknown = Reflect.get(mod, "gdfuCheck");
  const after: unknown = Reflect.get(mod, "gdfuAfterCheck");
  if (typeof check !== "function" || typeof after !== "function") return null;
  return {
    gdfuCheck: (board, infoText, pinnedJson, reinstall) =>
      plan(Reflect.apply(check, mod, [board, infoText, pinnedJson, reinstall])),
    gdfuAfterCheck: (infoText, pinnedJson) => {
      Reflect.apply(after, mod, [infoText, pinnedJson]);
    },
  };
}
