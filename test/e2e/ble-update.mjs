// Browser checks for update.html ("Update a T-Deck over Bluetooth"), device-free: the simulated
// T-Deck of `?demo=1` (src/bleupdate/sim.ts), plus a JS stub of Web Bluetooth for the real
// transport code. Needs `vite preview` on FLASHER_URL (default :4173). Screenshots go to SHOT_DIR.
// Usage: NODE_PATH=<node_modules with playwright and axe-core> node test/e2e/ble-update.mjs
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { BASE, assert, checker, launch } from "./lib.mjs";

const require = createRequire(import.meta.url);
const axeSource = require.resolve("axe-core/axe.min.js");
const OUT = process.env.SHOT_DIR ?? join(tmpdir(), "flasher-ble");
mkdirSync(OUT, { recursive: true });
const { check, done } = checker();
const browser = await launch();
const URL_ = `${BASE}/update.html`;

async function page(vp = { width: 1280, height: 800 }, { init = [], theme = "light" } = {}) {
  const ctx = await browser.newContext({ viewport: vp, colorScheme: theme, deviceScaleFactor: 1 });
  const p = await ctx.newPage();
  const errors = [];
  p.on("pageerror", (e) => errors.push(String(e)));
  p.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  p.errors = errors;
  for (const s of init) await p.addInitScript(s);
  return p;
}
const shot = (p, name) => p.screenshot({ path: `${OUT}/${name}.png`, fullPage: true });
const demo = (q = "") => `${URL_}?demo=1&step=60${q}`;

/** An .ota file: 160-byte header (layout of em-app ota_image.rs) and a body. */
function ota({ version = "1.20.0.0", unsigned = false, body = 40000, board = "lilygo-tdeck", role = "companion" } = {}) {
  // The image: an ESP32-S3 app's first bytes (magic 0xE9, chip id 9), then filler; its SHA-256 is in the header.
  const img = Buffer.alloc(body);
  for (let i = 16; i < body; i++) img[i] = (i * 31 + 7) & 0xff;
  img[0] = 0xe9;
  img.writeUInt16LE(9, 12);
  const b = Buffer.alloc(160);
  b.write("EMBEROTA", 0);
  b.writeUInt16LE(1, 8);
  b.writeUInt16LE(unsigned ? 1 : 0, 10);
  b.write(board, 12);
  b.write(role, 28);
  b.write(version, 44);
  b.writeUInt32LE(body, 60);
  const sha = createHash("sha256").update(img).digest();
  sha.copy(b, 64);
  return { name: "update.ota", mimeType: "application/octet-stream", buffer: Buffer.concat([b, img]), sha: sha.toString("hex") };
}

