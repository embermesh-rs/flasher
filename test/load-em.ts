// Load the vendored wasm (and its board data) synchronously in Node, so tests run the real em-web. EM_WEB_DIR names
// another build to test with (vitest.config.ts points the imports of vendor/em-web at it).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadBoardData } from "../src/wasm/em";
import { initSync } from "../vendor/em-web/em_web.js";

const other = process.env["EM_WEB_DIR"];
const dir =
  other === undefined || other === ""
    ? fileURLToPath(new URL("../vendor/em-web/", import.meta.url))
    : path.resolve(other);

let done = false;

export function loadEm(): void {
  if (done) return;
  initSync({ module: readFileSync(path.join(dir, "em_web_bg.wasm")) });
  loadBoardData();
  done = true;
}
