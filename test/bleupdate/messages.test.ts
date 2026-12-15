// Wording the design fixed (phase5-design.md, "UX wording fixes"), pinned so it does not drift.
import { describe, expect, it } from "vitest";
import {
  BLOCK_TEXT,
  FILE_PROBLEM_TEXT,
  IDLE_NOTE_TEXT,
  LOCAL_FAILURE_TEXT,
  REASON_TEXT,
  hashGroups,
  isBlockReason,
  mmss,
  wrongDeviceText,
} from "../../src/bleupdate/messages";

describe("wording", () => {
  it("PIN text is the design's, and says the T-Deck must pair again", () => {
    expect(BLOCK_TEXT.pin_default.body).toBe(
      "Bluetooth updates need a PIN of your own. On the T-Deck open Settings, Bluetooth, PIN, set a new 6-digit PIN, and restart the T-Deck. Then remove ('forget') the T-Deck in this computer's or phone's Bluetooth settings and choose it again here; you will be asked for the new PIN. Devices paired while the PIN was 123456 must pair again.",
    );
  });
  it("locked text is the design's and never says to wait", () => {
    expect(BLOCK_TEXT.locked.body).toBe(
      "Bluetooth updates are locked after too many failed or discarded updates. On the T-Deck, open Firmware update and select Bluetooth upload to allow them again.",
    );
    const all = [
      ...Object.values(REASON_TEXT),
      ...Object.values(BLOCK_TEXT).flatMap((b) => [b.body, b.alert, b.title]),
    ];
    for (const t of all) expect(t).not.toMatch(/wait a few minutes/i);
  });
  it("pin_restart says to restart the T-Deck", () => {
    expect(BLOCK_TEXT.pin_restart.body).toMatch(/^Restart the T-Deck to use the new PIN\./);
  });
  it("covers every reason the device can send with a sentence and no internal code", () => {
    for (const t of Object.values(REASON_TEXT)) {
      expect(t.length).toBeGreaterThan(5);
      expect(t).not.toMatch(/code \d|0x|E_[A-Z]/);
    }
    for (const t of [
      ...Object.values(LOCAL_FAILURE_TEXT),
      ...Object.values(FILE_PROBLEM_TEXT),
      ...Object.values(IDLE_NOTE_TEXT),
    ]) {
      expect(t).not.toMatch(/code \d|0x|E_[A-Z]/);
    }
  });
  it("knows which reasons are 'fix it first'", () => {
    for (const r of [
      "pin_default",
      "pin_restart",
      "not_trusted",
      "not_bonded",
      "locked",
    ] as const) {
      expect(isBlockReason(r)).toBe(true);
    }
    for (const r of ["busy", "flash", "declined", "timeout"] as const)
      expect(isBlockReason(r)).toBe(false);
  });
  it("quotes device strings through q()", () => {
    const t = wrongDeviceText("no_service", "<script>alert(1)</script>\u0007");
    expect(t).toContain("“<script>alert(1)</script>?”");
    expect(wrongDeviceText("board", "x".repeat(99))).toContain("x".repeat(40) + "”");
  });
  it("formats the countdown and the hash", () => {
    expect(mmss(112)).toBe("1:52");
    expect(mmss(0)).toBe("0:00");
    expect(mmss(-4)).toBe("0:00");
    expect(hashGroups("a1b2c3d4e5")).toEqual(["a1b2", "c3d4", "e5"]);
  });
});
