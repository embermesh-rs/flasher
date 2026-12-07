// Load the vendored wasm synchronously in Node, so tests run the real em-web.
import { readFileSync } from "node:fs";
import { initSync } from "../vendor/em-web/em_web.js";

let done = false;

export function loadEm(): void {
  if (done) return;
  initSync({
    module: readFileSync(new URL("../vendor/em-web/em_web_bg.wasm", import.meta.url)),
  });
  done = true;
}
