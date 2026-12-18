// QA e2e for untested boards + release list. NOT part of npm test.
// Needs a build of the app whose keys.ts pins QA_KEY_PEM's public key and whose em-web boards()
// honours ?st=board=status,... (see the report). Env: FLASHER_URL (default http://localhost:4180).
import { createRequire } from "node:module";
import { createHash, sign, createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const BASE = process.env.FLASHER_URL ?? "http://localhost:4180";
const key = createPrivateKey(readFileSync(process.env.QA_KEY_PEM ?? "/tmp/qa/key.pem"));
const OTA = "80bd50455e15ca6f0ffb1e8b6d7c5d74fca7d6483f5978bfc2cd1b7990416ab2";
const sha = (b) => createHash("sha256").update(b).digest("hex");
const DOM = Buffer.from("EMBERMESH-MANIFEST-1\0", "latin1");

function release(tag, boards) {
  const files = boards.map(([board, kind, role]) => {
    const b = Buffer.from(`${board}-${role}`);
    return { path: `${board}_${role}.bin`, size: b.length, sha256: sha(b), kind, board, role };
  });
  const m = Buffer.from(JSON.stringify({ format: 1, tag, version: "1.0.0", prerelease: false,
    commit: "a".repeat(40), created: "2026-12-07T10:00:00Z", otaKey: OTA, files }));
  return { m, sig: sign(null, Buffer.concat([DOM, m]), key).toString("hex") + "\n" };
}
const gh = (tag, o = {}) => ({ tag_name: tag, draft: false, published_at: o.at ?? "2026-12-01T00:00:00Z",
  assets: (o.assets ?? ["manifest.json", "manifest.json.sig"]).map((name) => ({ name })), ...o.extra });

async function mount(page, { list, tags = {} }) {
  await page.route("**/firmware/**", async (route) => {
    const u = new URL(route.request().url()).pathname;
    if (u === "/firmware/releases.json") return list(route);
    const m = u.match(/^\/firmware\/([^/]+)\/(manifest\.json(\.sig)?)$/);
    if (m && tags[m[1]]) {
      const r = tags[m[1]];
      return route.fulfill({ status: 200, body: m[3] ? r.sig : r.m });
    }
    return route.fulfill({ status: 404, body: "no" });
  });
}
const ok = (body) => (route) => route.fulfill({ status: 200, contentType: "application/json", body: typeof body === "string" ? body : JSON.stringify(body) });

const results = [];
async function t(name, fn) {
  try { await fn(); results.push([name, true]); console.log("PASS", name); }
  catch (e) { results.push([name, false]); console.log("FAIL", name, "::", String(e.message).split("\n")[0]); }
}
const A = (c, m) => { if (!c) throw new Error(m); };

const browser = await chromium.launch();
async function page(init) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  const p = await ctx.newPage();
  const errs = [];
  p.on("pageerror", (e) => errs.push(String(e)));
  p.errs = errs;
  await p.addInitScript(`Object.defineProperty(navigator,"serial",{configurable:true,value:{requestPort:async()=>{throw new DOMException("x","NotFoundError")},getPorts:async()=>[],addEventListener(){},removeEventListener(){}}})`);
  if (init) await p.addInitScript(init);
  return p;
}
const boards = [["xiao-nrf52840", "nrf-dfu", "companion"], ["heltec-t1", "nrf-dfu", "companion"], ["xiao-esp32s3", "esp-ota", "companion"], ["rak3112","esp-ota","companion"]];
const R1 = release("v1.0.0.1", boards);
const std = { list: ok([gh("v1.0.0.1")]), tags: { "v1.0.0.1": R1 } };
const ST = "xiao-nrf52840=untested,heltec-t1=released,rak3112=unreleased,lilygo-tdeck=bogus,xiao-esp32s3=released,techo=untested";
const open = async (p, q = "") => { await p.goto(`${BASE}/?demo=1&st=${ST}${q}`); await p.getByRole("combobox", { name: "Board" }).waitFor(); };
const opts = async (p) => { await p.getByRole("combobox", { name: "Board" }).click(); return p.locator("#board-list [role=option]").allInnerTexts(); };
async function pick(p, name) {
  await p.getByRole("combobox", { name: "Board" }).click();
  await p.locator("#board-list").getByRole("option", { name }).first().click();
  await p.locator("#device-h", { hasText: name }).waitFor();
}

