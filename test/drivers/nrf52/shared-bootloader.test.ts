import { describe, expect, it } from "vitest";
import {
  sharedBootloaderWarning,
  unknownBootloaderText,
} from "../../../src/drivers/nrf52/shared-bootloader";
import type { BootInfo } from "../../../src/wasm/types";

function info(model: string, boardId: string): BootInfo {
  return { version: "UF2 Bootloader 0.9.2", model, boardId, softdevice: null };
}
const XIAO = info("Seeed XIAO nRF52840", "nRF52840-SeeedXiao-v1");
const SOLAR = info("Seeed Solar Node P1", "nRF52840-SeeedSenseCAPSolarP1-v1");
const RAK_STOCK = info("WisBlock RAK4631", "WisBlock-RAK4631-Board");
const RAK_OTAFIX = info("RAK4631", "RAK4631-R");
const TAG = info("WisMesh Tag", "WisMesh-Tag");
const BLANK = info("", "");

const warns = (board: string, i: BootInfo): boolean => sharedBootloaderWarning(board, i) !== null;

describe("sharedBootloaderWarning", () => {
  it("always warns for the Wio Tracker L1 (the 1W reports the same)", () => {
    for (const i of [info("Seeed TRACKER L1", "TRACKER L1"), XIAO, BLANK]) {
      expect(sharedBootloaderWarning("seeed-wio-tracker-l1", i)).toContain("1W");
    }
  });

  it("warns for the WisMesh Tag unless the drive shows its own id", () => {
    for (const i of [RAK_STOCK, RAK_OTAFIX, BLANK, info("", "WisMesh-Tag-2")]) {
      expect(warns("rak-wismesh-tag", i), i.boardId).toBe(true);
    }
    for (const i of [TAG, info("", "WisMesh-Tag"), info("WisMesh Tag", "")]) {
      expect(warns("rak-wismesh-tag", i), i.boardId).toBe(false);
    }
  });

  it("warns for the RAK4631 only when the drive shows the factory identity", () => {
    expect(sharedBootloaderWarning("rak4631", RAK_STOCK)).toContain("WisMesh Tag");
    for (const i of [RAK_OTAFIX, TAG, BLANK]) expect(warns("rak4631", i), i.boardId).toBe(false);
  });

  it("warns for the XIAO and the Solar Node unless the drive shows the Solar's own id", () => {
    for (const board of ["xiao-nrf52840", "seeed-sensecap-solar"]) {
      expect(warns(board, XIAO), board).toBe(true);
      expect(warns(board, BLANK), board).toBe(true);
      expect(warns(board, SOLAR), board).toBe(false);
      expect(warns(board, info("", "nRF52840-SeeedSenseCAPSolarP1-v1")), board).toBe(false);
      expect(warns(board, info("Seeed Solar Node P1", "")), board).toBe(false);
    }
  });

  it("says nothing for any other board", () => {
    for (const board of ["rak3401-1w", "heltec-t1", "heltec-t114", "seeed-t1000e", "nope"]) {
      for (const i of [XIAO, RAK_STOCK, BLANK]) expect(warns(board, i), board).toBe(false);
    }
  });

  it("is in browser words", () => {
    const boards = ["xiao-nrf52840", "seeed-sensecap-solar", "rak4631", "rak-wismesh-tag"];
    for (const board of [...boards, "seeed-wio-tracker-l1"]) {
      expect(sharedBootloaderWarning(board, RAK_STOCK) ?? "").not.toContain("--serial");
    }
  });
});

describe("the unknown Board-ID text", () => {
  it("quotes the id and names the board", () => {
    const t = unknownBootloaderText("heltec-t114", "<b>x</b>");
    expect(t).toContain('Board-ID ("<b>x</b>")');
    expect(t).toContain("a board of this model: Heltec Mesh Node T114.");
    expect(t).not.toContain("Elecrow");
  });

  it("with the maint tool in place of the app, says the data may be incomplete", () => {
    for (const board of ["heltec-t1", "seeed-t1000e"]) {
      const t = unknownBootloaderText(board, "x", true);
      expect(t).toContain('Board-ID ("x")');
      expect(t).toContain("Otherwise cancel: this run has written nothing yet.");
      expect(t).toContain("stays with the maintenance tool in place of its app");
      expect(t).toContain("may be incomplete until a restore finishes");
      expect(t).toContain("finish the restore or put an app back.");
      expect(t).not.toContain("nothing has been written");
      expect(t).not.toMatch(/start its app again|press|restart/i);
    }
  });

  it("says once how to leave the bootloader after a cancel", () => {
    const button = unknownBootloaderText("heltec-t1", "x");
    expect(button).toContain(
      "Otherwise cancel: nothing has been written. The board then stays in its bootloader; to start its app again, press the T1's power button once.",
    );
    const none = unknownBootloaderText("seeed-t1000e", "x");
    expect(none).toContain(
      "to start its app again, force a restart, as it has no reset button: unplug the cable, press and hold the T1000-E's button, then connect the cable again",
    );
    for (const t of [button, none]) {
      expect(t.match(/bootloader;/g)).toHaveLength(1);
      expect(t.match(/written/g)).toHaveLength(1);
      expect(t).not.toContain("..");
    }
  });
});
