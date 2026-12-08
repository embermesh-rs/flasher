import { describe, expect, it } from "vitest";
import { BOARD_USB, USB_IDS } from "../../src/transport/usb-ids";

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