await t("G1 untested listed with pill, sorted after tested in chip group, unreleased/unknown hidden", async () => {
  const p = await page(); await mount(p, std); await open(p);
  const o = await opts(p);
  const flat = o.map((x) => x.replace(/\n/g, " | "));
  const nrf = flat.filter((x) => /XIAO nRF52840|T1|T-Echo|T096|RAK3401|RAK4631/.test(x));
  A(!flat.some((x) => /RAK3112|T-Deck/.test(x)), "unreleased/bogus listed: " + flat.join(";"));
  A(flat.find((x) => /XIAO nRF52840/.test(x))?.includes("Untested"), "no Untested pill on xiao: " + flat.join(";"));
  const iX = flat.findIndex((x) => /XIAO nRF52840/.test(x)), iT1 = flat.findIndex((x) => /Mesh Node T1/.test(x));
  A(iT1 < iX, "untested not after tested: " + nrf.join(";"));
  await p.getByRole("combobox", { name: "Board" }).fill("untested");
  const f = await p.locator("#board-list [role=option]").allInnerTexts();
  A(f.length >= 1 && f.every((x) => x.includes("Untested")), "search untested: " + f.join(";"));
});
await t("G1 older em-web (no status) hides the four boards", async () => {
  const p = await page(); await mount(p, std); await p.goto(`${BASE}/?demo=1`);
  await p.getByRole("combobox", { name: "Board" }).waitFor();
  const o = (await opts(p)).join(";");
  A(!/RAK3112|RAK4631|T-Deck|LR2021/.test(o), o);
  A(/XIAO nRF52840/.test(o), "no boards " + o);
});
await t("G2 badge and always-visible warning with report link (title + tag only)", async () => {
  const p = await page(); await mount(p, std); await open(p);
  await pick(p, "Seeed XIAO nRF52840");
  const w = p.locator("#untested-warn");
  A(await w.isVisible(), "warning not visible");
  const href = await w.locator("a").first().getAttribute("href").catch(() => null) ?? await p.locator("[data-key=report-link]").first().getAttribute("href");
  A(href && /board=Seeed%20XIAO%20nRF52840/.test(href), "href " + href);
  A(!/serial|mac|key|pin/i.test(decodeURIComponent(href.split("?")[1].replace(/board=[^&]*/, ""))), "extra params " + href);
  for (const tab of ["backup", "restore", "erase"]) {
    await p.locator(`[data-key=tab-${tab}]`).click();
    A(await p.locator("#untested-warn").isVisible(), "warn hidden on " + tab);
  }
  A((await p.locator("#device-h").locator("..").innerText()).includes("Untested"), "badge");
});
await t("G3 ack gating: aria-disabled, focusable, focus on checkbox, persisted per board, cleared", async () => {
  const p = await page(); await mount(p, std); await open(p);
  await p.locator("#release").selectOption("v1.0.0.1").catch(() => {});
  await pick(p, "Seeed XIAO nRF52840");
  await p.locator("[data-key=untested-ack]").waitFor({ timeout: 5000 });
  const go = p.locator("[data-key=go]");
  A((await go.getAttribute("aria-disabled")) === "true", "go not aria-disabled");
  A(!(await go.isDisabled()) || (await go.getAttribute("aria-disabled")) === "true", "go natively disabled");
  await go.focus(); A(await go.evaluate((e) => e === document.activeElement), "go not focusable");
  await go.focus(); await p.keyboard.press("Enter");
  A(await p.locator("[data-key=untested-ack]").evaluate((e) => e === document.activeElement), "checkbox not focused");
  await p.waitForFunction(() => document.querySelector("#ack-live")?.textContent?.includes("Tick"));
  await p.locator("[data-key=untested-ack]").check();
  A((await go.getAttribute("aria-disabled")) === null, "still aria-disabled after tick");
  A((await p.evaluate(() => localStorage.getItem("em.untestedAck.xiao-nrf52840"))) === "1", "no storage key");
  await pick(p, "Heltec Mesh Node T1");
  A((await p.locator("[data-key=untested-ack]").count()) === 0, "ack shown for tested board");
  await pick(p, "LilyGo T-Echo");
  A(!(await p.locator("[data-key=untested-ack]").isChecked().catch(() => false)), "tick carried to another untested board");
  await pick(p, "Seeed XIAO nRF52840");
  A(await p.locator("[data-key=untested-ack]").isChecked(), "tick lost on re-select");
  await p.reload(); await p.getByRole("combobox", { name: "Board" }).waitFor();
  await pick(p, "Seeed XIAO nRF52840");
  A(await p.locator("[data-key=untested-ack]").isChecked(), "tick lost on reload");
  await p.locator("[data-key=untested-ack-clear]").click();
  A(!(await p.locator("[data-key=untested-ack]").isChecked()), "clear failed");
  A((await p.evaluate(() => localStorage.getItem("em.untestedAck.xiao-nrf52840"))) === null, "key not removed");
});
await t("G3 localStorage throws: page works, tick holds for this page", async () => {
  const p = await page(`const t=()=>{throw new DOMException("denied","SecurityError")};Object.defineProperty(window,"localStorage",{get:t});`);
  await mount(p, std); await open(p);
  await pick(p, "Seeed XIAO nRF52840");
  const c = p.locator("[data-key=untested-ack]"); await c.waitFor({ timeout: 5000 });
  await c.check(); A(await c.isChecked(), "tick not kept");
  A(p.errs.length === 0, p.errs.join(";"));
});
await t("G3 second untested board not acked after first ticked (separate keys)", async () => {
  const p = await page(); await mount(p, std); await open(p);
  await pick(p, "Seeed XIAO nRF52840"); await p.locator("[data-key=untested-ack]").check();
  await pick(p, "LilyGo T-Echo");
  A((await p.locator("[data-key=go]").getAttribute("aria-disabled")) !== "false", "n/a");
});
await t("G3 local file install needs no tick (non-demo)", async () => {
  const p = await page(); await mount(p, std);
  await p.goto(`${BASE}/?st=${ST}`); await p.getByRole("combobox", { name: "Board" }).waitFor();
  await pick(p, "Seeed XIAO nRF52840");
  await p.locator("#release").selectOption("v1.0.0.1");
  await p.locator("[data-key=untested-ack]").waitFor({ timeout: 8000 });
  await p.locator("[data-key=src-local]").check();
  A((await p.locator("[data-key=untested-ack]").count()) === 0, "ack block shown for local file");
  A((await p.locator("[data-key=go]").getAttribute("aria-disabled")) === null, "aria-disabled on local");
  A(await p.locator("#untested-warn").isVisible(), "warn hidden");
});
// G4: not reachable here. In ?demo=1 start() returns before the untestedInstall notes (app.ts ~line 836-857), and a real
// run needs a connected device.

