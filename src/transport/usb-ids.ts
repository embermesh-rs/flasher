// USB identities the flasher matches on. One source comment per line.
// Facts here are what Web Serial's getInfo() can compare: vendor and product id only.
// Entries marked UNVERIFIED were not found in any source available offline; confirm
// them with `lsusb` (or chrome://device-log) on the real board before relying on them.
import { boardData } from "../catalog/board-data";
import type { UsbFilter } from "../wasm/types";

export interface UsbId {
  vid: number;
  pid: number;
}

export const USB_IDS = {
  // ESP32-S3 USB-Serial-JTAG (ROM download mode and the app's CDC alike); same ID in both,
  // so no re-enumeration to a new ID. Source: Espressif; fw-nrf/tools/tests/test_tools.py:429 "303a:1001".
  esp32s3UsbJtag: { vid: 0x303a, pid: 0x1001 },
  // Heltec WiFi LoRa 32 V3: a CP2102 USB-UART bridge (many other devices have it too).
  // Source: Silicon Labs CP210x default id; em-web's BoardInfo.usbIds for heltec-v3.
  cp2102: { vid: 0x10c4, pid: 0xea60 },
  // EmberMesh nRF52 app, repeater role. Source: embermesh-flasher/fw-nrf/src/chip/nrf52/wired.rs:24,56 (USB_VID 0x2FE3, PID 0x0004).
  nrfAppRepeater: { vid: 0x2fe3, pid: 0x0004 },
  // EmberMesh nRF52 app, companion/room/sensor/kiss/observer roles. Source: wired.rs:57-62 (PID 0x0006).
  nrfAppNode: { vid: 0x2fe3, pid: 0x0006 },
  // EmberMesh maint image. Source: embermesh-flasher/fw-nrf/src/maint.rs:51 (USB_PID 0x0008), VID from wired.rs:24.
  nrfMaint: { vid: 0x2fe3, pid: 0x0008 },
  // Seeed XIAO nRF52840 (non-Sense) UF2/DFU bootloader, both modes.
  // Source: Adafruit_nRF52_Bootloader src/boards/xiao_nrf52840_ble/board.h USB_DESC_VID 0x2886,
  // USB_DESC_UF2_PID 0x0044, USB_DESC_CDC_ONLY_PID 0x0044.
  xiaoBootloader: { vid: 0x2886, pid: 0x0044 },
  // Seeed XIAO nRF52840 Sense bootloader.
  // Source: Adafruit_nRF52_Bootloader src/boards/xiao_nrf52840_ble_sense/board.h USB_DESC_UF2_PID 0x0045,
  // USB_DESC_CDC_ONLY_PID 0x0045 (both modes).
  xiaoSenseBootloader: { vid: 0x2886, pid: 0x0045 },
  // LilyGo T-Echo bootloader, UF2 mode (drive and CDC).
  // Source: lyusupov/Adafruit_nRF52_Bootloader src/boards/lilygo_techo/board.h (0x239A, 0x0029); matches xtask/src/backup/nrf52/uf2.rs:384 0x239A_0029.
  techoBootloader: { vid: 0x239a, pid: 0x0029 },
  // LilyGo T-Echo bootloader, serial-only mode (CDC, no drive).
  // Source: same board.h, USB_DESC_CDC_ONLY_PID 0x002A.
  techoSerialOnly: { vid: 0x239a, pid: 0x002a },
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
  // RAK3401 with the OTAFIX bootloader, serial-only mode (CDC, no drive): what a 1200-baud touch
  // of an Arduino-core app (stock MeshCore, 239a:8029) gives.
  // Source: same board.h, USB_DESC_CDC_ONLY_PID 0x002A; the RAK4631 the same
  // (OTAFIX src/boards/wiscore_rak4631_board/board.h 0x0029 / 0x002A).
  rak3401OtafixSerialOnly: { vid: 0x239a, pid: 0x002a },
  // Seeed T1000-E bootloader, both modes.
  // Source: OTAFIX src/boards/t1000_e/board.h USB_DESC_VID 0x2886, UF2 and CDC_ONLY PID 0x0057.
  t1000eBootloader: { vid: 0x2886, pid: 0x0057 },
  // Seeed SenseCAP Solar Node P1 bootloader, both modes: the XIAO's id. Some units ship with the
  // plain XIAO bootloader.
  // Source: OTAFIX src/boards/sensecap_solar_p1/board.h (0x2886, 0x0044).
  solarBootloader: { vid: 0x2886, pid: 0x0044 },
  // Heltec T114 with the OTAFIX bootloader, both modes: the T1's and T096's id.
  // Source: OTAFIX src/boards/heltec_t114/board.h (0x239A, 0x0071).
  t114Bootloader: { vid: 0x239a, pid: 0x0071 },
  // Seeed Wio Tracker L1 bootloader, both modes.
  // Source: OTAFIX src/boards/wio_tracker_l1/board.h (0x2886, 0x1667).
  wioTrackerL1Bootloader: { vid: 0x2886, pid: 0x1667 },
  // RAK WisMesh Tag, UF2 mode. A factory Tag carries the RAK4631's bootloader, with the same ids.
  // Source: OTAFIX src/boards/wismesh_tag/board.h USB_DESC_UF2_PID 0x0029.
  wismeshTagBootloader: { vid: 0x239a, pid: 0x0029 },
  // RAK WisMesh Tag, serial-only mode. Source: same board.h, USB_DESC_CDC_ONLY_PID 0x002A.
  wismeshTagSerialOnly: { vid: 0x239a, pid: 0x002a },
} as const satisfies Record<string, UsbId>;

