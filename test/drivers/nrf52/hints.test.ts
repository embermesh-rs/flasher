import { describe, expect, it } from "vitest";
import {
  bluetoothDfuText,
  doublePressText,
  lowerFirst,
  nrfBoardHints,
} from "../../../src/drivers/nrf52/hints";

describe("nRF52 board hints", () => {
  it("names each board's reset control and OTAFIX Bluetooth DFU name", () => {
    expect(nrfBoardHints("heltec-t1")).toEqual({
      reset: "the T1's power button",
      bleName: "T1_DFU",
    });
    expect(nrfBoardHints("heltec-t096")).toEqual({
      reset: "the T096's reset button",
      bleName: "T096_DFU",
    });
    expect(nrfBoardHints("rak3401-1w").bleName).toBe("3401_DFU");
    expect(nrfBoardHints("xiao-nrf52840").reset).toContain("tiny reset button");
    expect(nrfBoardHints("lilygo-techo").bleName).toBe("LGTE_DFU");
  });

  it("falls back to generic words for a board it does not know (and not for inherited keys)", () => {
    expect(nrfBoardHints("unknown")).toEqual({ reset: "its reset button", bleName: null });
    expect(nrfBoardHints("toString")).toEqual({ reset: "its reset button", bleName: null });
    expect(bluetoothDfuText("unknown")).not.toContain("advertises");
  });

  it("says how fast to press, and that Bluetooth DFU mode is safe", () => {
    expect(doublePressText("rak3401-1w")).toBe(
      "Double-press the reset button on the WisBlock base board quickly (two presses within half a second)",
    );
    expect(bluetoothDfuText("heltec-t1")).toContain("(it advertises as T1_DFU)");
    expect(bluetoothDfuText("heltec-t1")).toContain("not broken");
    expect(lowerFirst("Double")).toBe("double");
    expect(lowerFirst("")).toBe("");
  });
});