const btn = (p, name) => p.getByRole("button", { name });
const status = (p) => p.locator("#status");
const bodyText = (p) => p.locator("main").innerText();
async function connect(p) {
  await btn(p, "Choose T-Deck").click();
  await p.locator("#conn dl").waitFor();
}
async function pickFile(p, spec) {
  const f = ota(spec);
  await p.locator("#file").setInputFiles(f);
  await p.locator("#sum dl").waitFor();
  return f;
}
async function axe(p) {
  // Axe reads computed colours: let layout and any transition finish first (flaky otherwise).
  await p.emulateMedia({ reducedMotion: "reduce" });
  await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await p.waitForTimeout(250);
  await p.addScriptTag({ path: axeSource });
  const r = await p.evaluate(async () => globalThis.axe.run(document, { runOnly: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa", "best-practice"] }));
  return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
}

// ---- unsupported, layout, keyboard ----

await check("unsupported browser (no Web Bluetooth) shows the 'Use Chrome or Edge' card", async () => {
  for (const [w, h, n] of [[1280, 800, "1280"], [320, 700, "320"]]) {
    const p = await page({ width: w, height: h });
    await p.goto(URL_);
    await p.getByRole("heading", { level: 1, name: "Use Chrome or Edge" }).waitFor();
    assert((await bodyText(p)).includes("Nothing was sent and nothing on your T-Deck was touched."), "note");
    assert((await p.getByRole("button").count()) === 0, "no buttons on the unsupported card");
    const over = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    assert(!over, `horizontal overflow at ${w}`);
    await shot(p, `unsupported-${n}`);
    assert((await axe(p)).length === 0, `axe: ${(await axe(p)).join(" | ")}`);
  }
});

for (const [w, h] of [[1280, 800], [320, 700]]) {
  await check(`idle page lays out at ${w} px, with no overflow, axe clean`, async () => {
    const p = await page({ width: w, height: h });
    await p.goto(demo());
    await btn(p, "Choose T-Deck").waitFor();
    assert(!(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth)), "overflow");
    for (const sel of ["button.btn"]) {
      for (const b of await p.locator(sel).all()) {
        if (!(await b.isVisible())) continue;
        const box = await b.boundingBox();
        assert(box.height >= 44 - 0.5, `button ${await b.innerText()} is ${box.height}px high`);
      }
    }
    await shot(p, `idle-${w}`);
    const v = await axe(p);
    assert(v.length === 0, `axe: ${v.join(" | ")}`);
    assert(p.errors.length === 0, p.errors.join(";"));
  });
}

await check("keyboard order: skip link, page links, Choose T-Deck; focus is visible", async () => {
  const p = await page();
  await p.goto(demo());
  await btn(p, "Choose T-Deck").waitFor();
  const seen = [];
  for (let i = 0; i < 7; i++) {
    await p.keyboard.press("Tab");
    seen.push(await p.evaluate(() => {
      const e = document.activeElement;
      const o = getComputedStyle(e).outlineStyle;
      return `${e.textContent.trim() || e.id}|${o}`;
    }));
  }
  assert(seen[0].startsWith("Skip to the update page"), seen.join(" ; "));
  assert(seen[1].startsWith("Install"), seen.join(" ; "));
  assert(seen[2].startsWith("Configure"), seen.join(" ; "));
  assert(seen[3].startsWith("Terminal"), seen.join(" ; "));
  assert(seen[4].startsWith("Update over Bluetooth"), seen.join(" ; "));
  assert(seen[5].startsWith("Open a T-Deck backup"), seen.join(" ; "));
  assert(seen[6].startsWith("Choose T-Deck"), seen.join(" ; "));
  assert(!seen[6].endsWith("|none"), "no focus outline: " + seen[6]);
  // The gated file input and Upload do not take part before a T-Deck is connected.
  await p.keyboard.press("Tab");
  const next = await p.evaluate(() => document.activeElement.id || document.activeElement.textContent);
  assert(next !== "file", "file input reachable while gated");
});

await check("nav links go both ways and mark the current page", async () => {
  const p = await page();
  await p.goto(demo());
  const cur = await p.locator("nav[aria-label=Pages] a[aria-current=page]").innerText();
  assert(cur === "Update over Bluetooth", cur);
  await p.getByRole("link", { name: "Install" }).click();
  await p.waitForURL(`${BASE}/`);
  const link = p.getByRole("link", { name: "Update over Bluetooth" });
  await link.waitFor();
  assert((await p.locator("nav[aria-label=Pages] a[aria-current=page]").innerText()) === "Install", "install not current");
  await link.click();
  await p.waitForURL(/update\.html/);
});

// ---- the simulated T-Deck ----

await check("signed newer image: connect, check, upload, installed, no confirm asked", async () => {
  const p = await page();
  await p.goto(demo());
  await connect(p);
  assert((await p.evaluate(() => document.activeElement.id)) === "file", "focus did not move to the file step");
  assert((await bodyText(p)).includes("lilygo-tdeck"), "facts");
  await pickFile(p);
  const t = await p.locator("#sum").innerText();
  assert(/Signed, key matches this T-Deck/.test(t) && /Newer/.test(t), t);
  assert(!/DOWNGRADE|confirm on the T-Deck/.test(t), "unexpected confirm note");
  await shot(p, "file-signed-1280");
  await btn(p, "Upload").click();
  await p.getByRole("heading", { name: "Installed" }).waitFor({ timeout: 15000 });
  assert((await p.evaluate(() => document.activeElement.id)) === "result-h", "focus did not move to the result");
  const t2 = await bodyText(p);
  assert(/choose Restart now to use it, or Later/.test(t2), t2);
  await shot(p, "installed-1280");
});

await check("custom (unsigned) image: confirm on the T-Deck, hash digits, countdown, NO Cancel", async () => {
  const p = await page();
  await p.goto(demo());
  await connect(p);
  const f = await pickFile(p, { unsigned: true });
  const h4 = f.sha.slice(0, 4);
  const t = await p.locator("#sum").innerText();
  assert(/Not signed/.test(t) && t.includes(`first 4 characters of its hash on the T-Deck (${h4})`), t);
  assert(t.includes(`SHA-256: ${h4} ${f.sha.slice(4, 8)}`), t);
  await btn(p, "Upload").click();
  // While receiving, Cancel exists.
  await btn(p, "Cancel upload").waitFor({ timeout: 8000 });
  assert((await p.locator("progress[aria-label='Upload progress']").count()) === 1, "progress");
  await p.getByRole("heading", { name: "Confirm on the T-Deck" }).waitFor({ timeout: 15000 });
  assert((await btn(p, /cancel/i).count()) === 0, "Cancel button present in await_decision");
  const t2 = await p.locator("#result").innerText();
  assert(/If you do not want it, choose Discard on the T-Deck\./.test(t2), t2);
  assert(t2.includes(`Type the first 4 characters of the hash (${h4})`), t2);
  assert(/discarded in \d:\d\d/.test(t2), t2);
  assert((await p.evaluate(() => document.activeElement.id)) === "result-h", "focus on the heading");
  // The live region does not tick: it holds one stable sentence.
  const live1 = await status(p).innerText();
  await p.waitForTimeout(2200);
  assert((await status(p).innerText()) === live1, "live region changed with the countdown");
  assert(/^Confirm on the T-Deck\.$/.test(live1), live1);
  await shot(p, "confirm-1280");
  const v = await axe(p);
  assert(v.length === 0, `axe: ${v.join(" | ")}`);
});

await check("downgrade: red 'Upload anyway', DOWNGRADE box, borders and words not colour alone", async () => {
  const p = await page();
  await p.goto(demo());
  await connect(p);
  await pickFile(p, { version: "1.18.0.0" });
  const t = await p.locator("#sum").innerText();
  assert(/DOWNGRADE\. This is .1\.18\.0\.0., the T-Deck runs .1\.19\.0\.2.\./.test(t), t);
  assert(/Older/.test(t), t);
  const b = btn(p, "Upload anyway");
  await b.waitFor();
  assert((await b.getAttribute("class")).includes("red"), "not red");
  await shot(p, "downgrade-1280");
});

await check("the same version says 'Same version', not DOWNGRADE", async () => {
  const p = await page();
  await p.goto(demo());
  await connect(p);
  await pickFile(p, { version: "1.19.0.2" });
  const t = await p.locator("#sum").innerText();
  assert(/Same version\. This is .1\.19\.0\.2., the version the T-Deck already runs\./.test(t), t);
  assert(!/DOWNGRADE/.test(t), t);
});

await check("declined on the T-Deck: 'Discarded', nothing installed, 'Choose a file' returns to step 2", async () => {
  const p = await page();
  await p.goto(demo("&ending=decline"));
  await connect(p);
  await pickFile(p, { unsigned: true, body: 6000 });
  await btn(p, "Upload").click();
  await p.locator("#result-err").filter({ hasText: "Discarded on the T-Deck. Nothing was installed." }).waitFor({ timeout: 20000 });
  await btn(p, "Choose a file").click();
  await p.locator("#file:not([disabled])").waitFor();
  assert((await p.locator("#sum dl").count()) === 0, "old summary still shown");
});

await check("refusals render the design's wording: PIN default, not trusted, locked", async () => {
  for (const [sc, title, text] of [
    ["pin_default", "Set your own PIN first", "Bluetooth updates need a PIN of your own."],
    ["not_trusted", "Pair with the T-Deck again", "paired with the T-Deck while its PIN was 123456"],
    ["locked", "Bluetooth updates are locked", "select Bluetooth upload to allow them again."],
  ]) {
    const p = await page(sc === "pin_default" ? { width: 320, height: 700 } : undefined);
    await p.goto(demo(`&scenario=${sc}`));
    await btn(p, "Choose T-Deck").click();
    await p.getByRole("heading", { name: title }).waitFor();
    assert((await p.evaluate(() => document.activeElement.textContent)) === title, "focus not on the message");
    const t = await bodyText(p);
    assert(t.includes(text), `${sc}: ${t}`);
    assert(!/wait a few minutes/i.test(t), "locked text says wait");
    assert((await p.locator("#file").isDisabled()), "file step open while blocked");
    assert((await p.locator("#upload").getAttribute("aria-disabled")) === "true", "upload enabled");
    assert(!(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth)), "overflow");
    await shot(p, `blocked-${sc}-${sc === "pin_default" ? 320 : 1280}`);
    const v = await axe(p);
    assert(v.length === 0, `${sc} axe: ${v.join(" | ")}`);
  }
});

await check("device strings are text: a name with markup creates no elements", async () => {
  const p = await page();
  await p.goto(demo("&scenario=no_service"));
  await btn(p, "Choose T-Deck").click();
  await p.getByRole("heading", { name: "This device cannot be updated here" }).waitFor();
  assert((await p.locator("main b").count()) === 0, "<b> element created from a device name");
  assert((await bodyText(p)).includes("\u201cSome <b>other</b> thing\u201d"), await bodyText(p));
  await shot(p, "wrong-device-1280");
});

await check("another EmberMesh board: 'not a T-Deck'", async () => {
  const p = await page();
  await p.goto(demo("&scenario=other_board"));
  await btn(p, "Choose T-Deck").click();
  await p.getByText("This page only updates a T-Deck.").waitFor();
});

await check("a bad file is refused locally and Upload stays disabled", async () => {
  const p = await page();
  await p.goto(demo());
  await connect(p);
  await p.locator("#file").setInputFiles({ name: "x.ota", mimeType: "application/octet-stream", buffer: Buffer.alloc(500, 7) });
  await p.locator("#file-err").filter({ hasText: "This is not an EmberMesh .ota file." }).waitFor();
  assert((await p.locator("#upload").getAttribute("aria-disabled")) === "true", "upload enabled");
  assert((await p.locator("#file").getAttribute("aria-describedby")).includes("file-err"), "error not linked to the field");
});

await check("disconnect mid-upload: 'interrupted, nothing installed', then Upload again restarts", async () => {
  const p = await page();
  await p.goto(demo("&step=200"));
  await connect(p);
  await pickFile(p, { body: 400000 });
  await btn(p, "Upload").click();
  await p.locator("#status").filter({ hasText: /Uploading [1-9]0%/ }).waitFor({ timeout: 15000 });
  await p.evaluate(() => globalThis.__emSim.drop());
  await p.getByRole("heading", { name: "Connection lost" }).waitFor();
  const t = await p.locator("#result-err").innerText();
  assert(/The upload was interrupted at \d+%\. Nothing was installed and the running firmware is unchanged\./.test(t), t);
  assert((await p.evaluate(() => document.activeElement.id)) === "result-h", "focus");
  await shot(p, "interrupted-1280");
  await btn(p, "Upload again").click();
  await btn(p, "Cancel upload").waitFor({ timeout: 8000 });
  assert((await p.evaluate(() => globalThis.__emSim.connects)) === 2, "did not reconnect");
});

await check("Cancel during upload ends it as 'Cancelled.'", async () => {
  const p = await page();
  await p.goto(demo("&step=200"));
  await connect(p);
  await pickFile(p, { body: 120000 });
  await btn(p, "Upload").click();
  await btn(p, "Cancel upload").click({ timeout: 8000 });
  await p.locator("#result-err").filter({ hasText: "Cancelled." }).waitFor({ timeout: 8000 });
});

await check("the whole page works at 320 px during upload, with a 44 px Cancel", async () => {
  const p = await page({ width: 320, height: 700 });
  await p.goto(demo("&step=200"));
  await connect(p);
  await pickFile(p, { body: 120000 });
  await btn(p, "Upload").click();
  const c = btn(p, "Cancel upload");
  await c.waitFor({ timeout: 8000 });
  assert((await c.boundingBox()).height >= 43.5, "cancel height");
  assert(!(await p.evaluate(() => document.activeElement === document.querySelector("[data-key=cancel]"))), "focus moved onto Cancel");
  assert(!(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth)), "overflow");
  await shot(p, "uploading-320");
  const v = await axe(p);
  assert(v.length === 0, `axe: ${v.join(" | ")}`);
});

