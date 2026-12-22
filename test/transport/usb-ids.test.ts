import { describe, expect, it } from "vitest";
import { BOARD_USB, USB_IDS, isAdafruitApp } from "../../src/transport/usb-ids";

describe("Heltec boards' bootloader ids", () => {
  it("lists the OTAFIX id and the Adafruit vendor fallback for the T1 and the T096", () => {
    expect(USB_IDS.heltecOtafixBootloader).toEqual({ vid: 0x239a, pid: 0x0071 });
    for (const board of ["heltec-t1", "heltec-t096"]) {
      expect(BOARD_USB[board]?.bootloader, board).toEqual([
        { usbVendorId: 0x239a, usbProductId: 0x0071 },
        { usbVendorId: 0x239a },
      ]);
    }
  });
});

describe("Adafruit-VID ids", () => {
  it("calls 239a:80xx an app on Adafruit's Arduino core, and bootloader ids not", () => {
    expect(isAdafruitApp(0x239a, 0x8029)).toBe(true); // RAK running stock MeshCore
    expect(isAdafruitApp(0x239a, 0x810d)).toBe(true);
    expect(isAdafruitApp(0x239a, 0x0029)).toBe(false);
    expect(isAdafruitApp(0x239a, 0x002a)).toBe(false);
    expect(isAdafruitApp(0x239a, 0x7fff)).toBe(false);
    expect(isAdafruitApp(0x2886, 0x8044)).toBe(false); // another vendor
    expect(isAdafruitApp(0x239a, undefined)).toBe(false);
  });

  it("knows which bootloader ids are the serial-only mode, per board", () => {
    for (const board of ["rak3401-1w", "rak4631"]) {
      expect(BOARD_USB[board]?.serialOnly, board).toEqual([
        { usbVendorId: 0x239a, usbProductId: 0x002a },
      ]);
      expect(BOARD_USB[board]?.bootloader, board).toContainEqual({
        usbVendorId: 0x239a,
        usbProductId: 0x0029,
      });
    }
    expect(BOARD_USB["lilygo-techo"]?.serialOnly).toEqual([
      { usbVendorId: 0x239a, usbProductId: 0x002a },
    ]);
    // One id for both modes: the mode cannot be told from it.
    for (const board of ["xiao-nrf52840", "heltec-t1", "heltec-t096"]) {
      expect(BOARD_USB[board]?.serialOnly, board).toEqual([]);
    }
  });
});

describe("the boards of the next release", () => {
  const id = (usbVendorId: number, usbProductId?: number) =>
    usbProductId === undefined ? { usbVendorId } : { usbVendorId, usbProductId };
  it.each([
    ["seeed-t1000e", [id(0x2886, 0x0057)], []],
    ["seeed-sensecap-solar", [id(0x2886, 0x0044)], []],
    ["heltec-t114", [id(0x239a, 0x0071), id(0x239a)], []],
    ["seeed-wio-tracker-l1", [id(0x2886, 0x1667)], []],
    ["rak-wismesh-tag", [id(0x239a, 0x0029), id(0x239a, 0x002a), id(0x239a)], [id(0x239a, 0x002a)]],
  ])("%s: bootloader and serial-only ids", (board, bootloader, serialOnly) => {
    expect(BOARD_USB[board]?.bootloader).toEqual(bootloader);
    expect(BOARD_USB[board]?.serialOnly).toEqual(serialOnly);
    expect(BOARD_USB[board]?.app).toEqual(BOARD_USB["xiao-nrf52840"]?.app);
    expect(BOARD_USB[board]?.maint).toEqual(BOARD_USB["xiao-nrf52840"]?.maint);
  });
});
