// Captures the UX review screenshots: 2 viewports x 2 colour schemes x every scenario below.
// Needs `vite preview` on FLASHER_URL (default :4173) and, for the dialog scenarios, the dev server
// on HARNESS_URL (default :5174). Output goes to SHOT_DIR. Usage: node test/e2e/screenshots.mjs [filter]
import {
  BOARD, THEMES, VIEWPORTS, gotoDefault, gotoDemo, launch, newPage, openTab, pickBoard, picker,
  removeSerial, seedJournal, shot, stubSerial, OUT,
} from "./lib.mjs";

const HARNESS = process.env.HARNESS_URL ?? "http://localhost:5174";
const filter = process.argv[2] ?? "";
const PW = "correct horse battery";

const fillPw = async (page, a, b) => {
  await page.locator("#pw1").fill(a);
  await page.locator("#pw2").fill(b);
};
const demoBoard = async (page, board, tabId) => {
  await gotoDemo(page);
  await pickBoard(page, board);
  if (tabId) await openTab(page, tabId);
};
const harness = async (page, which, { typed } = {}) => {
  await page.goto(`${HARNESS}/test/e2e/harness/dialogs.html`);
  await page.waitForFunction(() => window.dlg !== undefined);
  await page.evaluate((w) => { void window.dlg[w](); }, which);
  await page.getByRole("dialog").waitFor();
  if (typed !== undefined) await page.getByRole("dialog").getByRole("textbox").fill(typed);
};

/** Opens an encrypted backup file in the question about unverified data. */
const openEncrypted = async (page) => {
  await page.addInitScript("delete window.showOpenFilePicker;"); // the plain file input instead
  await harness(page, "dataFinish");
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Open the backup file" }).click();
  const buffer = Buffer.concat([Buffer.from("EMBK"), Buffer.alloc(60)]);
  await (await chooser).setFiles({ name: "node.embackup", mimeType: "application/octet-stream", buffer });
  await page.getByLabel("Its passphrase").waitFor();
};

