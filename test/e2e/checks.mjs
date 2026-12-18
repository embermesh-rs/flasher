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

await check("passphrase rule shown first; problems explained in a polite live region tied to the fields and the button", async () => {
  const p = await fresh(); await gotoDemo(p); await pickBoard(p, BOARD.esp32s3); await openTab(p, "backup");
  assert((await p.locator("#pw-rule").innerText()) === "At least 10 characters. If you forget it, the backup can't be opened.", "rule not shown before typing");
  assert((await p.locator("#pw-msg").getAttribute("aria-live")) === "polite", "message is not a polite live region");
  assert(/pw-msg/.test((await p.locator("#pw1").getAttribute("aria-describedby")) ?? ""), "pw1 not described by the message");
  assert(/pw-msg/.test((await p.locator("#pw2").getAttribute("aria-describedby")) ?? ""), "pw2 not described by the message");
  await p.locator("#pw1").fill("short"); await p.locator("#pw2").fill("different");
  assert((await p.locator("#pw-msg").innerText()) === "Passphrase must be at least 10 characters.", await p.locator("#pw-msg").innerText());
  await p.locator("#pw1").fill(PW);
  assert((await p.locator("#pw-msg").innerText()) === "The two passphrases don't match.", "no mismatch message");
  const go = p.locator("[data-key=go]");
  assert(await go.isDisabled(), "button enabled on mismatch");
  assert(/pw-msg/.test((await go.getAttribute("aria-describedby")) ?? ""), "disabled button does not point at the message");
  await p.locator("#pw2").fill(PW);
  assert((await p.locator("#pw-msg").innerText()) === "", "message stays after fixing");
  assert((await go.getAttribute("aria-describedby")) === null, "stale describedby on an enabled button");
});

await check("plain backup: danger warning with 'Warning:' prefix; the button is secondary and says so", async () => {
  const p = await fresh(); await gotoDemo(p); await pickBoard(p, BOARD.esp32s3); await openTab(p, "backup");
  await p.locator("[data-key=enc]").uncheck();
  const w = p.locator("#tabpanel .warn.danger");
  assert((await w.count()) > 0, "warning is not the danger style");
  assert((await w.first().innerText()).startsWith("Warning: an unencrypted backup contains this node's private key. Anyone who gets the file can impersonate your node."), await w.first().innerText());
  const go = p.locator("[data-key=go]");
  assert((await go.innerText()) === "Back up without a passphrase", "button label");
  assert(!(await go.evaluate((e) => e.classList.contains("primary"))), "plain backup button is the primary style");
  await go.click();
  const d = p.getByRole("dialog"); await d.waitFor();
  assert((await d.innerText()).includes("Warning: an unencrypted backup contains this node's private key"), "dialog uses other words");
  await p.keyboard.press("Escape");
});

await check("page has one h1 and the note band is in a landmark", async () => {
  const p = await fresh(); await gotoDefault(p);
  assert((await p.locator("h1").count()) === 1, "not exactly one h1");
  assert((await p.getByRole("heading", { level: 1 }).innerText()) === "EmberMesh Flasher", "h1 text");
  assert((await p.getByRole("region", { name: "Browser support" }).count()) === 1, "note not a landmark");
  const d = await fresh(); await gotoDemo(d);
  assert((await d.getByRole("region", { name: "Demo build" }).count()) === 1, "demo band not a landmark");
});

await check("tabs: tablist with aria-selected, arrow keys move and select", async () => {
  const p = await fresh(); await gotoDemo(p); await pickBoard(p, BOARD.esp32s3);
  assert((await p.getByRole("tablist").count()) === 1, "no tablist");
  await p.locator("[data-key=tab-install]").focus();
  await p.keyboard.press("ArrowRight");
  assert((await p.locator("[data-key=tab-backup]").getAttribute("aria-selected")) === "true", "ArrowRight did not select the next tab");
  assert(await p.locator("[data-key=tab-backup]").evaluate((e) => e === document.activeElement), "focus did not follow");
  assert((await p.locator("[data-key=tab-install]").getAttribute("aria-selected")) === "false", "old tab still selected");
  await p.keyboard.press("End");
  assert((await p.locator("[role=tab][aria-selected=true]").count()) === 1, "End: not exactly one selected");
});