// Vendor-only fallbacks for boards whose stock bootloader PID is UNVERIFIED (Heltec T1/T096/T114
// HT-n5262 build ships only as a binary; RAK3401 vendor build not found). Their OTAFIX PIDs are
// known (above) and listed first. The Adafruit VID (Adafruit_nRF52_Bootloader boards/*/board.h
// USB_DESC_VID 0x239A) is shared by the bootloaders and by apps built on Adafruit's Arduino core
// (stock MeshCore, Meshtastic), so this filter alone does not make a port a bootloader: see
// `isAdafruitApp`.
const ADAFRUIT_VENDOR: SerialPortFilter = { usbVendorId: 0x239a };

/** Adafruit's USB vendor id. */
export const ADAFRUIT_VID = 0x239a;

/**
 * Whether a USB id is an app built on Adafruit's Arduino core: VID 0x239A with a PID of 0x8000 or
 * more. Adafruit gives each board a bootloader PID below 0x8000 and its Arduino app the same PID
 * with bit 15 set. Source: adafruit/Adafruit_nRF52_Arduino boards.txt, e.g. feather52840
 * pid.0=0x8029 (Arduino), pid.1=0x0029 (bootloader UF2), pid.2=0x002A (bootloader serial-only);
 * ledglasses_nrf52840 0x810D / 0x010D. Seen on the bench: a RAK running stock MeshCore, 239a:8029.
 *
 * Such an app answers the 1200-baud touch with the bootloader's serial-only DFU mode (CDC, no
 * drive): Adafruit_TinyUSB_Arduino src/arduino/ports/nrf/Adafruit_TinyUSB_nrf.cpp
 * TinyUSB_Port_EnterDFU() calls enterSerialDfu(), which resets with GPREGRET 0x4E
 * (Adafruit_nRF52_Arduino cores/nRF5/wiring.c DFU_MAGIC_SERIAL_ONLY_RESET); the bootloader then
 * starts USB without its mass-storage drive (OTAFIX tag 0.9.2-OTAFIX2.3-BP1.4 src/main.c,
 * serial_only_dfu, usb_init(serial_only_dfu)). Only a double press of reset gives the drive.
 */
export function isAdafruitApp(vid: number | undefined, pid: number | undefined): boolean {
  return vid === ADAFRUIT_VID && pid !== undefined && pid >= 0x8000;
}

/**
 * Whether the browser's chooser lists the port of an app on Adafruit's Arduino core (such as stock
 * MeshCore) for this board: only its vendor-only bootloader filter matches those.
 */
export function listsArduinoApps(usb: Pick<BoardUsb, "bootloader">): boolean {
  return usb.bootloader.some((x) => x.usbVendorId === ADAFRUIT_VID && x.usbProductId === undefined);
}

function f(id: UsbId): SerialPortFilter {
  return { usbVendorId: id.vid, usbProductId: id.pid };
}

export interface BoardUsb {
  /** Filters for the running app (what the 1200-baud touch is sent to). */
  app: SerialPortFilter[];
  /** Filters for the bootloader port after re-enumeration. */
  bootloader: SerialPortFilter[];
  /**
   * The bootloader ids that only ever mean its serial-only DFU mode (no UF2 drive): the board's
   * USB_DESC_CDC_ONLY_PID where it differs from USB_DESC_UF2_PID. Empty where the two are the
   * same (XIAO, Heltec OTAFIX): there the mode cannot be told from the id.
   */
  serialOnly: SerialPortFilter[];
  /** Filters for the maint image's port. */
  maint: SerialPortFilter[];
}

const NRF_APP = [f(USB_IDS.nrfAppRepeater), f(USB_IDS.nrfAppNode)];
const NRF_MAINT = [f(USB_IDS.nrfMaint)];
const ESP = [f(USB_IDS.esp32s3UsbJtag)];
const CP2102 = [f(USB_IDS.cp2102)];

/**
 * Keyed by the em-flashrules board names (and the xtask board names for nRF52).
 *
 * FROZEN FALLBACK, only for an em-web without `page` in `boards()`. Never add a board here: a new
 * board comes from em-web (embermesh em-web/src/board_page.rs). Delete the table once the vendored
 * em-web has pages.
 */