await check("dark theme renders and passes axe", async () => {
  const p = await page(undefined, { theme: "dark" });
  await p.goto(demo());
  await connect(p);
  await pickFile(p, { unsigned: true });
  await shot(p, "file-unsigned-dark-1280");
  const v = await axe(p);
  assert(v.length === 0, `axe: ${v.join(" | ")}`);
});

// ---- real transport code against a JS stub of Web Bluetooth ----

const stubBluetooth = (mode) => `
  const hex = (h) => Uint8Array.from(h.match(/../g).map((x) => parseInt(x, 16)));
  const INFO = hex(${JSON.stringify("010e0001f700f0000020000000003000000000006c696c79676f2d746465636b00000000636f6d70616e696f6e0000000000000076312e31392e302e31000000000000000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20")});
  const view = (u8) => new DataView(u8.buffer.slice(0));
  const ch = (read) => Object.assign(new EventTarget(), {
    value: undefined,
    readValue: async () => view(read()),
    startNotifications: async function () { return this; },
    writeValueWithResponse: async () => {}, writeValueWithoutResponse: async () => {},
  });
  // The T-Deck's side of an upload, with the firmware's rules (fw-esp/src/pure/handheld_ota/ble.rs):
  // the header fills in order; DATA carries the image only (offset 0 = the first byte after the
  // 160-byte header), in full-size chunks but the last, in order, inside the credit window; the
  // image starts like an ESP32-S3 app; its SHA-256 must be the header's.
  const M = { header: new Uint8Array(160), filled: 0, img: null, len: 0, recv: 0, taken: 0, session: 0,
    dead: false, viol: [], timer: null, pending: false, unsigned: false };
  window.__model = M;
  const maxChunk = INFO[6] | (INFO[7] << 8), win = new DataView(INFO.buffer).getUint32(8, true);
  const frame = (o) => { const f = new Uint8Array(20); const v = new DataView(f.buffer); f[0] = 1; f[1] = o.state; f[2] = o.reason || 0;
    f[3] = o.flags || 0; v.setUint32(4, o.session || 0, true); v.setUint32(8, o.acked || 0, true); v.setUint32(12, o.total || 0, true);
    v.setUint16(16, o.left === undefined ? 0xffff : o.left, true); return f; };
  const statusChar = ch(() => stat);
  let stat = frame({ state: 0 });
  const push = (f) => { stat = f; statusChar.value = view(f); statusChar.dispatchEvent(new Event("characteristicvaluechanged")); };
  const fail = (reason) => { M.dead = true; M.pending = false; clearTimeout(M.timer); push(frame({ state: 6, reason, flags: 1, session: M.session, acked: M.taken, total: M.len })); };
  const later = () => { if (M.pending || M.dead) return; M.pending = true; M.timer = setTimeout(() => { M.pending = false; drain(); }, 5); };
  const drain = () => {
    if (M.dead) return;
    M.taken = Math.min(M.recv, M.taken + 4096);
    push(frame({ state: 2, flags: 1, session: M.session, acked: M.taken, total: M.len }));
    if (M.taken < M.len) { if (M.taken < M.recv) later(); return; }
    push(frame({ state: 3, flags: 1, session: M.session, acked: M.len, total: M.len }));
    const session = M.session;
    crypto.subtle.digest("SHA-256", M.img).then((d) => {
      if (M.dead || M.session !== session) return; // cancelled while the digest ran
      const got = new Uint8Array(d);
      if (got.some((x, i) => x !== M.header[64 + i])) { M.viol.push("sha"); fail(6); return; }
      push(frame({ state: 4, flags: 1 | (M.unsigned ? 4 : 0), session: M.session, acked: M.len, total: M.len, left: 120 }));
    });
  };
  const ctrl = (arg) => {
    const b = new Uint8Array(arg.buffer, arg.byteOffset, arg.byteLength);
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    if (b[0] === 1) {
      if (b[1] === 0) { M.header = new Uint8Array(160); M.filled = 0; }
      if (b[1] !== M.filled) { M.viol.push("header_put out of order"); return; }
      M.header.set(b.subarray(2), b[1]); M.filled += b.length - 2;
    } else if (b[0] === 2) {
      M.unsigned = (M.header[10] & 1) !== 0;
      const f = new Uint8Array(20); f[0] = 2; f[2] = M.unsigned ? 2 : 0; f[3] = 1;
      f.set(M.header.subarray(44, 60).filter((x) => x !== 0), 4);
      setTimeout(() => { stat = f; statusChar.value = view(f); statusChar.dispatchEvent(new Event("characteristicvaluechanged")); }, 20);
    } else if (b[0] === 3) {
      M.len = v.getUint32(1, true) - 160;
      if (M.filled !== 160 || new DataView(M.header.buffer).getUint32(60, true) !== M.len) {
        push(frame({ state: 6, reason: 1, flags: 3 })); return;
      }
      M.session++; M.img = new Uint8Array(M.len); M.recv = 0; M.taken = 0; M.dead = false; M.pending = false; M.viol = [];
      push(frame({ state: 2, flags: 1, session: M.session, total: M.len }));
    } else if (b[0] === 4) {
      M.dead = true; clearTimeout(M.timer); push(frame({ state: 6, reason: 9, flags: 1, session: M.session, total: M.len }));
    }
  };
  const data = (arg) => {
    const b = new Uint8Array(arg.buffer, arg.byteOffset, arg.byteLength);
    if (M.img === null || M.dead) return;
    const off = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0, true), pl = b.subarray(4), end = off + pl.length;
    let why = "";
    if (pl.length < 1 || pl.length > maxChunk || (pl.length < maxChunk && end !== M.len)) why = "chunk size " + pl.length;
    else if (off !== M.recv) why = "offset " + off + " expected " + M.recv;
    else if (end > M.len) why = "past the image";
    else if (M.recv - M.taken + pl.length > win) why = "over the window";
    if (why) { M.viol.push(why); fail(16); return; }
    M.img.set(pl, off); const first = M.recv < 16;
    M.recv = end;
    if (first && M.recv >= 16 && (M.img[0] !== 0xe9 || (M.img[12] | (M.img[13] << 8)) !== 9)) { M.viol.push("not an app image"); fail(1); return; }
    later();
  };
  const ctrlChar = ch(() => new Uint8Array(0)); ctrlChar.writeValueWithResponse = async (a) => { ctrl(a); };
  const dataChar = ch(() => new Uint8Array(0)); dataChar.writeValueWithoutResponse = async (a) => { data(a); };
  window.__calls = [];
  window.__connects = 0;
  const dev = Object.assign(new EventTarget(), { name: "T-Deck 9C3E", gatt: {
    connected: false,
    connect: async function () {
      this.connected = true;
      window.__connects++;
      ${mode === "drop" ? `if (window.__connects === 1) setTimeout(() => { this.connected = false; dev.dispatchEvent(new Event("gattserverdisconnected")); }, 800);` : ""}
      return this;
    },
    disconnect: function () { this.connected = false; },
    getPrimaryService: async function () {
      return { getCharacteristic: async (u) => u.endsWith("0002-6d2b-4c51-8f0e-3a9b7c5d2e10") ? ch(() => INFO)
        : u.endsWith("0003-6d2b-4c51-8f0e-3a9b7c5d2e10") ? ctrlChar : u.endsWith("0004-6d2b-4c51-8f0e-3a9b7c5d2e10") ? dataChar : statusChar };
    } } });
  Object.defineProperty(navigator, "bluetooth", { configurable: true, value: {
    getAvailability: async () => ${mode === "off" ? "false" : "true"},
    requestDevice: async (o) => { window.__calls.push(JSON.stringify(o));
      ${mode === "cancel" ? 'throw new DOMException("User cancelled the requestDevice() chooser.", "NotFoundError");' : "return dev;"} } } });
`;

