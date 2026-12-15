// The em-web wasm module (vendor/em-web), loaded from the site's own origin.
// The wasm file is a Vite asset import, so the build emits it with a hashed name next to the
// scripts and the CSP (`connect-src 'self'`, `script-src 'wasm-unsafe-eval'`) needs nothing more.
// Call `initEm()` once before using any function below; every caller shares one promise.
import type * as Api from "./types";
import * as raw from "../../vendor/em-web/em_web.js";
import init from "../../vendor/em-web/em_web.js";
import wasmUrl from "../../vendor/em-web/em_web_bg.wasm?url";
import { makeInspectOta } from "./ota-inspect";

export type * from "./types";
export type { InspectOta, OtaInspected } from "./ota-inspect";

// Compile-time check that the vendored build still has the API this site declares.
// `inspectOta` is declared in types.ts but the vendored build does not export it yet (see
// ./ota-inspect.ts), so it is left out of this check until em-web is re-vendored.
const api: Omit<typeof Api, "inspectOta"> = raw;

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
  MaintReceiver,
} = api;

/**
 * `inspectOta` (design I6). The vendored em-web does not export it yet; see ./ota-inspect.ts for
 * how this is swapped for the real one.
 */
export const inspectOta = makeInspectOta(raw);

let ready: Promise<void> | null = null;

/** Fetch and compile the wasm once. A failure is not cached, so a later call retries. */
export function initEm(): Promise<void> {
  ready ??= init({ module_or_path: wasmUrl })
    .then(() => undefined)
    .catch((e: unknown) => {
      ready = null;
      throw e instanceof Error ? e : new Error("the em-web wasm failed to load", { cause: e });
    });
  return ready;
}
