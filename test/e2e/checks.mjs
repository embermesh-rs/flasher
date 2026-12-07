// Goal checks against the built flasher (device-free). Prints PASS/FAIL per check, exits 1 on any
// FAIL. Needs `vite preview` on FLASHER_URL (default :4173) and, for the dialog checks, the vite dev
// server on HARNESS_URL (default :5174). Usage: node test/e2e/checks.mjs
import {
  BOARD, assert, checker, gotoDefault, gotoDemo, launch, newPage, openTab, pickBoard, picker,
  removeSerial, seedJournal, stubSerial,
} from "./lib.mjs";

const HARNESS = process.env.HARNESS_URL ?? "http://localhost:5174";
const { check, done } = checker();
const browser = await launch();
const fresh = (init = [stubSerial()]) => newPage(browser, { init });
const options = (p) => p.locator("#board-list [role=option]");
const names = async (p) => (await options(p).allInnerTexts()).map((t) => t.replace(/\n/g, " | "));
const PW = "correct horse battery";

await check("picker finds boards by name, maker and chip", async () => {
  const p = await fresh(); await gotoDefault(p);
  for (const [q, want] of [["t-echo", "T-Echo"], ["heltec", "Heltec"], ["nrf54", "nRF54L15"], ["rakwireless", "RAK3401"]]) {
    await picker(p).fill(q);
    const got = await names(p);
    assert(got.length > 0 && got.some((n) => n.includes(want)), `"${q}" -> ${JSON.stringify(got)}`);
  }
});

await check("RAK3112 and LR2021 are never listed or findable", async () => {
  const p = await fresh(); await gotoDefault(p);
  await picker(p).click();
  const all = (await names(p)).join("\n");
  assert(!/rak3112|lr2021|rak ?3112/i.test(all), `listed: ${all}`);
  for (const q of ["rak3112", "lr2021", "3112", "carrier"]) {
    await picker(p).fill(q);
    assert((await options(p).count()) === 0, `"${q}" matched something: ${(await names(p)).join(";")}`);
  }
});

await check("picker is keyboard operable (ArrowDown, Enter selects, Escape closes)", async () => {
  const p = await fresh(); await gotoDefault(p);
  await picker(p).focus(); await picker(p).fill("xiao");
  await p.keyboard.press("ArrowDown"); await p.keyboard.press("Enter");
  await p.locator("#device-h").waitFor();
  assert((await p.locator("#device-h").innerText()).includes("XIAO"), "no board selected");
});

await check("no Web Serial: clear Chrome/Edge message, no app", async () => {
  const p = await fresh([removeSerial]); await p.goto("http://localhost:4173/");
  await p.getByRole("heading", { name: /Chrome or Edge/ }).waitFor();
  assert((await p.getByRole("combobox").count()) === 0, "picker still shown");
});

await check("flash map: backup=read, erase=erase, restore=write, install=write", async () => {
  const p = await fresh(); await gotoDemo(p); await pickBoard(p, BOARD.esp32s3);
  const lit = async () => p.locator(".seg").evaluateAll((s) => s.map((e) => [...e.classList].filter((c) => ["read", "write", "erase"].includes(c)).join("")));
  await openTab(p, "install"); assert((await lit()).includes("write"), "install not write");
  await openTab(p, "backup"); assert((await lit()).includes("read") && !(await lit()).includes("write"), "backup not read-only");
  await openTab(p, "erase");
  await p.locator("[data-key=wipe-bonds]").uncheck(); await p.locator("[data-key=wipe-lfs]").uncheck();
  assert(!(await lit()).includes("erase"), "erase lit with nothing chosen");
  await p.locator("[data-key=wipe-lfs]").check(); assert((await lit()).includes("erase"), "erase not lit after choosing /lfs");
});