await check("real transport: chooser filters on NUS with the OTA service optional; cancel is not an error", async () => {
  const p = await page(undefined, { init: [stubBluetooth("cancel")] });
  await p.goto(URL_);
  await btn(p, "Choose T-Deck").click();
  await p.waitForFunction(() => window.__calls.length === 1);
  const o = JSON.parse(await p.evaluate(() => window.__calls[0]));
  assert(o.filters[0].services[0] === "6e400001-b5a3-f393-e0a9-e50e24dcca9e", JSON.stringify(o));
  assert(o.optionalServices[0] === "e1f40001-6d2b-4c51-8f0e-3a9b7c5d2e10", JSON.stringify(o));
  await p.waitForTimeout(300);
  assert((await p.locator("[role=alert]").allInnerTexts()).join("").trim() === "", "an error was shown on cancel");
  assert((await status(p).innerText()) === "No device chosen.", await status(p).innerText());
  assert(p.errors.length === 0, p.errors.join(";"));
});

await check("real transport: connects, reads INFO, shows the facts, key and PIN", async () => {
  const p = await page(undefined, { init: [stubBluetooth("ok")] });
  await p.goto(URL_);
  await btn(p, "Choose T-Deck").click();
  await p.locator("#conn dl").waitFor();
  const t = await p.locator("#conn").innerText();
  assert(/lilygo-tdeck/.test(t) && /companion/.test(t) && /1\.19\.0\.1/.test(t), t);
  assert(/01020304/.test(t) && /your own/.test(t), t);
  await shot(p, "connected-real-transport-1280");
});

