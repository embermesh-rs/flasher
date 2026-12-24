// Dev-server-only harness: opens the app's real dialogs (src/ui/userport.ts) with the strings the
// operations use (copied from src/ops/*.ts), so every confirm variant can be captured, including
// ones the demo build cannot reach. Not part of the production bundle.
import "../../../src/ui/styles.css";
import { createUserPort } from "../../../src/ui/userport";
import { PLAIN_BACKUP_WARNING, type ParsedBackup } from "../../../src/backup/archive";
import type { NoProof } from "../../../src/drivers/nrf52/app-proof";
import type { DeviceDriver, RunCtx } from "../../../src/drivers/types";
import { askForData, checkFile, type DataStep } from "../../../src/ops/unproven";

const ui = createUserPort();

// The questions about unverified data are the operations' own (src/ops/unproven.ts), on a board
// that is only a name and a list of files.
const nrf = {
  board: {
    name: "Seeed XIAO nRF52840",
    chip: "nRF52840",
    app: { addr: 0x27000, len: 0xad000 },
    backupFiles: [{ name: "app.bin" }, { name: "ext.bin" }, { name: "bond.bin" }, { name: "lfs.bin" }],
  },
} as unknown as DeviceDriver;
const ctx = { ui, log: () => undefined, progress: () => undefined } as unknown as RunCtx;
const nodeAsk = (why: NoProof, step: Exclude<DataStep, "restore">, name?: string) =>
  askForData(
    nrf,
    { step, why: { proven: false, why, ...(name === undefined ? {} : { name }) }, deviceId: null },
    ctx,
  );
const fileAsk = (
  name: string,
  files: string[],
  step: DataStep,
  why: NoProof | null,
  source = "",
) =>
  checkFile(
    nrf,
    {
      meta: { source, device: null, files },
      files: new Map(files.map((f) => [f, new Uint8Array(16)])),
    } as unknown as ParsedBackup,
    name,
    { step, why: why === null ? null : { proven: false, why }, deviceId: null },
    ctx,
  );
const UNVERIFIED_FILE = "UNVERIFIED-xiao_nrf52840-1a2b3c-20260101T120000Z.embackup";
(window as unknown as Record<string, unknown>)["dlg"] = {
  plainBackup: () =>
    ui.confirm({
      title: "Save without a passphrase?",
      body: `${PLAIN_BACKUP_WARNING}\n\nThe file is named PLAINTEXT. Keep it somewhere private.`,
    }),
  startFresh: () =>
    ui.confirm({
      title: "Erase contacts and identity",
      body: "This install also erases the node's keys and contacts. Your session backup is the only copy.",
    }),
  clone: () =>
    ui.confirm({
      title: "Copy another node's identity",
      body: "This backup is from device 9F2C41D07A3E55B1. Restoring it onto 3C:84:27:C1:9A:10 makes two nodes with the same identity. Both will pretend to be the same node and may disrupt your mesh; run only one of them. You confirmed this when you ticked the box. Type CLONE to continue.",
      typed: "CLONE",
    }),
  recover: () =>
    ui.confirm({
      title: "Erase the whole chip?",
      body: "Everything on the chip is erased, then the backup is written. What is on the device now is not saved first. Type RECOVER to continue.",
      typed: "RECOVER",
    }),
  erase: () =>
    ui.confirm({
      title: "Erase now?",
      body: "This permanently erases the node's identity, keys and contacts. Only a backup can bring them back, and the backup held in this tab is lost when you close it.",
      typed: "ERASE",
    }),
  power: () =>
    ui.confirm({
      title: "Keep it on USB power",
      body: "The bootloader is about to be replaced. Keep the LilyGo T-Echo plugged into USB and do not unplug it until this finishes: power lost while the bootloader is written needs an SWD probe to recover.",
    }),
  dataFinish: () => nodeAsk("wipe", "finish"),
  dataUpdate: () => nodeAsk("cut-off", "update"),
  dataInstall: () => nodeAsk("blank", "install"),
  dataNotSeenRunning: () => nodeAsk("not-seen-running", "install", "MeshCore"),
  dataWrongFile: () =>
    ui.chooseData({
      title: "Is the node's data complete?",
      body: "The node holds the maintenance tool in place of its app. An earlier run may have stopped before all of its data was back.\n\nThis wipes the node to finish the update. If you go on, only what the node holds now goes back. Anything missing there is lost.\n\nBest: open the backup file you opened for the bootloader update. If you opened none, open the one that the update had you save. An older file of this node also works, but may lack newer contacts. If you have no such file, go on.",
      open: "Open the backup file",
      goOn: "Go on with what is on the node",
      error: "That backup file is from another node. Open one of this node.",
    }),
  fileUnverifiedRestore: () => fileAsk(UNVERIFIED_FILE, ["lfs.bin"], "restore", null),
  fileUnverifiedFinish: () => fileAsk(UNVERIFIED_FILE, ["lfs.bin"], "finish", "wipe"),
  fileNotSeenRunning: () =>
    fileAsk(UNVERIFIED_FILE, ["lfs.bin"], "restore", null, "unverified=not-seen-running; test"),
  rightNode: () =>
    ui.confirm({
      title: "Is this the right node?",
      body: "The page could not check that the drive you opened belongs to the node on this port. Another node's app would make unfinished data look complete.\n\nUnplug other nodes of the same kind first: the browser cannot tell them apart.",
      action: "Only this node is attached",
      cancel: "Send no app",
    }),
  fileLacksFinish: () => fileAsk("node.embackup", ["ext.bin", "lfs.bin"], "finish", "wipe"),
  fileLacksRestore: () => fileAsk("node.embackup", ["ext.bin", "lfs.bin"], "restore", "wipe"),
  saveUnverified: () =>
    ui.instruct({
      title: "Save the backup file",
      body: `Choose where to keep ${UNVERIFIED_FILE}. It is unverified: the page can't tell whether the node's data is complete, so the file may hold only a part of it. Keep any backup file you saved earlier.`,
      action: "Save file…",
    }),
};
