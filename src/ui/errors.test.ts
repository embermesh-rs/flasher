import { describe, expect, it } from "vitest";
import { BackupError } from "../backup/envelope";
import { DriverUnavailableError } from "../drivers";
import { DeviceError } from "../drivers/types";
import { OpError, stateAdvice } from "../ops/common";
import { ManifestError } from "../catalog/manifest";
import { ReleaseListError } from "../catalog/releases";
import { FsaError } from "../transport/fsa";
import { describeError, journalNotice, plain } from "./errors";
import { UserCancelledError } from "./userport";

const ESP = { name: "xiao-esp32s3", chip: "ESP32-S3" } as const;
const NRF = { name: "heltec-t1", chip: "nRF52840" } as const;

describe("describeError", () => {
  it("shows OpError text without its code, and keeps the code apart for the log", () => {
    expect(describeError(new OpError("E_NO_BACKUP", "Back up first."))).toEqual({
      kind: "failed",
      text: "Back up first.",
      code: "E_NO_BACKUP",
    });
  });
  it("never puts an internal code in the text", () => {
    const e = new DeviceError("ESP_IDENTIFY_FAILED", "untouched", "Identify: no answer.");
    const d = describeError(e, ESP);
    expect(d.text).not.toMatch(/ESP_IDENTIFY_FAILED|[A-Z]+_[A-Z_]+/);
    expect(d.code).toBe("ESP_IDENTIFY_FAILED");
    expect(plain("Not applied. (E_BOOTLOADER)")).toBe("Not applied.");
    expect(plain("Bootloader check: E_BOOT_INFO: bad file.")).toBe("Bootloader check: bad file.");
  });
  it("gives the release list and tools bundle codes a message for the user", () => {
    for (const code of ["E_RELEASES_FETCH", "E_RELEASES_FORMAT"] as const) {
      const d = describeError(new ReleaseListError(code, "internal detail"));
      expect(d).toMatchObject({ kind: "failed", code });
      expect(d.text).toContain("releases");
      expect(d.text).not.toMatch(/E_|internal/);
    }
    for (const code of ["E_TOOLS_FETCH", "E_TOOLS_FORMAT"] as const) {
      const d = describeError(new ManifestError(code, "internal detail"));
      expect(d).toMatchObject({ kind: "failed", code });
      expect(d.text).toContain("tools bundle");
      expect(d.text).not.toMatch(/E_|internal/);
    }
  });
  it("treats cancels as not failures and Stop as stopped", () => {
    expect(describeError(new OpError("E_CANCELLED", "Cancelled.")).kind).toBe("cancelled");
    expect(describeError(new UserCancelledError()).kind).toBe("cancelled");
    expect(describeError(new FsaError("E_CANCELLED", "x")).kind).toBe("cancelled");
    expect(describeError(new OpError("E_ABORTED", "Stopped at your request.")).kind).toBe(
      "stopped",
    );
  });
  it("treats a driver error caused by the user closing a dialog as a cancel", () => {
    const e = new DeviceError(
      "ESP_IDENTIFY_FAILED",
      "untouched",
      "Identify: Cancelled by the user",
      {
        cause: new UserCancelledError(),
      },
    );
    expect(describeError(e, ESP)).toEqual({ kind: "cancelled", text: "Cancelled.", code: null });
  });
  it("keeps the advice when the dialog was closed after the run had begun to write", () => {
    const msg = "Install: Cancelled by the user. Reconnect it and restore your backup.";
    const e = new DeviceError("INSTALL_FAILED", "in-bootloader", msg, {
      cause: new UserCancelledError(),
    });
    expect(describeError(e, null, true)).toEqual({
      kind: "stopped",
      text: msg,
      code: "INSTALL_FAILED",
    });
    // Nothing to add: the dialog itself is all there is.
    expect(describeError(new UserCancelledError(), null, true).kind).toBe("cancelled");
  });
  it("shows a stop with the board waiting in its bootloader, with the way back, as stopped", () => {
    const msg = "Stopped. The rak3401-1w is waiting in its bootloader; nothing was written to it.";
    const d = describeError(new DeviceError("WAITING_IN_BOOTLOADER", "in-bootloader", msg), NRF);
    expect(d).toEqual({ kind: "stopped", text: msg, code: "WAITING_IN_BOOTLOADER" });
  });
  it("keeps the advice an op already added to a DeviceError", () => {
    const msg = `Verify failed. ${stateAdvice("interrupted", ESP, null)}`;
    const d = describeError(new DeviceError("ESP_VERIFY_FAILED", "interrupted", msg), ESP);
    expect(d.text).toBe(msg);
  });
  it("adds state advice to a DeviceError only when asked", () => {
    const e = new DeviceError("SERIAL_LOST", "untouched", "The device went away.");
    expect(describeError(e).text).toBe("The device went away.");
    expect(describeError(e, ESP).text).toBe(
      `The device went away. ${stateAdvice("untouched", ESP, null)}`,
    );
  });
  it("names the way back that the board has after an interrupted write", () => {
    const e = new DeviceError("SERIAL_LOST", "interrupted", "The port was lost.");
    const nrf = describeError(e, NRF).text;
    expect(nrf).not.toContain("Recover");
    expect(nrf).toContain("Double-press the T1's power button quickly");
    expect(nrf).toContain("use Install to put firmware on it, or Restore with your backup file");
    expect(describeError(e, ESP).text).toContain("use Recover with your backup file");
  });
  it("names Finish bootloader update wherever a cut bootloader update left the node", () => {
    for (const state of ["interrupted", "in-maint", "in-bootloader"] as const) {
      expect(stateAdvice(state, NRF, "otafix")).toContain(
        'choose "Finish bootloader update" on the Bootloader tab',
      );
      expect(stateAdvice(state, NRF, "flash")).not.toContain("Finish bootloader update");
    }
  });
  it("hints at the passphrase for a failed decrypt", () => {
    expect(describeError(new BackupError("E_DECRYPT", "Could not decrypt.")).text).toMatch(
      /Check the passphrase/,
    );
  });
  it("shows the driver-unavailable message as is", () => {
    expect(describeError(new DriverUnavailableError("nRF52 support is coming.")).text).toBe(
      "nRF52 support is coming.",
    );
  });
  it("falls back for unknown values", () => {
    expect(describeError("boom").text).toBe("The run failed.");
    expect(describeError(new Error("plain")).text).toBe("plain");
  });
});