await check("Bluetooth off is said before the chooser", async () => {
  const p = await page(undefined, { init: [stubBluetooth("off")] });
  await p.goto(URL_);
  await p.locator("#conn-err").filter({ hasText: "Bluetooth is off on this computer." }).waitFor();
});

const realOta = () => ota({ unsigned: true, body: 2000 });

/** Upload `file` on the built page, over the real transport code, to the stub T-Deck's confirmation. */
async function uploadToEnd(file) {
  const p = await page(undefined, { init: [stubBluetooth("ok")] });
  await p.goto(URL_);
  await btn(p, "Choose T-Deck").click();
  await p.locator("#conn dl").waitFor();
  await p.locator("#file").setInputFiles(file);
  await p.locator("#sum dl").waitFor({ timeout: 20_000 });
  const t = await p.locator("main").innerText();
  assert(!t.includes("not an EmberMesh"), t);
  // The stub's CHECK answer carries the whole version from header offset 44 (the page shows it).
  const version = file.buffer.subarray(44, 60).toString("latin1").replace(/\0.*$/s, "");
  assert(version !== "" && (await p.locator("#sum").innerText()).includes(version), "version " + version + " not shown: " + (await p.locator("#sum").innerText()));
  await btn(p, "Upload").click();
  await p.waitForFunction(() => document.querySelector("#status")?.textContent === "Confirm on the T-Deck.", undefined, { timeout: 60_000 });
  const m = await p.evaluate(async () => {
    const M = window.__model;
    const d = new Uint8Array(await crypto.subtle.digest("SHA-256", M.img));
    return { viol: M.viol, len: M.len, sha: Array.from(d, (x) => x.toString(16).padStart(2, "0")).join(""), first: M.img[0] };
  });
  assert(m.viol.length === 0, "the stub T-Deck refused: " + m.viol.join("; "));
  assert(m.first === 0xe9, "the image does not start with the app magic");
  return { p, m };
}

