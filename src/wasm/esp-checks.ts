// The ESP32-S3 board checks of em-web (`espAppBoard`, `espBoardGate`, `espPsramCheck`), the ones
// `cargo xtask flash` makes. An em-web older than them exports none; then `espChecks` is null and
// policy.ts does not list a board that needs them. The results are checked here, at the wasm
// boundary: anything unexpected throws, so an answer this site does not know is never a pass.
import type { EmError, EspAppBoard, EspBoardGate, EspChecks, EspPsramCheck } from "./types";

function unexpected(what: string): EmError & Error {
  return Object.assign(new Error(`${what} gave an answer this site does not know`), {
    code: "E_ESP_CHECK",
  });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function nameOrNull(v: unknown): v is string | null {
  return v === null || typeof v === "string";
}

function appBoard(v: unknown): EspAppBoard {
  if (isRecord(v)) {
    const { kind, alias, board } = v;
    if (kind === "none" || kind === "unmarked") return { kind };
    if (kind === "marked" && typeof alias === "string" && typeof board === "string") {
      return { kind, alias, board };
    }
  }
  throw unexpected("espAppBoard");
}

function boardGate(v: unknown): EspBoardGate {
  if (v === "pass" || v === "needs-backup" || v === "E_ESP_OTHER_BOARD") return v;
  throw unexpected("espBoardGate");
}

function psramCheck(v: unknown): EspPsramCheck {
  if (isRecord(v)) {
    const { kind, expected, found, looksLike, alsoLooksLike } = v;
    if (kind === "notChecked") return { kind };
    if (kind === "match" && typeof found === "string") return { kind, found };
    if (kind === "unread" && typeof expected === "string") return { kind, expected };
    if (
      kind === "contradiction" &&
      typeof expected === "string" &&
      typeof found === "string" &&
      nameOrNull(looksLike) &&
      nameOrNull(alsoLooksLike)
    ) {
      return { kind, expected, found, looksLike, alsoLooksLike };
    }
  }
  throw unexpected("espPsramCheck");
}

/** The three checks of an em-web module, or null unless it exports all of them. */
export function readEspChecks(mod: object): EspChecks | null {
  const app: unknown = Reflect.get(mod, "espAppBoard");
  const gate: unknown = Reflect.get(mod, "espBoardGate");
  const psram: unknown = Reflect.get(mod, "espPsramCheck");
  if (typeof app !== "function" || typeof gate !== "function" || typeof psram !== "function") {
    return null;
  }
  return {
    espAppBoard: (head) => appBoard(Reflect.apply(app, mod, [head])),
    espBoardGate: (board, head) => boardGate(Reflect.apply(gate, mod, [board, head])),
    espPsramCheck: (board, word4, word5) =>
      psramCheck(Reflect.apply(psram, mod, [board, word4, word5])),
  };
}