describe("journalNotice", () => {
  it("says what was interrupted and how to recover for a write", () => {
    const n = journalNotice({ op: "flash", board: "xiao-esp32s3", step: "install" });
    expect(n.title).toBe("Your last run (install) didn't finish");
    expect(n.title).not.toMatch(/\bA install\b/);
    expect(n.body).toMatch(/install on xiao-esp32s3/);
    expect(n.body).toMatch(/"install"/);
    expect(n.body).toMatch(/Recover/);
  });
  it("gives a board without a reset button its own way into the bootloader", () => {
    const n = journalNotice({ op: "flash", board: "seeed-t1000e", step: "install" });
    expect(n.body).toContain(
      "press and hold the T1000-E's button, then quickly connect the charging cable twice",
    );
    expect(n.body).not.toContain("nRF52840: double-press");
  });
  it("a bootloader update past the updater: Bluetooth DFU mode is safe, double-press, finish", () => {
    const n = journalNotice({ op: "otafix", board: "heltec-t1", step: "double-press reset" });
    expect(n.title).toBe("Your bootloader update didn't finish");
    expect(n.body).toContain("T1_DFU");
    expect(n.body).toContain("not broken");
    expect(n.body).toContain("Double-press the T1's power button quickly");
    expect(n.body).toContain("Finish bootloader update");
  });
  it("a bootloader update stopped before the updater is a plain notice", () => {
    const n = journalNotice({ op: "otafix", board: "heltec-t1", step: "backup" });
    expect(n.title).toBe("Your last run (bootloader update) didn't finish");
  });
  it("a paused bootloader update is a stop with its own text, not a cancel", () => {
    const d = describeError(new OpError("E_OTAFIX_PAUSED", "Stopped with the new bootloader."));
    expect(d).toEqual({
      kind: "stopped",
      text: "Stopped with the new bootloader.",
      code: "E_OTAFIX_PAUSED",
    });
  });
  it("a SoftDevice mismatch is refused in plain words, without the code", () => {
    const d = describeError(
      new OpError(
        "E_BOOTLOADER",
        "This board's SoftDevice (S140 version 6.1.1) doesn't match the OTAFIX build (S140 7.3.0); updating would leave it unbootable. (E_OTAFIX_SD)",
      ),
    );
    expect(d.kind).toBe("failed");
    expect(d.text).toBe(
      "This board's SoftDevice (S140 version 6.1.1) doesn't match the OTAFIX build (S140 7.3.0); updating would leave it unbootable.",
    );
  });
  it("says a backup changed nothing", () => {
    const n = journalNotice({ op: "backup", board: "x", step: "read" });
    expect(n.body).toMatch(/nothing on it was changed/);
  });
});

describe("journal notice for a GDFU run", () => {
  it("says LoRa for a stopped GDFU update, and to reinstall when the updater was not sent", () => {
    const stopped = journalNotice({ op: "otafix", board: "heltec-t1", step: "wipe", boot: "gdfu" });
    expect(stopped.body).toContain("over the LoRa radio");
    expect(stopped.body).not.toContain("Bluetooth");
    const unsent = journalNotice({
      op: "otafix",
      board: "heltec-t1",
      step: "updater",
      boot: "gdfu",
      unsent: true,
    });
    expect(unsent.body).toContain("Reinstall to change the radio band");
    expect(unsent.body).not.toContain("Finish bootloader update");
  });
});