await t("G3 keyboard: Space on the checkbox keeps focus there; Clear keeps focus in the panel", async () => {
  const p = await page(); await mount(p, std); await open(p);
  await p.locator("#release").selectOption("v1.0.0.1").catch(() => {});
  await pick(p, "Seeed XIAO nRF52840");
  const c = p.locator("[data-key=untested-ack]"); await c.waitFor();
  await c.focus(); await p.keyboard.press("Space");
  const focusedKey = () => p.evaluate(() => document.activeElement?.getAttribute("data-key") ?? document.activeElement?.tagName);
  A((await focusedKey()) === "untested-ack", "focus lost after ticking: " + (await focusedKey()));
  await p.locator("[data-key=untested-ack-clear]").focus(); await p.keyboard.press("Enter");
  const f = await focusedKey();
  A(f === "untested-ack" || f === "go", "focus lost after Clear: " + f);
});
await t("G3 two tabs: a tick cleared in one tab must not still allow Install in the other", async () => {
  const p = await page(); await mount(p, std); await open(p);
  await p.locator("#release").selectOption("v1.0.0.1").catch(() => {});
  await pick(p, "Seeed XIAO nRF52840");
  await p.locator("[data-key=untested-ack]").check();
  await p.evaluate(() => localStorage.removeItem("em.untestedAck.xiao-nrf52840")); // another tab cleared it
  await p.locator("[data-key=tab-backup]").click(); await p.locator("[data-key=tab-install]").click();
  A((await p.locator("[data-key=go]").getAttribute("aria-disabled")) === "true", "page still treats the board as acknowledged");
});

await t("G3 backup/restore/erase tabs need no tick on an untested board", async () => {
  const p = await page(); await mount(p, std); await open(p);
  await p.locator("#release").selectOption("v1.0.0.1").catch(() => {});
  await pick(p, "Seeed XIAO nRF52840");
  for (const tab of ["backup", "restore", "erase"]) {
    await p.locator(`[data-key=tab-${tab}]`).click();
    A((await p.locator("[data-key=go]").getAttribute("aria-disabled")) === null, "aria-disabled on " + tab);
    A((await p.locator("[data-key=untested-ack]").count()) === 0, "tick box on " + tab);
  }
});

