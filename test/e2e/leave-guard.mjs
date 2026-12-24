// Leaving during a run, in a real browser: a link to another route of the same page only changes the
// hash, so src/ui/leave-guard.ts reloads. Chromium asks first (beforeunload). "Leave" must open the
// new route, "Stay" must keep the page and its address,
// and Back must still lead to the page before. Usage: node test/e2e/leave-guard.mjs
// (needs `vite preview` on FLASHER_URL). CHANNEL=chromium uses the full browser, not its headless shell.
import { BASE, BOARD, assert, checker, gotoDemo, newPage, openTab, pickBoard, chromium } from "./lib.mjs";

const { check, done } = checker();
const channel = process.env.CHANNEL;
const browser = await chromium.launch(channel ? { channel } : {});
const PW = "correct horse battery";

/** A page with a (simulated) run going on, at the plain address, where the header link is a hash change. */
async function running(before) {
  const p = await newPage(browser);
  if (before) await p.goto(before);
  await gotoDemo(p);
  await pickBoard(p, BOARD.esp32s3);
  await openTab(p, "backup");
  await p.locator("#pw1").fill(PW);
  await p.locator("#pw2").fill(PW);
  await p.locator("[data-key=go]").click();
  await p.getByRole("button", { name: "Stop after this step" }).waitFor();
  await p.evaluate(() => {
    history.replaceState(null, "", "/");
    window.sameDocument = true;
  });
  return p;
}

/** Click the header's link and answer the browser's question after `wait` ms, as a person would. */
async function follow(p, leave, wait) {
  const asked = new Promise((resolve) => {
    p.once("dialog", async (d) => {
      const type = d.type();
      await new Promise((r) => setTimeout(r, wait));
      await (leave ? d.accept() : d.dismiss());
      resolve(type);
    });
  });
  await p.getByRole("link", { name: "Open a T-Deck backup" }).click({ noWaitAfter: true });
  const type = await Promise.race([
    asked,
    new Promise((_, no) => setTimeout(() => no(new Error("the browser did not ask")), 5000)),
  ]);
  assert(type === "beforeunload", `a ${type} dialog`);
}

for (const wait of [0, 1500]) {
  await check(`Leave opens the new route (answered after ${wait} ms)`, async () => {
    const p = await running();
    await follow(p, true, wait);
    await p.getByRole("heading", { name: /T-Deck backup/ }).first().waitFor({ timeout: 5000 });
    assert(p.url() === `${BASE}/#/backup`, `address ${p.url()}`);
    assert((await p.evaluate(() => window.sameDocument)) === undefined, "the page was not reloaded");
  });
  await check(`Stay keeps the page and its address (answered after ${wait} ms)`, async () => {
    const p = await running();
    await follow(p, false, wait);
    await p.waitForTimeout(500);
    assert(p.url() === `${BASE}/`, `address ${p.url()}`);
    assert(await p.evaluate(() => window.sameDocument === true), "the page was reloaded");
    assert(await p.locator("#device-h").isVisible(), "the board is gone");
  });
}
await check("Back works after Stay", async () => {
  const before = `${BASE}/configure.html`;
  const p = await running(before);
  for (let i = 0; i < 2; i++) {
    await follow(p, false, 0);
    await p.waitForTimeout(500);
  }
  assert(p.url() === `${BASE}/`, `address ${p.url()}`);
  // One Back leaves the run's page, so the browser asks; "Leave" opens the page before.
  p.once("dialog", (d) => d.accept());
  await p.evaluate(() => history.back());
  await p.waitForURL(before, { timeout: 5000 });
});
await check("Stay after Forward keeps the page too", async () => {
  const p = await running();
  await follow(p, false, 0);
  await p.waitForTimeout(500);
  // The link's entry is still ahead; going there asks again.
  const asked = new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error("the browser did not ask")), 5000);
    p.once("dialog", (d) => d.dismiss().then(resolve));
  });
  await p.evaluate(() => history.forward());
  await asked;
  await p.waitForTimeout(500);
  assert(p.url() === `${BASE}/`, `address ${p.url()}`);
  assert(await p.evaluate(() => window.sameDocument === true), "the page was reloaded");
});
await browser.close();
done();