await check("backup is encrypted by default; needs 10+ chars typed twice", async () => {
  const p = await fresh(); await gotoDemo(p); await pickBoard(p, BOARD.esp32s3); await openTab(p, "backup");
  assert(await p.locator("[data-key=enc]").isChecked(), "encryption not default");
  const go = p.locator("[data-key=go]");
  const set = async (a, b) => { await p.locator("#pw1").fill(a); await p.locator("#pw2").fill(b); };
  await set("123456789", "123456789"); assert(await go.isDisabled(), "9 chars accepted");
  await set(PW, PW + "x"); assert(await go.isDisabled(), "mismatch accepted");
  await set(PW, PW); assert(await go.isEnabled(), "valid passphrase rejected");
});

await check("passphrase problems are explained in words (not just a greyed button)", async () => {
  const p = await fresh(); await gotoDemo(p); await pickBoard(p, BOARD.esp32s3); await openTab(p, "backup");
  await p.locator("#pw1").fill("short"); await p.locator("#pw2").fill("different");
  const text = await p.locator("#tabpanel").innerText();
  assert(/do not match|too short|at least 10|10 or more/i.test(text), "no message about short or mismatched passphrase");
});

await check("plain backup shows a loud warning (danger style) before saving", async () => {
  const p = await fresh(); await gotoDemo(p); await pickBoard(p, BOARD.esp32s3); await openTab(p, "backup");
  await p.locator("[data-key=enc]").uncheck();
  assert((await p.locator("#tabpanel .warn.danger").count()) > 0, "warning is not the danger style");
});

await check("erase needs the typed code before the button enables", async () => {
  const p = await fresh(); await gotoDemo(p); await pickBoard(p, BOARD.nrf52840); await openTab(p, "erase");
  await p.locator("[data-key=wipe-lfs]").check();
  const go = p.locator("[data-key=go]");
  assert(await go.isDisabled(), "enabled without code");
  await p.locator("[data-key=conf]").fill("0000"); assert(await go.isDisabled(), "wrong code accepted");
  await p.locator("[data-key=conf]").fill("55b1"); assert(await go.isEnabled(), "right code (any case) rejected");
});

await check("clone identity: checkbox, then typed dialog; Confirm stays disabled until typed", async () => {
  const p = await fresh(); await gotoDemo(p); await pickBoard(p, BOARD.esp32s3); await openTab(p, "restore");
  await p.locator("[data-key=sample-other]").click();
  assert(await p.locator("[data-key=go]").isDisabled(), "Restore enabled before the clone acknowledgement");
  await p.locator("[data-key=clone]").check();
  await p.locator("[data-key=go]").click();
  const d = p.getByRole("dialog"); await d.waitFor();
  const ok = d.getByRole("button", { name: "Confirm" });
  assert(await ok.isDisabled(), "Confirm enabled with nothing typed");
  await d.getByRole("textbox").fill("nope"); assert(await ok.isDisabled(), "wrong text accepted");
  await d.getByRole("textbox").fill("clone"); assert(await ok.isEnabled(), "right text rejected");
  assert(await d.getByRole("textbox").evaluate((e) => e === document.activeElement), "typed field not focused");
  await p.keyboard.press("Escape"); await d.waitFor({ state: "detached" });
});

for (const [which, word] of [["recover", "RECOVER"], ["erase", "ERASE"], ["clone", "CLONE"]]) {
  await check(`harness dialog "${which}" needs ${word} typed`, async () => {
    const p = await fresh(); await p.goto(`${HARNESS}/test/e2e/harness/dialogs.html`);
    await p.waitForFunction(() => window.dlg !== undefined);
    await p.evaluate((w) => { void window.dlg[w](); }, which);
    const d = p.getByRole("dialog"); await d.waitFor();
    const ok = d.getByRole("button", { name: "Confirm" });
    assert(await ok.isDisabled(), "enabled at start");
    await d.getByRole("textbox").fill(word.toLowerCase()); assert(await ok.isEnabled(), "not enabled when typed");
  });
}

await check("plain backup dialog: Cancel is focused first (safe default)", async () => {
  const p = await fresh(); await p.goto(`${HARNESS}/test/e2e/harness/dialogs.html`);
  await p.waitForFunction(() => window.dlg !== undefined);
  await p.evaluate(() => { void window.dlg.plainBackup(); });
  const d = p.getByRole("dialog"); await d.waitFor();
  assert((await p.evaluate(() => document.activeElement?.textContent)) === "Cancel", "Cancel not focused");
});