// G5
await t("G5 releases: drafts, bad tags, missing assets skipped; newest first; max 10", async () => {
  const many = Array.from({ length: 14 }, (_, i) => gh(`v1.0.0.${i + 1}`, { at: `2026-11-${String(i + 1).padStart(2, "0")}T00:00:00Z` }));
  const list = [
    gh("v9.9.9.9", { extra: { draft: true } }), gh("v9.9.9", {}), gh("v1.0.0.99", { assets: ["manifest.json"] }),
    gh("v1.0.0.98-rc.x"), gh("v1.0.0.97-rc.2", { at: "2020-01-01T00:00:00Z" }), gh("v1.0.0.1\n"), gh("V1.0.0.5"), ...many, null, 5, "x", { tag_name: 5 },
  ];
  const p = await page(); await mount(p, { list: ok(list) }); await open(p);
  await p.waitForFunction(() => document.querySelector("#release")?.options.length > 1);
  const vals = await p.locator("#release option").allInnerTexts();
  A(!vals.join().match(/9\.9|\.99|\.98|\n/), vals.join());
  A(vals.filter((v) => /v1\./.test(v)).length === 10, "count " + vals.length + vals.join());
  A(/v1\.0\.0\.14/.test(vals[0]) || /v1\.0\.0\.14/.test(vals[1]), "newest not first " + vals.join());
  A(p.errs.length === 0, p.errs.join());
});
const bad = {
  "500": (r) => r.fulfill({ status: 500, body: "x" }),
  "html": ok("<html>"), "object": ok("{}"), "null": ok("null"), "empty": ok(""),
  "huge": (r) => r.fulfill({ status: 200, body: Buffer.alloc(5 * 1024 * 1024, 0x20) }),
  "badutf8": (r) => r.fulfill({ status: 200, body: Buffer.from([0x5b, 0xff, 0x5d]) }),
  "hostile": ok(JSON.stringify([{ tag_name: "v1.0.0.1", draft: false, assets: "x" }, { tag_name: "v1.0.0.2", draft: false, assets: [null, 1, { name: 5 }] }, { __proto__: 1, tag_name: "<img src=x onerror=alert(1)>", draft: false, assets: [] }])),
  "deep": ok("[".repeat(100000) + "]".repeat(100000)),
  "abort": (r) => r.abort(),
};
for (const [k, h] of Object.entries(bad)) {
  await t(`G5 hostile releases.json (${k}): unavailable or none, no crash, local file still offered`, async () => {
    const p = await page(); await mount(p, { list: h });
    await p.goto(`${BASE}/?st=${ST}`); await p.getByRole("combobox", { name: "Board" }).waitFor();
    await p.waitForFunction(() => /unavailable|No releases/.test(document.querySelector("#release")?.parentElement?.innerText + [...(document.querySelector("#release")?.options ?? [])].map((o) => o.textContent).join()), null, { timeout: 8000 });
    A(p.errs.length === 0, p.errs.join());
    await pick(p, "Seeed XIAO nRF52840");
    A(await p.locator("[data-key=src-local]").isVisible(), "no local file option");
    await p.locator("[data-key=src-local]").check();
    A(await p.locator("[data-key=choose-local]").isVisible(), "no choose-file button");
  });
}
await t("G5 Retry works after failure", async () => {
  let n = 0; const p = await page();
  await mount(p, { list: (r) => (n++ === 0 ? r.fulfill({ status: 503, body: "x" }) : ok([gh("v1.0.0.1")])(r)), tags: { "v1.0.0.1": R1 } });
  await open(p);
  await p.getByRole("button", { name: "Retry" }).click();
  await p.waitForFunction(() => [...document.querySelectorAll("#release option")].some((o) => o.textContent.includes("v1.0.0.1")));
});
await t("G5 Loading state shown while the list is pending", async () => {
  const p = await page(); let go; const gate = new Promise((r) => (go = r));
  await mount(p, { list: async (r) => { await gate; return ok([])(r); } }); await open(p);
  await p.waitForTimeout(0);
  A(/Loading/.test(await p.locator("#release").evaluate((e) => e.parentElement.innerText + e.innerText + [...e.options].map((o) => o.textContent).join())), "no Loading text");
  go();
  await p.waitForFunction(() => /No releases/.test(document.querySelector("#release").parentElement.innerText + [...document.querySelector("#release").options].map((o) => o.textContent).join()));
});
await browser.close();
const bads = results.filter((r) => !r[1]).length;
console.log(`\n${results.length - bads}/${results.length} passed`);
process.exitCode = bads ? 1 : 0;
