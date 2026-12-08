// USB identities the flasher matches on. One source comment per line.
// Facts here are what Web Serial's getInfo() can compare: vendor and product id only.
// Entries marked UNVERIFIED were not found in any source available offline; confirm
// them with `lsusb` (or chrome://device-log) on the real board before relying on them.

export interface UsbId {
  vid: number;
  pid: number;
}

export const USB_IDS = {
  // ESP32-S3 USB-Serial-JTAG (ROM download mode and the app's CDC alike); same ID in both,
  // so no re-enumeration to a new ID. Source: Espressif; fw-nrf/tools/tests/test_tools.py:429 "303a:1001".
  esp32s3UsbJtag: { vid: 0x303a, pid: 0x1001 },
  // EmberMesh nRF52 app, repeater role. Source: embermesh-flasher/fw-nrf/src/chip/nrf52/wired.rs:24,56 (USB_VID 0x2FE3, PID 0x0004).
  nrfAppRepeater: { vid: 0x2fe3, pid: 0x0004 },
  // EmberMesh nRF52 app, companion/room/sensor/kiss/observer roles. Source: wired.rs:57-62 (PID 0x0006).
  nrfAppNode: { vid: 0x2fe3, pid: 0x0006 },
  // EmberMesh maint image. Source: embermesh-flasher/fw-nrf/src/maint.rs:51 (USB_PID 0x0008), VID from wired.rs:24.
  nrfMaint: { vid: 0x2fe3, pid: 0x0008 },
  // Seeed XIAO nRF52840 (non-Sense) UF2/DFU bootloader.
  // Source: Adafruit_nRF52_Bootloader src/boards/xiao_nrf52840_ble/board.h USB_DESC_VID 0x2886, USB_DESC_UF2_PID 0x0044.
  xiaoBootloader: { vid: 0x2886, pid: 0x0044 },
  // Seeed XIAO nRF52840 Sense bootloader.
  // Source: Adafruit_nRF52_Bootloader src/boards/xiao_nrf52840_ble_sense/board.h USB_DESC_UF2_PID 0x0045.
  xiaoSenseBootloader: { vid: 0x2886, pid: 0x0045 },
  // LilyGo T-Echo bootloader.
  // Source: lyusupov/Adafruit_nRF52_Bootloader src/boards/lilygo_techo/board.h (0x239A, 0x0029); matches xtask/src/backup/nrf52/uf2.rs:384 0x239A_0029.
  techoBootloader: { vid: 0x239a, pid: 0x0029 },
  // Heltec T1 and Heltec T096 with the OTAFIX bootloader (UF2 and CDC-only alike). Both boards
  // use this one id, so the USB id cannot tell them apart; the board the user picked does.
  // Source: oltaco/Adafruit_nRF52_Bootloader_OTAFIX tag 0.9.2-OTAFIX2.3-BP1.4
  // src/boards/heltec_t1/board.h and src/boards/heltec_t096/board.h, both:
  // USB_DESC_VID 0x239A, USB_DESC_UF2_PID 0x0071, USB_DESC_CDC_ONLY_PID 0x0071.
  // (T1 UF2_BOARD_ID "Heltec-T1"; T096 UF2_BOARD_ID "Heltec-T096-v1", volume "HeltecT096".)
  heltecOtafixBootloader: { vid: 0x239a, pid: 0x0071 },
  // RAK3401 with the OTAFIX bootloader, UF2 mode (drive and CDC).
  // Source: OTAFIX tag 0.9.2-OTAFIX2.3-BP1.4 src/boards/wiscore_rak3401/board.h USB_DESC_UF2_PID 0x0029.
  rak3401OtafixBootloader: { vid: 0x239a, pid: 0x0029 },
  // RAK3401 with the OTAFIX bootloader, serial-only mode.
  // Source: same board.h, USB_DESC_CDC_ONLY_PID 0x002A.
  rak3401OtafixSerialOnly: { vid: 0x239a, pid: 0x002a },
} as const satisfies Record<string, UsbId>;

// Vendor-only fallbacks for boards whose stock bootloader PID is UNVERIFIED (Heltec T1/T096/T114
// HT-n5262 build ships only as a binary; RAK3401 vendor build not found). Their OTAFIX PIDs are
// known (above) and listed first. Any 239a device is the Adafruit
// bootloader family (Adafruit USB VID; Adafruit_nRF52_Bootloader boards/*/board.h USB_DESC_VID 0x239A).
const ADAFRUIT_VENDOR: SerialPortFilter = { usbVendorId: 0x239a };

function f(id: UsbId): SerialPortFilter {
  return { usbVendorId: id.vid, usbProductId: id.pid };
}

export interface BoardUsb {
  /** Filters for the running app (what the 1200-baud touch is sent to). */
  app: SerialPortFilter[];
  /** Filters for the bootloader port after re-enumeration. */
  bootloader: SerialPortFilter[];
  /** Filters for the maint image's port. */
  maint: SerialPortFilter[];
}

const NRF_APP = [f(USB_IDS.nrfAppRepeater), f(USB_IDS.nrfAppNode)];
const NRF_MAINT = [f(USB_IDS.nrfMaint)];
const ESP = [f(USB_IDS.esp32s3UsbJtag)];

// Keyed by the em-flashrules board names (and the xtask board names for nRF52).
export const BOARD_USB: Readonly<Record<string, BoardUsb>> = {
  "xiao-esp32s3": { app: ESP, bootloader: ESP, maint: [] },
  rak3112: { app: ESP, bootloader: ESP, maint: [] },
  "xiao-nrf52840": {
    app: NRF_APP,
    bootloader: [f(USB_IDS.xiaoBootloader), f(USB_IDS.xiaoSenseBootloader)],
    maint: NRF_MAINT,
  },
  "lilygo-techo": { app: NRF_APP, bootloader: [f(USB_IDS.techoBootloader)], maint: NRF_MAINT },
  "heltec-t1": {
    app: NRF_APP,
    bootloader: [f(USB_IDS.heltecOtafixBootloader), ADAFRUIT_VENDOR],
    maint: NRF_MAINT,
  },
  "heltec-t096": {
    app: NRF_APP,
    bootloader: [f(USB_IDS.heltecOtafixBootloader), ADAFRUIT_VENDOR],
    maint: NRF_MAINT,
  },
  "rak3401-1w": {
    app: NRF_APP,
    bootloader: [
      f(USB_IDS.rak3401OtafixBootloader),
      f(USB_IDS.rak3401OtafixSerialOnly),
      ADAFRUIT_VENDOR,
    ],
    maint: NRF_MAINT,
  },
  // The RAK4631 (WisBlock core) shares the RAK3401's bootloader identity. Dev and test only: hidden.
  rak4631: {
    app: NRF_APP,
    bootloader: [
      f(USB_IDS.rak3401OtafixBootloader),
      f(USB_IDS.rak3401OtafixSerialOnly),
      ADAFRUIT_VENDOR,
    ],
    maint: NRF_MAINT,
  },
};

/** The USB filters of a board, or null if the board is not in the table. */
export function boardUsb(board: string): BoardUsb | null {
  return Object.hasOwn(BOARD_USB, board) ? (BOARD_USB[board] ?? null) : null;
}
