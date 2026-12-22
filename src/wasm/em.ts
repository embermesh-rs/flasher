// The em-web wasm module (vendor/em-web), loaded from the site's own origin.
// The wasm file is a Vite asset import, so the build emits it with a hashed name next to the
// scripts and the CSP (`connect-src 'self'`, `script-src 'wasm-unsafe-eval'`) needs nothing more.
// Call `initEm()` once before using any function below; every caller shares one promise.
import { setBoardData } from "../catalog/board-data";
import type * as Api from "./types";
import * as raw from "../../vendor/em-web/em_web.js";
import init from "../../vendor/em-web/em_web.js";
import wasmUrl from "../../vendor/em-web/em_web_bg.wasm?url";
import { readEspChecks } from "./esp-checks";
import { readGdfuChecks } from "./gdfu-checks";
import { makeInspectOta } from "./ota-inspect";

export type * from "./types";
export type { InspectOta, OtaInspected } from "./ota-inspect";

// Compile-time check that the vendored build still has the API this site declares.
const api: typeof Api = raw;

export const {
  boards,
  checkForeign,
  espTableKind,
  espReleaseLayout,
  verifyOta,
  verifyManifest,
  parseManifestSig,
  parseBootInfo,
  checkBootInfo,
  appFromCurrentUf2,
  bondFromCurrentUf2,
  classifyApp,
  otafixCheck,
  otafixAfterCheck,
  maintEncode,
  maintReadArgs,
  maintWriteArgs,
  maintShaArgs,
  maintCheckInfo,
  boardText,
  packArchive,
  unpackArchive,
  envelopeHeader,
  envelopeParse,
  decryptBackup,
  MaintReceiver,
} = api;

/**
 * `inspectOta` (design I6): the vendored em-web's, with its result checked by ./ota-inspect.ts.
 */
export const inspectOta = makeInspectOta(raw);

/** The ESP32-S3 board checks, or null with an em-web that does not have all of them. */
export const espChecks = readEspChecks(raw);

/** The GDFU bootloader rules, or null with an em-web that does not have them. */
export const gdfu = readGdfuChecks(raw);

/**
 * Hand what em-web says of each board to the lookups (src/catalog/board-data.ts). `initEm` does
 * it; only code that starts the wasm another way (tests, tools/hil) calls it.
 */
export function loadBoardData(): void {
  setBoardData(boards(), raw);
}

let ready: Promise<void> | null = null;

/** Fetch and compile the wasm once, and load the board data. A failure is not cached, so a later call retries. */
export function initEm(): Promise<void> {
  ready ??= init({ module_or_path: wasmUrl })
    .then(loadBoardData)
    .catch((e: unknown) => {
      ready = null;
      throw e instanceof Error ? e : new Error("the em-web wasm failed to load", { cause: e });
    });
  return ready;
}
