import { describe, expect, it } from "vitest";
import {
  bluetoothDfuText,
  doublePressText,
  drivePromptText,
  driveText,
  leaveBootloaderText,
  lowerFirst,
  nrfBoardHints,
  restartText,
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

describe("the boards of the next release", () => {
  it("names each one's drive and Bluetooth DFU name", () => {
    const of = (b: string) => [nrfBoardHints(b).bleName, driveText(b)];
    expect(of("seeed-t1000e")).toEqual(["T1KE_DFU", "a drive named T1000-E"]);
    expect(of("seeed-sensecap-solar")).toEqual(["SCAP_DFU", "a drive named SENSECAP or XIAO-BOOT"]);
    expect(of("heltec-t114")).toEqual(["T114_DFU", "a drive named HT-n5262"]);
    expect(of("seeed-wio-tracker-l1")).toEqual(["WTL1_DFU", "a drive named TRACKER L1"]);
    expect(of("rak-wismesh-tag")).toEqual(["RTAG_DFU", "a drive named RAK4631"]);
    expect(nrfBoardHints("rak4631").bleName).toBe("4631_DFU");
    expect(nrfBoardHints("rak-wismesh-tag").reset).toBe("the button on the Tag's back");
  });

  it("never tells a T1000-E user to press a reset button", () => {
    const b = "seeed-t1000e";
    expect(doublePressText(b)).toMatch(
      /^Press and hold the T1000-E's button, then quickly connect the charging cable twice,/,
    );
    expect(doublePressText(b)).toContain("several tries");
    const texts = [
      doublePressText(b),
      drivePromptText(b).title,
      drivePromptText(b).body,
      leaveBootloaderText(b),
      waitingInBootloaderText(b),
    ];
    for (const t of texts) expect(t).not.toMatch(/double-press|press (the )?reset/i);
    expect(leaveBootloaderText(b)).toContain("no reset button");
    expect(leaveBootloaderText(b)).toContain(
      "force a restart: unplug the cable, press and hold the T1000-E's button, then connect the cable again",
    );
    expect(leaveBootloaderText(b)).toContain("Back up on this page");
    expect(leaveBootloaderText(b)).not.toContain("Install firmware");
    expect(waitingInBootloaderText(b)).toContain("It has no reset button");
  });

  it("has a restart phrase only for a board without a reset button", () => {
    expect(restartText("seeed-t1000e")).toContain("unplugging alone may not restart it");
    expect(restartText("heltec-t114")).toBeNull();
    expect(restartText("unknown")).toBeNull();
  });

  it("names the button on the back of a WisMesh Tag", () => {
    expect(doublePressText("rak-wismesh-tag")).toContain(
      "Double-press the button on the Tag's back",
    );
  });

  it("keeps the reset wording for a board with a button", () => {
    expect(drivePromptText("heltec-t114").title).toBe(
      "Double-press reset to open the bootloader drive",
    );
    expect(leaveBootloaderText("heltec-t114")).toContain("Press the reset button of the");
  });
});