/** name -> { opts for newPage, run(page) } */
const SCENES = {
  "landing-no-device": { init: [stubSerial()], run: gotoDefault },
  "picker-search-xiao": { init: [stubSerial()], run: async (p) => { await gotoDefault(p); await picker(p).fill("xiao"); } },
  "picker-search-chip-nrf54": { init: [stubSerial()], run: async (p) => { await gotoDefault(p); await picker(p).fill("nrf54"); } },
  "picker-search-maker-rak": { init: [stubSerial()], run: async (p) => { await gotoDefault(p); await picker(p).fill("rak"); } },
  "picker-search-no-match": { init: [stubSerial()], run: async (p) => { await gotoDefault(p); await picker(p).fill("zzz"); } },
  "picker-hide-untested": { init: [stubSerial()], run: async (p) => { await gotoDefault(p); await p.locator("#hide-untested").check(); } },
  "picker-keyboard-focus": { init: [stubSerial()], run: async (p) => {
    await gotoDefault(p); await picker(p).focus(); await p.keyboard.press("Tab"); await p.keyboard.press("Tab");
  } },
  "board-esp32s3": { run: (p) => demoBoard(p, BOARD.esp32s3) },
  "board-nrf52840": { run: (p) => demoBoard(p, BOARD.nrf52840) },
  "board-nrf54l15": { run: (p) => demoBoard(p, BOARD.nrf54l15) },
  "tab-install": { run: (p) => demoBoard(p, BOARD.esp32s3, "install") },
  "tab-backup": { run: (p) => demoBoard(p, BOARD.esp32s3, "backup") },
  "tab-backup-plain-warning": { run: async (p) => { await demoBoard(p, BOARD.esp32s3, "backup"); await p.locator("[data-key=enc]").uncheck(); } },
  "tab-restore": { run: (p) => demoBoard(p, BOARD.esp32s3, "restore") },
  "tab-restore-other-node-file": { run: async (p) => { await demoBoard(p, BOARD.esp32s3, "restore"); await p.locator("[data-key=sample-other]").click(); } },
  "tab-restore-other-node-file-acked": { run: async (p) => { await demoBoard(p, BOARD.esp32s3, "restore"); await p.locator("[data-key=sample-other]").click(); await p.locator("[data-key=clone]").check(); } },
  "tab-erase": { run: (p) => demoBoard(p, BOARD.esp32s3, "erase") },
  "tab-erase-typed-partial": { run: async (p) => { await demoBoard(p, BOARD.esp32s3, "erase"); await p.locator("[data-key=conf]").fill("55"); } },
  "tab-recover": { run: (p) => demoBoard(p, BOARD.esp32s3, "recover") },
  "tab-bootloader": { run: (p) => demoBoard(p, BOARD.techo, "bootloader") },
  "tab-bootloader-nrf52840": { run: (p) => demoBoard(p, BOARD.nrf52840, "bootloader") },
  "passphrase-error-mismatch": { run: async (p) => { await demoBoard(p, BOARD.esp32s3, "backup"); await fillPw(p, PW, PW + "x"); await p.locator("#pw2").blur(); } },
  "passphrase-error-too-short": { run: async (p) => { await demoBoard(p, BOARD.esp32s3, "backup"); await fillPw(p, "short", "short"); await p.locator("#pw2").blur(); } },
  "passphrase-valid": { run: async (p) => { await demoBoard(p, BOARD.esp32s3, "backup"); await fillPw(p, PW, PW); } },
  "run-in-progress": { run: async (p) => {
    await demoBoard(p, BOARD.nrf52840, "backup"); await fillPw(p, PW, PW);
    await p.locator("[data-key=go]").click();
    await p.locator("[role=progressbar]").and(p.locator("[aria-valuenow]:not([aria-valuenow='0'])")).waitFor();
    await p.locator(".steps li").nth(2).waitFor();
  } },
  "run-done": { run: async (p) => {
    await demoBoard(p, BOARD.nrf52840, "backup"); await fillPw(p, PW, PW);
    await p.locator("[data-key=go]").click();
    await p.locator(".badge", { hasText: "Done" }).waitFor({ timeout: 30000 });
  } },
  "dialog-demo-clone-identity-typed": { run: async (p) => {
    await demoBoard(p, BOARD.esp32s3, "restore"); await p.locator("[data-key=sample-other]").click();
    await p.locator("[data-key=clone]").check();
    await p.locator("[data-key=go]").click(); await p.getByRole("dialog").waitFor();
  } },
  "dialog-demo-clone-identity-typed-focus": { run: async (p) => {
    await demoBoard(p, BOARD.esp32s3, "restore"); await p.locator("[data-key=sample-other]").click();
    await p.locator("[data-key=clone]").check();
    await p.locator("[data-key=go]").click(); await p.getByRole("dialog").waitFor();
    await p.keyboard.press("Tab"); await p.keyboard.press("Tab");
  } },
  "dialog-plain-backup-warning": { harness: true, run: (p) => harness(p, "plainBackup") },
  "dialog-plain-start-fresh": { harness: true, run: (p) => harness(p, "startFresh") },
  "dialog-plain-usb-power": { harness: true, run: (p) => harness(p, "power") },
  "dialog-typed-clone-empty": { harness: true, run: (p) => harness(p, "clone") },
  "dialog-typed-clone-matched": { harness: true, run: (p) => harness(p, "clone", { typed: "clone" }) },
  "dialog-typed-recover": { harness: true, run: (p) => harness(p, "recover") },
  "dialog-typed-erase": { harness: true, run: (p) => harness(p, "erase") },
  "dialog-data-finish": { harness: true, run: (p) => harness(p, "dataFinish") },
  "dialog-data-update": { harness: true, run: (p) => harness(p, "dataUpdate") },
  "dialog-data-install": { harness: true, run: (p) => harness(p, "dataInstall") },
  "dialog-data-not-seen-running": { harness: true, run: (p) => harness(p, "dataNotSeenRunning") },
  "dialog-data-wrong-file": { harness: true, run: (p) => harness(p, "dataWrongFile") },
  "dialog-data-passphrase": { harness: true, run: openEncrypted },
  "dialog-data-file-unverified-restore": { harness: true, run: (p) => harness(p, "fileUnverifiedRestore") },
  "dialog-data-file-unverified-finish": { harness: true, run: (p) => harness(p, "fileUnverifiedFinish") },
  "dialog-data-file-not-seen-running": { harness: true, run: (p) => harness(p, "fileNotSeenRunning") },
  "dialog-data-right-node": { harness: true, run: (p) => harness(p, "rightNode") },
  "dialog-data-file-lacks-finish": { harness: true, run: (p) => harness(p, "fileLacksFinish") },
  "dialog-data-file-lacks-restore": { harness: true, run: (p) => harness(p, "fileLacksRestore") },
  "dialog-data-save-unverified": { harness: true, run: (p) => harness(p, "saveUnverified") },
  "dialog-keyboard-focus-ring": { harness: true, run: async (p) => {
    await harness(p, "plainBackup"); await p.keyboard.press("Tab");
  } },
  "error-port-dialog-no-port-chosen": { init: [stubSerial("cancel")], run: async (p) => {
    await gotoDefault(p); await pickBoard(p, BOARD.esp32s3);
    await p.locator("[data-key=connect]").click();
    await p.getByRole("button", { name: "Choose port" }).click();
    await p.getByRole("dialog").getByRole("alert").filter({ hasText: /\S/ }).waitFor();
  } },
  "error-port-dialog-browser-refused": { init: [stubSerial("denied")], run: async (p) => {
    await gotoDefault(p); await pickBoard(p, BOARD.esp32s3);
    await p.locator("[data-key=connect]").click();
    await p.getByRole("button", { name: "Choose port" }).click();
    await p.getByRole("dialog").getByRole("alert").filter({ hasText: /\S/ }).waitFor();
  } },
  "error-run-log-stopped": { run: async (p) => {
    await demoBoard(p, BOARD.nrf52840, "erase");
    await p.locator("[data-key=wipe-lfs]").check();
    await p.locator("[data-key=conf]").fill("55B1");
    await p.locator("[data-key=go]").click();
    const d = p.getByRole("dialog"); await d.waitFor();
    await d.getByRole("textbox").fill("erase");
    await d.getByRole("button", { name: "Erase node" }).click();
    await p.locator("[data-key=stop]").click();
    await p.locator(".badge", { hasText: /Stopped|Done/ }).waitFor({ timeout: 30000 });
  } },
  "nrf52-connect-step-1": { init: [stubSerial()], run: async (p) => {
    await gotoDefault(p); await pickBoard(p, BOARD.nrf52840);
    await p.locator("[data-key=connect]").click(); await p.getByRole("dialog").waitFor();
  } },
  "nrf52-panel-step-list": { init: [stubSerial()], run: async (p) => { await gotoDefault(p); await pickBoard(p, BOARD.nrf52840); } },
  "connect-cancelled-note": { init: [stubSerial()], run: async (p) => {
    await gotoDefault(p); await pickBoard(p, BOARD.esp32s3);
    await p.locator("[data-key=connect]").click();
    await p.getByRole("button", { name: "Cancel" }).click();
    await p.locator("#device .plain-note").waitFor();
  } },
  "tab-restore-nrf52": { run: async (p) => { await demoBoard(p, BOARD.nrf52840, "restore"); await p.locator("[data-key=sample-same]").click(); } },
  "tab-restore-esp-parsed": { run: async (p) => { await demoBoard(p, BOARD.esp32s3, "restore"); await p.locator("[data-key=sample-same]").click(); } },
  "dialog-demo-erase-typed": { run: async (p) => {
    await demoBoard(p, BOARD.nrf52840, "erase"); await p.locator("[data-key=wipe-lfs]").check();
    await p.locator("[data-key=conf]").fill("55b1"); await p.locator("[data-key=go]").click(); await p.getByRole("dialog").waitFor();
  } },
  "resume-prompt": { init: [stubSerial(), seedJournal({ op: "otafix", board: "LilyGo T-Echo", step: "updater" })], run: gotoDefault },
  "resume-prompt-backup-readonly": { init: [stubSerial(), seedJournal({ op: "backup", board: "Seeed XIAO ESP32-S3", step: "read pass 1" })], run: gotoDefault },
  "unsupported-browser": { init: [removeSerial], run: async (p) => { await p.goto(`${process.env.FLASHER_URL ?? "http://localhost:4173"}/`); await p.getByRole("heading", { level: 1 }).waitFor(); } },
};

const browser = await launch();
const written = [];
for (const theme of THEMES) {
  for (const vp of Object.keys(VIEWPORTS)) {
    for (const [name, sc] of Object.entries(SCENES)) {
      if (!name.includes(filter)) continue;
      const page = await newPage(browser, { vp, theme, init: sc.init ?? [] });
      try {
        await sc.run(page);
        await page.waitForTimeout(0);
        written.push(await shot(page, `${theme}-${vp}-${name}`));
      } catch (e) {
        console.log(`SCENE FAILED ${theme}-${vp}-${name}: ${String(e.message).split("\n")[0]}`);
      } finally {
        await page.context().close();
      }
    }
  }
}
await browser.close();
console.log(`${written.length} screenshots in ${OUT}`);