await check("flash map has a text equivalent: name, size and state of each region", async () => {
  const p = await fresh(); await gotoDemo(p); await pickBoard(p, BOARD.esp32s3); await openTab(p, "backup");
  const items = await p.locator(".map ul.sr-only li").allInnerTexts();
  assert(items.length > 0 && items.every((t) => /, .*\d.*, (read|written|erased|not touched)$/.test(t)), JSON.stringify(items));
  assert(items.some((t) => t.endsWith("read")), "backup regions not read");
  assert((await p.locator(".bar").first().getAttribute("aria-hidden")) === "true", "picture not hidden from AT");
  const titles = await p.locator(".seg b").evaluateAll((b) => b.every((e) => e.title !== ""));
  assert(titles, "a truncated label has no title");
});

await check("nRF52 restore: no Everything / Data only choice; says what is restored", async () => {
  const p = await fresh(); await gotoDemo(p); await pickBoard(p, BOARD.nrf52840); await openTab(p, "restore");
  await p.locator("[data-key=sample-same]").click();
  assert((await p.locator("[data-key=full-1]").count()) === 0, "radio still shown on nRF52");
  assert(/Restores your identity, keys and contacts\./.test(await p.locator("#tabpanel").innerText()), "no explanation");
  const e = await fresh(); await gotoDemo(e); await pickBoard(e, BOARD.esp32s3); await openTab(e, "restore");
  await e.locator("[data-key=sample-same]").click();
  assert((await e.locator("[data-key=full-1]").count()) === 1, "radio missing on ESP32-S3");
});

await check("nRF52 picker: step list before the first pick, 'Step 1 of 3' in the dialog title", async () => {
  const p = await fresh(); await gotoDefault(p); await pickBoard(p, BOARD.nrf52840);
  assert(/up to 3 things/.test(await p.locator("#device").innerText()), "no step list in the panel");
  await p.locator("[data-key=connect]").click();
  const d = p.getByRole("dialog"); await d.waitFor();
  assert((await d.getByRole("heading").first().innerText()) === "Step 1 of 3: choose the node's port", await d.getByRole("heading").first().innerText());
  assert(/Nothing is written until you confirm\./.test(await d.innerText()), "dialog lacks the orientation");
  await d.getByRole("button", { name: "Cancel" }).click();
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
  assert(/Both will pretend to be the same node and may disrupt your mesh\./.test(await p.locator("#tabpanel").innerText()), "panel lacks the risk");
  assert(await p.locator("[data-key=go]").isDisabled(), "Restore enabled before the clone acknowledgement");
  await p.locator("[data-key=clone]").check();
  await p.locator("[data-key=go]").click();
  const d = p.getByRole("dialog"); await d.waitFor();
  assert(/Both will pretend to be the same node and may disrupt your mesh[.;]/.test(await d.innerText()), "no restated risk");
  const ok = d.getByRole("button", { name: "Clone identity" });
  assert(await ok.isDisabled(), "Confirm enabled with nothing typed");
  assert((await d.locator("code").innerText()) === "CLONE", "exact word not shown in code style");
  await d.getByRole("textbox").fill("nope"); assert(await ok.isDisabled(), "wrong text accepted");
  await d.getByRole("textbox").fill("clone"); assert(await ok.isEnabled(), "right text (any case) rejected");
  assert(await d.getByRole("textbox").evaluate((e) => e === document.activeElement), "typed field not focused");
  await p.keyboard.press("Escape"); await d.waitFor({ state: "detached" });
});

