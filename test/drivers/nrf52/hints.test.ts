import { describe, expect, it } from "vitest";
import {
  bluetoothDfuText,
  doublePressText,
  driveText,
  lowerFirst,
  nrfBoardHints,
  waitingInBootloaderText,
} from "../../../src/drivers/nrf52/hints";

describe("nRF52 board hints", () => {
  it("names each board's reset control and OTAFIX Bluetooth DFU name", () => {
    expect(nrfBoardHints("heltec-t1")).toEqual({
      reset: "the T1's power button",
      bleName: "T1_DFU",
      drive: "HeltecT1",
    });
    expect(nrfBoardHints("heltec-t096")).toEqual({
      reset: "the T096's reset button",
      bleName: "T096_DFU",
      drive: "HeltecT096",
    });
    expect(nrfBoardHints("rak3401-1w").bleName).toBe("3401_DFU");
    expect(nrfBoardHints("xiao-nrf52840").reset).toContain("tiny reset button");
    expect(nrfBoardHints("lilygo-techo").bleName).toBe("LGTE_DFU");
  });

  it("falls back to generic words for a board it does not know (and not for inherited keys)", () => {
    const generic = { reset: "its reset button", bleName: null, drive: null };
    expect(nrfBoardHints("unknown")).toEqual(generic);
    expect(nrfBoardHints("toString")).toEqual(generic);
    expect(driveText("unknown")).toBe("its bootloader drive");
    expect(bluetoothDfuText("unknown")).not.toContain("advertises");
  });

  it("says how fast to press, and that Bluetooth DFU mode is safe", () => {
    expect(doublePressText("rak3401-1w")).toBe(
      "Double-press the reset button on the WisBlock base board quickly (two presses within half a second)",
    );
    expect(bluetoothDfuText("heltec-t1")).toContain("(it advertises as T1_DFU)");
    expect(bluetoothDfuText("heltec-t1")).toContain("not broken");
    expect(driveText("rak3401-1w")).toBe("a drive named RAK3401 or RAK4631");
    expect(driveText("rak4631")).toBe("a drive named RAK4631");
    expect(waitingInBootloaderText("rak3401-1w")).toContain(
      "Press the reset button on the WisBlock base board once to return to its app.",
    );
    expect(lowerFirst("Double")).toBe("double");
    expect(lowerFirst("")).toBe("");
  });
});
