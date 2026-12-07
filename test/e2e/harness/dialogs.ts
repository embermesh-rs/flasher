// Dev-server-only harness: opens the app's real dialogs (src/ui/userport.ts) with the strings the
// operations use (copied from src/ops/*.ts), so every confirm variant can be captured, including
// ones the demo build cannot reach. Not part of the production bundle.
import "../../../src/ui/styles.css";
import { createUserPort } from "../../../src/ui/userport";
import { PLAINTEXT_WARNING } from "../../../src/backup/archive";

const ui = createUserPort();
(window as unknown as Record<string, unknown>)["dlg"] = {
  plainBackup: () =>
    ui.confirm({
      title: "Save without a passphrase?",
      body: `${PLAINTEXT_WARNING}\n\nThe file is named PLAINTEXT. Keep it somewhere private.`,
    }),
  startFresh: () =>
    ui.confirm({
      title: "Erase contacts and identity",
      body: "This install also erases the node's keys and contacts. Your session backup is the only copy.",
    }),
  clone: () =>
    ui.confirm({
      title: "Copy another node's identity",
      body: "This backup is from device 9F2C41D07A3E55B1. Restoring it onto 3C:84:27:C1:9A:10 makes two nodes with the same identity; run only one of them. Type CLONE to continue.",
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
      body: "This permanently erases bonds, lfs from the device. Only the backup held in this tab can bring it back.",
      typed: "ERASE",
    }),
  power: () =>
    ui.confirm({
      title: "Keep it on USB power",
      body: "The bootloader is about to be replaced. Keep the LilyGo T-Echo plugged into USB and do not unplug it until this finishes: power lost while the bootloader is written needs an SWD probe to recover.",
    }),
};
