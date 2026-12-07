import { describe, expect, it } from "vitest";
import { BackupError } from "../backup/envelope";
import { DriverUnavailableError } from "../drivers";
import { DeviceError } from "../drivers/types";
import { OpError } from "../ops/common";
import { FsaError } from "../transport/fsa";
import { describeError, journalNotice, STATE_ADVICE } from "./errors";
import { UserCancelledError } from "./userport";

describe("describeError", () => {
  it("shows OpError text with its code", () => {
    expect(describeError(new OpError("E_NO_BACKUP", "Back up first."))).toEqual({
      kind: "failed",
      text: "Back up first. (E_NO_BACKUP)",
      code: "E_NO_BACKUP",
    });
  });
  it("treats cancels as not failures and Stop as stopped", () => {
    expect(describeError(new OpError("E_CANCELLED", "Cancelled.")).kind).toBe("cancelled");
    expect(describeError(new UserCancelledError()).kind).toBe("cancelled");
    expect(describeError(new FsaError("E_CANCELLED", "x")).kind).toBe("cancelled");
    expect(describeError(new OpError("E_ABORTED", "Stopped at your request.")).kind).toBe(
      "stopped",
    );
  });
  it("keeps the advice an op already added to a DeviceError", () => {
    const msg = `Verify failed. ${STATE_ADVICE.interrupted}`;
    const d = describeError(new DeviceError("ESP_VERIFY_FAILED", "interrupted", msg), true);
    expect(d.text).toBe(`${msg} (ESP_VERIFY_FAILED)`);
  });
  it("adds state advice to a DeviceError only when asked", () => {
    const e = new DeviceError("SERIAL_LOST", "untouched", "The device went away.");
    expect(describeError(e).text).toBe("The device went away. (SERIAL_LOST)");
    expect(describeError(e, true).text).toBe(
      `The device went away. ${STATE_ADVICE.untouched} (SERIAL_LOST)`,
    );
  });
  it("hints at the passphrase for a failed decrypt", () => {
    expect(describeError(new BackupError("E_DECRYPT", "Could not decrypt.")).text).toMatch(
      /Check the passphrase.*E_DECRYPT/,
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
    expect(n.title).toBe("A install on xiao-esp32s3 did not finish");
    expect(n.body).toMatch(/"install"/);
    expect(n.body).toMatch(/Recover/);
  });
  it("says a backup changed nothing", () => {
    const n = journalNotice({ op: "backup", board: "x", step: "read" });
    expect(n.body).toMatch(/nothing on it was changed/);
  });
});
