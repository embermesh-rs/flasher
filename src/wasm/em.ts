// The em-web wasm module (vendor/em-web), loaded from the site's own origin.
// The wasm file is a Vite asset import, so the build emits it with a hashed name next to the
// scripts and the CSP (`connect-src 'self'`, `script-src 'wasm-unsafe-eval'`) needs nothing more.
// Call `initEm()` once before using any function below; every caller shares one promise.
import type * as Api from "./types";
import * as raw from "../../vendor/em-web/em_web.js";
import init from "../../vendor/em-web/em_web.js";
import wasmUrl from "../../vendor/em-web/em_web_bg.wasm?url";

export type * from "./types";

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