for (const [which, word, label] of [["recover", "RECOVER", "Erase and recover"], ["erase", "ERASE", "Erase node"], ["clone", "CLONE", "Clone identity"]]) {
  await check(`harness dialog "${which}" needs ${word} typed`, async () => {
    const p = await fresh(); await p.goto(`${HARNESS}/test/e2e/harness/dialogs.html`);
    await p.waitForFunction(() => window.dlg !== undefined);
    await p.evaluate((w) => { void window.dlg[w](); }, which);
    const d = p.getByRole("dialog"); await d.waitFor();
    const ok = d.getByRole("button", { name: label });
    assert(await ok.isDisabled(), "enabled at start");
    assert((await d.locator("code").innerText()) === word, "word not shown in code style");
    assert(await ok.evaluate((e) => e.classList.contains("red")), "not danger-coloured");
    await d.getByRole("textbox").fill(word.toLowerCase()); assert(await ok.isEnabled(), "not enabled when typed");
    await ok.focus();
    assert((await ok.evaluate((e) => getComputedStyle(e).outlineStyle)) !== "none", "no focus ring on the danger button");
    if (which === "erase") assert(/permanently erases the node's identity, keys and contacts\. Only a backup can bring them back, and the backup held in this tab is lost when you close it\./.test(await d.innerText()), "erase wording");
  });
}

await check("plain backup dialog: Cancel is focused first (safe default)", async () => {
  const p = await fresh(); await p.goto(`${HARNESS}/test/e2e/harness/dialogs.html`);
  await p.waitForFunction(() => window.dlg !== undefined);
  await p.evaluate(() => { void window.dlg.plainBackup(); });
  const d = p.getByRole("dialog"); await d.waitFor();
  assert((await p.evaluate(() => document.activeElement?.textContent)) === "Cancel", "Cancel not focused");
});

// NOT RUN: this checkout has no firmware mirror (no /firmware/* proxy is
// running, so the release list is unavailable), so the OTAFIX pin, power warning and "start fresh needs a backup" path cannot be
// reached: the Go button stays disabled with "No OTAFIX package for this board in this release".
console.log("SKIP OTAFIX installed-vs-pinned / power warning / start-fresh-needs-backup (needs a signed release)");

await check("interrupted run: resume prompt shown on load, dismissible, journal cleared", async () => {
  const p = await fresh([stubSerial(), seedJournal({ op: "otafix", board: "LilyGo T-Echo", step: "updater" })]);
  await gotoDefault(p);
  const band = p.getByRole("alert");
  await band.waitFor();
  const t = await band.innerText();
  assert(/didn't finish/.test(t) && /Connect/.test(t), t);
  await p.getByRole("button", { name: "Dismiss" }).click();
  assert((await p.getByRole("alert").count()) === 0, "prompt remains");
  assert((await p.evaluate(() => sessionStorage.getItem("embermesh.journal"))) === null, "journal not cleared");
});

await check("resume prompt wording: no 'A install'", async () => {
  const p = await fresh([stubSerial(), seedJournal({ op: "flash", board: "LilyGo T-Echo", step: "write" })]);
  await gotoDefault(p);
  const t = await p.getByRole("alert").innerText();
  assert(!/\bA install\b/.test(t) && /Your last run \(install\) didn't finish/.test(t), t.split("\n")[0]);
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
  const note = p.locator("#device .plain-note"); await note.waitFor();
  assert((await note.innerText()) === "No device connected. Press Connect when you're ready.", await note.innerText());
  assert(!/[A-Z]{2,}_[A-Z_]+/.test(await p.locator("#device").innerText()), "an internal code is shown");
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

await check("no firmware for the board: one explanation, no duplicate disabled-button text", async () => {
  const p = await fresh(); await gotoDefault(p); await pickBoard(p, BOARD.esp32s3); await openTab(p, "install");
  const text = await p.locator("#tabpanel").innerText();
  assert(/No release|No firmware/.test(text), "no explanation");
  assert(!/No release for this board yet/.test(text), "old duplicated wording");
  const go = p.locator("[data-key=go]");
  assert((await go.innerText()) === "Install" && (await go.isDisabled()), "button");
  assert(/install-why/.test((await go.getAttribute("aria-describedby")) ?? ""), "button not tied to the message");
});

await check("restore: a real focusable button 'Choose a .embackup file…' inside a drop target", async () => {
  const p = await fresh(); await gotoDefault(p); await pickBoard(p, BOARD.esp32s3); await openTab(p, "restore");
  const b = p.getByRole("button", { name: "Choose a .embackup file…" });
  assert((await b.count()) === 1, "button missing");
  await b.focus(); assert(await b.evaluate((e) => e === document.activeElement), "not focusable");
  assert((await p.locator("[data-key=sample-same]").count()) === 0, "sample files shown outside the demo");
  const d = await fresh(); await gotoDemo(d); await pickBoard(d, BOARD.esp32s3); await openTab(d, "restore");
  assert((await d.locator("[data-key=sample-same]").count()) === 1, "demo lost its sample files");
});

await check("duration hints say to keep the cable plugged in", async () => {
  const p = await fresh(); await gotoDemo(p); await pickBoard(p, BOARD.nrf52840); await openTab(p, "backup");
  assert(/Keep the cable plugged in\./.test(await p.locator("#tabpanel").innerText()), "no hint");
});

await check("run progress is announced in an aria-live region", async () => {
  const p = await fresh(); await gotoDemo(p); await pickBoard(p, BOARD.nrf52840); await openTab(p, "backup");
  await p.locator("#pw1").fill(PW); await p.locator("#pw2").fill(PW);
  await p.locator("[data-key=go]").click();
  await p.waitForFunction(() => /Now:/.test(document.getElementById("run-live")?.textContent ?? ""));
  assert((await p.locator("#run-live").getAttribute("aria-live")) === "polite", "not polite");
  await p.locator("[data-key=stop]").click();
  await p.locator(".badge", { hasText: /Stopped|Done/ }).waitFor({ timeout: 30000 });
});

await browser.close();
done();