export const BOARD_USB: Readonly<Record<string, BoardUsb>> = {
  "xiao-esp32s3": { app: ESP, bootloader: ESP, serialOnly: [], maint: [] },
  rak3112: { app: ESP, bootloader: ESP, serialOnly: [], maint: [] },
  "lilygo-tdeck": { app: ESP, bootloader: ESP, serialOnly: [], maint: [] },
  "heltec-v3": { app: CP2102, bootloader: CP2102, serialOnly: [], maint: [] },
  "heltec-v4": { app: ESP, bootloader: ESP, serialOnly: [], maint: [] },
  "heltec-v4r8": { app: ESP, bootloader: ESP, serialOnly: [], maint: [] },
  "lilygo-tbeam-1w": { app: ESP, bootloader: ESP, serialOnly: [], maint: [] },
  "station-g2": { app: ESP, bootloader: ESP, serialOnly: [], maint: [] },
  "lilygo-tbeam-supreme": { app: ESP, bootloader: ESP, serialOnly: [], maint: [] },
  "xiao-nrf52840": {
    app: NRF_APP,
    bootloader: [f(USB_IDS.xiaoBootloader), f(USB_IDS.xiaoSenseBootloader)],
    serialOnly: [],
    maint: NRF_MAINT,
  },
  "lilygo-techo": {
    app: NRF_APP,
    bootloader: [f(USB_IDS.techoBootloader), f(USB_IDS.techoSerialOnly)],
    serialOnly: [f(USB_IDS.techoSerialOnly)],
    maint: NRF_MAINT,
  },
  "heltec-t1": {
    app: NRF_APP,
    bootloader: [f(USB_IDS.heltecOtafixBootloader), ADAFRUIT_VENDOR],
    serialOnly: [],
    maint: NRF_MAINT,
  },
  "heltec-t096": {
    app: NRF_APP,
    bootloader: [f(USB_IDS.heltecOtafixBootloader), ADAFRUIT_VENDOR],
    serialOnly: [],
    maint: NRF_MAINT,
  },
  "rak3401-1w": {
    app: NRF_APP,
    bootloader: [
      f(USB_IDS.rak3401OtafixBootloader),
      f(USB_IDS.rak3401OtafixSerialOnly),
      ADAFRUIT_VENDOR,
    ],
    serialOnly: [f(USB_IDS.rak3401OtafixSerialOnly)],
    maint: NRF_MAINT,
  },
  // The RAK4631 (WisBlock core) shares the RAK3401's bootloader identity.
  rak4631: {
    app: NRF_APP,
    bootloader: [
      f(USB_IDS.rak3401OtafixBootloader),
      f(USB_IDS.rak3401OtafixSerialOnly),
      ADAFRUIT_VENDOR,
    ],
    serialOnly: [f(USB_IDS.rak3401OtafixSerialOnly)],
    maint: NRF_MAINT,
  },
  // As on the XIAO, a stock app's own ids are not listed: only the bootloader's and EmberMesh's.
  "seeed-t1000e": {
    app: NRF_APP,
    bootloader: [f(USB_IDS.t1000eBootloader)],
    serialOnly: [],
    maint: NRF_MAINT,
  },
  "seeed-sensecap-solar": {
    app: NRF_APP,
    bootloader: [f(USB_IDS.solarBootloader)],
    serialOnly: [],
    maint: NRF_MAINT,
  },
  // The vendor fallback: MeshCore's board file also lists 239a:0029 and 239a:002a for the T114.
  "heltec-t114": {
    app: NRF_APP,
    bootloader: [f(USB_IDS.t114Bootloader), ADAFRUIT_VENDOR],
    serialOnly: [],
    maint: NRF_MAINT,
  },
  "seeed-wio-tracker-l1": {
    app: NRF_APP,
    bootloader: [f(USB_IDS.wioTrackerL1Bootloader)],
    serialOnly: [],
    maint: NRF_MAINT,
  },
  "rak-wismesh-tag": {
    app: NRF_APP,
    bootloader: [f(USB_IDS.wismeshTagBootloader), f(USB_IDS.wismeshTagSerialOnly), ADAFRUIT_VENDOR],
    serialOnly: [f(USB_IDS.wismeshTagSerialOnly)],
    maint: NRF_MAINT,
  },
};

function pageFilter({ vid, pid }: UsbFilter): SerialPortFilter {
  return pid === null ? { usbVendorId: vid } : { usbVendorId: vid, usbProductId: pid };
}

/** The USB filters of a board, or null if there are none for it. */
export function boardUsb(board: string): BoardUsb | null {
  const data = boardData(board);
  if (data.kind === "malformed") return null;
  if (data.kind === "page") {
    const { app, bootloader, serialOnly, maint } = data.page.ports;
    return {
      app: app.map(pageFilter),
      bootloader: bootloader.map(pageFilter),
      serialOnly: serialOnly.map(pageFilter),
      maint: maint.map(pageFilter),
    };
  }
  return Object.hasOwn(BOARD_USB, board) ? (BOARD_USB[board] ?? null) : null;
}

/** Whether a board's USB port is a CP2102 bridge; a board without ids (an older em-web) is. */
export function isCp2102(b: { usbIds?: readonly UsbId[] }): boolean {
  const { vid, pid } = USB_IDS.cp2102;
  return b.usbIds === undefined || b.usbIds.some((id) => id.vid === vid && id.pid === pid);
}
