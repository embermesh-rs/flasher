// Browser checks for #/backup ("Open a T-Deck backup"). Needs `vite preview` on FLASHER_URL
// (default :4173) and Node 22.18+ (it imports the TypeScript test fixtures). Screenshots: SHOT_DIR.
// Usage: NODE_PATH=<node_modules with playwright and axe-core> node test/e2e/backup-viewer.mjs
import { createRequire } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
import { ageEncrypt } from "../backup-viewer/age-encrypt.ts";
import { sampleJsonl } from "../backup-viewer/sample.ts";
import { BASE, assert, checker, launch, removeSerial, stubSerial } from "./lib.mjs";

const axeSource = createRequire(import.meta.url).resolve("axe-core/axe.min.js");
const OUT = process.env.SHOT_DIR;
if (OUT) mkdirSync(OUT, { recursive: true });
const PASS = "alpha-bravo-charlie-delta-echo-foxtrot-golf-hotel";
const { check, done } = checker();
const browser = await launch();

async function page(width = 1280, init = stubSerial(), theme = "light") {
  const ctx = await browser.newContext({ viewport: { width, height: 800 }, colorScheme: theme });
  const p = await ctx.newPage();
  p.errors = [];
  p.outside = [];
  p.on("pageerror", (e) => p.errors.push(String(e)));
  p.on("console", (m) => m.type() === "error" && p.errors.push(m.text()));
  p.on("request", (r) => {
    const u = new URL(r.url());
    if (u.origin !== new URL(BASE).origin && !/^(blob|data):$/.test(u.protocol)) p.outside.push(r.url());
    if (r.method() !== "GET") p.outside.push(`${r.method()} ${r.url()}`);
  });
  await p.addInitScript(init);
  return p;
}
const file = (bytes) => ({
  name: "BACKUP01.AGE",
  mimeType: "application/octet-stream",
  buffer: Buffer.from(bytes),
});
async function open(p, bytes, pass = PASS) {
  await p.locator("#bv-file").setInputFiles(file(bytes));
  await p.locator("#bv-pass").fill(pass);
  await p.locator("form.card button[type=submit]").click();
}
const current = (p) => p.locator(".pagenav a[aria-current=page]").innerText();
const shot = (p, n) => (OUT ? p.screenshot({ path: `${OUT}/${n}.png`, fullPage: true }) : null);
const noSideways = (p) => p.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

await check("the page links lead to the viewer and back", async () => {
  const p = await page();
  await p.goto(`${BASE}/`);
  assert((await current(p)) === "Install", "install is current");
  await p.getByRole("link", { name: "Open a T-Deck backup" }).click();
  await p.getByRole("heading", { level: 1, name: "Open a T-Deck backup" }).waitFor();
  assert((await current(p)) === "Open a T-Deck backup", "backup is current");
  await p.getByRole("link", { name: "Update over Bluetooth" }).click();
  await p.waitForURL("**/update.html");
  await p.getByRole("link", { name: "Open a T-Deck backup" }).click();
  await p.locator("#bv-file").waitFor();
  await p.getByRole("link", { name: "Install" }).click();
  await p.locator("#bv-file").waitFor({ state: "detached" });
  await p.waitForFunction(
    () => document.querySelector(".pagenav a[aria-current=page]")?.textContent === "Install",
  );
});

await check("it opens a backup, without Web Serial, on desktop and phone", async () => {
  for (const [width, theme] of [
    [1280, "light"],
    [390, "dark"],
  ]) {
    const p = await page(width, removeSerial, theme);
    await p.goto(`${BASE}/#/backup`);
    await shot(p, `backup-start-${width}`);
    await open(p, ageEncrypt(sampleJsonl(true), PASS));
    await p.locator("#bv-result-h").waitFor();
    const text = await p.locator("main").innerText();
    assert(text.includes("private key"), "warns about the private key");
    assert(await noSideways(p), `no sideways scroll at ${width}`);
    await shot(p, `backup-open-${width}`);
    await p.addScriptTag({ path: axeSource });
    const bad = await p.evaluate(async () =>
      (await globalThis.axe.run(document)).violations.map((v) => v.id),
    );
    assert(bad.length === 0, `axe: ${bad.join(", ")}`);
    assert(p.errors.length === 0, p.errors.join(" ; "));
    assert(p.outside.length === 0, p.outside.join(" ; "));
  }
});

await check("channel secrets are in channels.csv only when asked for", async () => {
  const p = await page(1280, `delete window.showSaveFilePicker; ${removeSerial}`);
  await p.goto(`${BASE}/#/backup`);
  await open(p, ageEncrypt(sampleJsonl(), PASS));
  await p.locator("#bv-result-h").waitFor();
  const save = async () => {
    const [d] = await Promise.all([
      p.waitForEvent("download"),
      p.getByRole("button", { name: "channels.csv" }).click(),
    ]);
    return readFileSync(await d.path(), "utf8");
  };
  assert(!(await save()).includes("11".repeat(16)), "no secret by default");
  await p.locator("#bv-secrets").check();
  assert((await save()).includes("11".repeat(16)), "secret when asked for");
  await p.getByRole("button", { name: "Close and clear" }).click();
  assert((await p.locator("#bv-result-h").count()) === 0, "closed");
});

await check("a wrong passphrase and a damaged file say so and show nothing", async () => {
  const p = await page();
  await p.goto(`${BASE}/#/backup`);
  const good = ageEncrypt(sampleJsonl(), PASS);
  for (const [bytes, pass] of [
    [good, "not-the-passphrase"],
    [good.slice(0, good.length - 20), PASS],
    [new TextEncoder().encode("hello"), PASS],
  ]) {
    await open(p, bytes, pass);
    await p.waitForFunction(() =>
      [...document.querySelectorAll("form.card [role=alert]")].some((e) => e.textContent !== ""),
    );
    assert((await p.locator("#bv-result-h").count()) === 0, "no result");
  }
});

await check("only the submitted pair opens, and leaving the page clears it", async () => {
  const p = await page();
  await p.goto(`${BASE}/#/backup`);
  const go = p.locator("form.card button[type=submit]");
  // A slow key derivation: edit the passphrase while the backup opens.
  await open(p, ageEncrypt(sampleJsonl(), PASS, 14));
  await p.locator("#bv-pass").fill("something-else");
  if ((await p.locator("#bv-result-h").count()) === 0) assert(await go.isDisabled(), "one at a time");
  await p.locator("#bv-result-h").waitFor();
  // What the browser does before it keeps the page for Back.
  await p.evaluate(() => dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  assert((await p.locator("#bv-result-h").count()) === 0, "result cleared");
  // Left while opening: the late reply is dropped.
  await open(p, ageEncrypt(sampleJsonl(), PASS, 14));
  await p.evaluate(() => dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await p.waitForTimeout(3000);
  assert((await p.locator("#bv-result-h").count()) === 0, "late reply dropped");
  await open(p, ageEncrypt(sampleJsonl(), PASS));
  await p.locator("#bv-result-h").waitFor();
});

await browser.close();
done();
