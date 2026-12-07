// Runs axe-core (resolved offline from node_modules / NODE_PATH) over the main screens, in both
// colour schemes and both viewports. Prints violations; exits 1 if any. Usage: node test/e2e/axe.mjs
import { createRequire } from "node:module";
import {
  BOARD, THEMES, VIEWPORTS, gotoDefault, gotoDemo, launch, newPage, openTab, pickBoard, picker,
  removeSerial, seedJournal, stubSerial,
} from "./lib.mjs";

const require = createRequire(import.meta.url);
const axePath = require.resolve("axe-core/axe.min.js");
const HARNESS = process.env.HARNESS_URL ?? "http://localhost:5174";

const SCREENS = {
  landing: [[stubSerial()], gotoDefault],
  "picker-open": [[stubSerial()], async (p) => { await gotoDefault(p); await picker(p).click(); }],
  unsupported: [[removeSerial], async (p) => { await p.goto(`${process.env.FLASHER_URL ?? "http://localhost:4173"}/`); await p.getByRole("heading", { level: 1 }).waitFor(); }],
  resume: [[stubSerial(), seedJournal({ op: "otafix", board: "LilyGo T-Echo", step: "updater" })], gotoDefault],
  ...Object.fromEntries(
    [["esp32s3", BOARD.esp32s3, ["install", "backup", "restore", "erase", "recover"]],
     ["nrf52840", BOARD.techo, ["install", "backup", "restore", "erase", "bootloader"]],
     ["nrf54l15", BOARD.nrf54l15, ["install", "backup", "erase"]]].flatMap(([k, board, tabs]) =>
      tabs.map((t) => [`${k}-${t}`, [[], async (p) => { await gotoDemo(p); await pickBoard(p, board); await openTab(p, t); }]]))),
  "dialog-typed": [[], async (p) => {
    await p.goto(`${HARNESS}/test/e2e/harness/dialogs.html`);
    await p.waitForFunction(() => window.dlg !== undefined);
    await p.evaluate(() => { void window.dlg.recover(); }); await p.getByRole("dialog").waitFor();
  }],
};

const browser = await launch();
const seen = new Map(); // rule id -> { impact, help, nodes:Set, screens:Set }
let total = 0;
for (const theme of THEMES) for (const vp of Object.keys(VIEWPORTS)) for (const [name, [init, go]] of Object.entries(SCREENS)) {
  const page = await newPage(browser, { vp, theme, init });
  try {
    await go(page);
    await page.addScriptTag({ path: axePath });
    const res = await page.evaluate(async () => await window.axe.run(document, { resultTypes: ["violations"] }));
    for (const v of res.violations) {
      total += v.nodes.length;
      const e = seen.get(v.id) ?? { impact: v.impact, help: v.help, nodes: new Set(), screens: new Set() };
      for (const n of v.nodes) e.nodes.add(n.target.join(" "));
      e.screens.add(`${theme}/${vp}/${name}`);
      seen.set(v.id, e);
    }
  } catch (err) {
    console.log(`SCREEN FAILED ${theme}/${vp}/${name}: ${String(err.message).split("\n")[0]}`);
  } finally { await page.context().close(); }
}
await browser.close();
for (const [id, e] of seen) {
  console.log(`${e.impact} ${id}: ${e.help}\n  nodes: ${[...e.nodes].slice(0, 6).join(" ; ")}\n  screens (${e.screens.size}): ${[...e.screens].slice(0, 4).join(", ")}`);
}
console.log(seen.size === 0 ? "axe: no violations" : `axe: ${seen.size} rules violated, ${total} node hits`);
process.exitCode = seen.size === 0 ? 0 : 1;
