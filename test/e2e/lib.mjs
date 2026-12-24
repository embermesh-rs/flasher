// Shared helpers for the Playwright scripts in this directory. Device-free: the default page is
// given a stub navigator.serial (never a real port) and the simulated node is `?demo=1`.
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";

const require = createRequire(import.meta.url);
export const { chromium } = require("playwright");

export const BASE = process.env.FLASHER_URL ?? "http://localhost:4173";
export const OUT =
  process.env.SHOT_DIR ??
  "/tmp/claude-1000/-home-zevaryx-projects-embermesh-rs/4f81d2f8-e2d7-4874-be3a-163f3c363d36/scratchpad/ux";
export const VIEWPORTS = {
  desktop: { width: 1280, height: 800 },
  mobile: { width: 390, height: 844 },
};
export const THEMES = ["light", "dark"];

/** Boards the scripts use, looked up by name. */
export const BOARD = {
  esp32s3: "Seeed XIAO ESP32-S3",
  nrf52840: "Seeed XIAO nRF52840",
  nrf54l15: "Seeed XIAO nRF54L15",
  techo: "LilyGo T-Echo",
};

export async function launch() {
  return chromium.launch();
}

/** A fresh context: viewport, colour scheme, DPR 1 (or SHOT_DPR); optional init scripts. */
export async function newPage(browser, { vp = "desktop", theme = "light", init = [] } = {}) {
  const ctx = await browser.newContext({
    viewport: VIEWPORTS[vp],
    colorScheme: theme,
    deviceScaleFactor: Number(process.env.SHOT_DPR ?? 1),
  });
  const page = await ctx.newPage();
  for (const s of init) await page.addInitScript(s);
  return page;
}

/** Stub Web Serial so the default (non-demo) page mounts. It never lists or opens a device. */
export const stubSerial = (mode = "cancel") => `
  Object.defineProperty(navigator, "serial", { configurable: true, value: {
    requestPort: async () => { throw new DOMException("No port selected by the user.", ${JSON.stringify(
      mode === "cancel" ? "NotFoundError" : "SecurityError",
    )}); },
    getPorts: async () => [], addEventListener() {}, removeEventListener() {} } });`;

export const removeSerial = `delete Navigator.prototype.serial; try { delete navigator.serial; } catch {}`;

export const seedJournal = (entry) =>
  `sessionStorage.setItem("embermesh.journal", ${JSON.stringify(JSON.stringify(entry))});`;

export async function gotoDemo(page) {
  await page.goto(`${BASE}/?demo=1`);
  await picker(page).waitFor();
}
export async function gotoDefault(page) {
  await page.goto(`${BASE}/`);
  await picker(page).waitFor();
}

/** The search box of the board list. */
export const picker = (page) => page.getByRole("searchbox", { name: "Search" });
/** The rows of the board list. */
export const boardRows = (page) => page.locator(".boards [data-board]");

export async function pickBoard(page, name) {
  const change = page.locator("[data-key=change-board]");
  if (await change.isVisible()) await change.click();
  await boardRows(page).filter({ hasText: name.replace(/^\S+ /, "") }).first().click();
  await page.locator("#device-h", { hasText: name }).waitFor();
}

export const tab = (page, name) => page.getByRole("tab", { name }).or(page.locator(`[data-key=tab-${name}]`));
export async function openTab(page, id) {
  await page.locator(`[data-key=tab-${id}]`).click();
}

export async function shot(page, name) {
  mkdirSync(OUT, { recursive: true });
  const path = `${OUT}/${name}.png`;
  // A modal dialog is positioned in the viewport: capture the viewport, not the full page.
  const modal = (await page.locator("dialog[open]").count()) > 0;
  await page.screenshot({ path, fullPage: !modal });
  return path;
}

/** Tiny assertion recorder so scripts print PASS/FAIL lines and exit non-zero on failure. */
export function checker() {
  const results = [];
  return {
    results,
    async check(name, fn) {
      try {
        await fn();
        results.push({ name, ok: true });
        console.log(`PASS ${name}`);
      } catch (e) {
        results.push({ name, ok: false, why: String(e.message ?? e).split("\n")[0] });
        console.log(`FAIL ${name}: ${String(e.message ?? e).split("\n")[0]}`);
      }
    },
    done() {
      const bad = results.filter((r) => !r.ok).length;
      console.log(`\n${results.length - bad}/${results.length} passed`);
      process.exitCode = bad === 0 ? 0 : 1;
    },
  };
}
export function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