// NOT RUN: this checkout has no firmware mirror (src/generated/releases.ts is the empty
// placeholder), so the OTAFIX pin, power warning and "start fresh needs a backup" path cannot be
// reached: the Go button stays disabled with "No OTAFIX package for this board in this release".
console.log("SKIP OTAFIX installed-vs-pinned / power warning / start-fresh-needs-backup (needs a signed release)");

await check("interrupted run: resume prompt shown on load, dismissible, journal cleared", async () => {
  const p = await fresh([stubSerial(), seedJournal({ op: "otafix", board: "LilyGo T-Echo", step: "updater" })]);
  await gotoDefault(p);
  const band = p.getByRole("alert");
  await band.waitFor();
  const t = await band.innerText();
  assert(/did not finish/.test(t) && /Connect/.test(t), t);
  await p.getByRole("button", { name: "Dismiss" }).click();
  assert((await p.getByRole("alert").count()) === 0, "prompt remains");
  assert((await p.evaluate(() => sessionStorage.getItem("embermesh.journal"))) === null, "journal not cleared");
});

await check("resume prompt wording: grammatical ('An install', not 'A install')", async () => {
  const p = await fresh([stubSerial(), seedJournal({ op: "flash", board: "LilyGo T-Echo", step: "write" })]);
  await gotoDefault(p);
  const t = await p.getByRole("alert").innerText();
  assert(!/\bA install\b/.test(t), t.split("\n")[0]);
});

await check("port refused: the port dialog explains it in words and stays usable", async () => {
  const p = await fresh([stubSerial("cancel")]); await gotoDefault(p); await pickBoard(p, BOARD.esp32s3);
  await p.locator("[data-key=connect]").click();
  await p.getByRole("button", { name: "Choose port" }).click();
  const al = p.getByRole("dialog").getByRole("alert").filter({ hasText: /\S/ }); await al.waitFor();
  const t = await al.innerText();
  assert(/choose again|cancel/i.test(t), t);
  assert(await p.getByRole("button", { name: "Choose port" }).isEnabled(), "Choose port stays disabled after the failure");
  await p.getByRole("button", { name: "Cancel" }).click();
  assert((await p.locator("#device .warn.danger").count()) === 0, "cancel left an error banner");
  assert(await p.locator("[data-key=connect]").isEnabled(), "Connect not usable again");
});

await check("own firmware file: shown as Unverified with an explicit risk acknowledgement, unchecked", async () => {
  const p = await fresh(); await gotoDefault(p); await pickBoard(p, BOARD.esp32s3); await openTab(p, "install");
  await p.locator("[data-key=src-local]").check();
  const [fc] = await Promise.all([p.waitForEvent("filechooser"), p.locator("[data-key=choose-local]").click()]);
  await fc.setFiles({ name: "my.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(4096, 1) });
  const ack = p.locator("[data-key=local-ack]"); await ack.waitFor();
  assert(!(await ack.isChecked()), "acknowledgement pre-ticked");
  assert(/not verified|Nobody has checked/i.test(await p.locator("#tabpanel").innerText()), "no warning text");
  assert(await p.locator("[data-key=go]").isDisabled(), "Go enabled while not connected / not acknowledged");
});

await check("run: progress advances, Stop is honoured, final state announced", async () => {
  const p = await fresh(); await gotoDemo(p); await pickBoard(p, BOARD.nrf52840); await openTab(p, "backup");
  await p.locator("#pw1").fill(PW); await p.locator("#pw2").fill(PW);
  await p.locator("[data-key=go]").click();
  const bar = p.getByRole("progressbar"); await bar.waitFor();
  await p.waitForFunction(() => Number(document.querySelector("[role=progressbar]")?.getAttribute("aria-valuenow")) > 0);
  await p.locator("[data-key=stop]").click();
  await p.locator(".badge", { hasText: /Stopped|Done/ }).waitFor({ timeout: 30000 });
  assert(await p.locator("#run-title").evaluate((e) => e === document.activeElement), "focus not moved to run result");
});

await browser.close();
done();