// The built page with its own wasm (no demo inspector): the file check is em-web's, and the upload
// goes to a stub T-Deck that keeps the firmware's rules for DATA (the image only, full chunks, in order).
await check("real page: a valid .ota is checked, uploaded as the image only, and its SHA-256 matches", async () => {
  const f = realOta();
  const { p, m } = await uploadToEnd(f);
  const want = createHash("sha256").update(f.buffer.subarray(160)).digest("hex");
  assert(m.len === f.buffer.length - 160, "length " + m.len);
  assert(m.sha === want, "sha " + m.sha);
  assert(p.errors.length === 0, p.errors.join(";"));
});

await check("real page: a plain .bin is refused as not an EmberMesh file", async () => {
  const p = await page(undefined, { init: [stubBluetooth("ok")] });
  await p.goto(URL_);
  await btn(p, "Choose T-Deck").click();
  await p.locator("#conn dl").waitFor();
  await p.locator("#file").setInputFiles({ name: "app.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(4096, 7) });
  await p.locator("#file-err").filter({ hasText: "This is not an EmberMesh .ota file." }).waitFor({ timeout: 20_000 });
});

if (process.env.OTA_FILE) {
  await check(`real page: the dev file ${process.env.OTA_FILE} uploads to the end`, async () => {
    const { readFileSync } = await import("node:fs");
    const buffer = readFileSync(process.env.OTA_FILE);
    const { m } = await uploadToEnd({ name: "dev.ota", mimeType: "application/octet-stream", buffer });
    assert(m.len === buffer.length - 160, "length " + m.len);
    assert(m.sha === createHash("sha256").update(buffer.subarray(160)).digest("hex"), "sha " + m.sha);
  });
}

await check("real page: a link that drops while connected is reopened without the chooser", async () => {
  const p = await page(undefined, { init: [stubBluetooth("drop")] });
  await p.goto(URL_);
  await btn(p, "Choose T-Deck").click();
  await p.locator("#conn dl").waitFor();
  await p.getByText("Reconnecting").first().waitFor({ timeout: 5000 });
  await p.waitForFunction(() => window.__connects === 2, undefined, { timeout: 10_000 });
  await p.locator("#conn dl").waitFor();
  assert((await p.evaluate(() => window.__calls.length)) === 1, "the chooser opened again");
  assert(!(await bodyText(p)).includes("Choose the T-Deck again"), "message shown");
  await shot(p, "reconnected-real-transport");
});

// ---- frame-buster ----

await check("framed in another page: refuses to run, shows no Bluetooth control", async () => {
  const p = await page();
  await p.setContent(`<iframe id=f src="${URL_}" allow="bluetooth" width=900 height=600></iframe>`);
  const f = p.frameLocator("#f");
  await f.getByRole("heading", { name: "Open this page on its own" }).waitFor();
  assert((await f.getByRole("button").count()) === 0, "buttons inside the frame");
  await shot(p, "framed-1280");
});

console.log(`screenshots: ${OUT}`);
await browser.close();
done();
