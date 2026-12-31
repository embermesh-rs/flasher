// What the site shows about a board: its name, maker and USB identity. From em-web's board pages
// (board-data.ts); the table below stands in for an em-web that has none.
import { BOARD_USB, boardUsb, type BoardUsb } from "../transport/usb-ids";
import type { Chip } from "../wasm/types";
import { boardData } from "./board-data";

export interface BoardUi {
  name: string;
  maker: string;
  chipLabel: string;
  chip: Chip;
  usb: BoardUsb;
  /** Other words people search this board by. */
  aliases?: string;
  /** ESP32-S3: boards it is easily taken for. Shown until its firmware says it is this board. */
  check?: string;
  /** The board has a power amplifier: what to do about the antenna. */
  antenna?: string;
  /** How to connect it, where that differs from other boards. */
  connect?: string;
  /** How to put it in download mode by hand: completes "Could not connect (..., then retry)". */
  downloadMode?: string;
  /** The board has a screen that EmberMesh does not drive yet: what to expect of it. */
  screen?: string;
}

const BOOT_RST = "hold BOOT, press and release RST, then release BOOT";
const PA_ANTENNA =
  "Attach an antenna before you power the board. It has a power amplifier, which can be damaged without one.";

const SCREEN_DARK =
  "EmberMesh does not support this board's screen yet, so it stays dark. That is not a fault.";
const SCREEN_STALE =
  "EmberMesh does not support this board's screen yet. It stays dark, or keeps an old picture until the board is fully powered off. That is not a fault.";

/**
 * The screen notes for an em-web whose pages have no `screen` field, or no pages at all. Once em-web
 * has the field it wins completely, null included, so a firmware release that adds screen support
 * removes the note without a flasher change.
 */
const SCREEN_FALLBACK: Readonly<Record<string, string>> = {
  "heltec-v3": SCREEN_DARK,
  "heltec-v4": SCREEN_DARK,
  "heltec-v4r8": SCREEN_DARK,
  "heltec-t114": SCREEN_DARK,
  "lilygo-tbeam-1w": SCREEN_STALE,
  "lilygo-tbeam-supreme": SCREEN_STALE,
  "station-g2": SCREEN_STALE,
  "seeed-wio-tracker-l1": SCREEN_STALE,
};

function screenFallback(name: string): string | null {
  return Object.hasOwn(SCREEN_FALLBACK, name) ? (SCREEN_FALLBACK[name] ?? null) : null;
}

const NO_USB: BoardUsb = { app: [], bootloader: [], serialOnly: [], maint: [] };

function usb(key: string): BoardUsb {
  return BOARD_USB[key] ?? NO_USB;
}

/**
 * FROZEN FALLBACK, only for an em-web without `page` in `boards()`. Never add a board here: a new
 * board comes from em-web (embermesh em-web/src/board_page.rs). Delete the table once the vendored
 * em-web has pages.
 */
export const BOARD_UI: Readonly<Record<string, BoardUi>> = {
  "xiao-nrf52840": {
    name: "Seeed XIAO nRF52840",
    maker: "Seeed",
    chip: "nRF52840",
    chipLabel: "nRF52840",
    usb: usb("xiao-nrf52840"),
  },
  "heltec-t1": {
    name: "Heltec Mesh Node T1",
    maker: "Heltec",
    chip: "nRF52840",
    chipLabel: "nRF52840",
    usb: usb("heltec-t1"),
  },
  "heltec-t096": {
    name: "Heltec Mesh Node T096",
    maker: "Heltec",
    chip: "nRF52840",
    chipLabel: "nRF52840",
    usb: usb("heltec-t096"),
  },
  "rak3401-1w": {
    name: "RAK3401 + RAK13302 1 W",
    maker: "RAKwireless",
    chip: "nRF52840",
    chipLabel: "nRF52840",
    usb: usb("rak3401-1w"),
  },
  rak4631: {
    name: "RAK4631 (WisBlock)",
    maker: "RAKwireless",
    chip: "nRF52840",
    chipLabel: "nRF52840",
    usb: usb("rak4631"),
  },
  "lilygo-techo": {
    name: "LilyGo T-Echo",
    maker: "LilyGo",
    chip: "nRF52840",
    chipLabel: "nRF52840",
    usb: usb("lilygo-techo"),
  },
  "seeed-t1000e": {
    name: "Seeed T1000-E",
    maker: "Seeed",
    chip: "nRF52840",
    chipLabel: "nRF52840",
    usb: usb("seeed-t1000e"),
  },
  "seeed-sensecap-solar": {
    name: "Seeed SenseCAP Solar Node P1",
    maker: "Seeed",
    chip: "nRF52840",
    chipLabel: "nRF52840",
    usb: usb("seeed-sensecap-solar"),
  },
  "heltec-t114": {
    name: "Heltec Mesh Node T114",
    maker: "Heltec",
    chip: "nRF52840",
    chipLabel: "nRF52840",
    usb: usb("heltec-t114"),
  },
  "seeed-wio-tracker-l1": {
    name: "Seeed Wio Tracker L1",
    maker: "Seeed",
    chip: "nRF52840",
    chipLabel: "nRF52840",
    usb: usb("seeed-wio-tracker-l1"),
  },
  "rak-wismesh-tag": {
    name: "RAK WisMesh Tag",
    maker: "RAKwireless",
    chip: "nRF52840",
    chipLabel: "nRF52840",
    usb: usb("rak-wismesh-tag"),
  },
  // nRF54L15 boards talk SWD over WebUSB, not Web Serial, so they have no serial filters; the probe
  // filter (2886:0066) is the driver's.
  "xiao-nrf54l15": {
    name: "Seeed XIAO nRF54L15",
    maker: "Seeed",
    chip: "nRF54L15",
    chipLabel: "nRF54L15",
    usb: NO_USB,
  },
  "ablabs-xiao-nrf54l15-lr2021": {
    name: "ABLabs LR2021 + XIAO nRF54L15",
    maker: "ABLabs",
    chip: "nRF54L15",
    chipLabel: "nRF54L15",
    usb: NO_USB,
  },
  "xiao-esp32s3": {
    name: "Seeed XIAO ESP32-S3",
    maker: "Seeed",
    chip: "ESP32-S3",
    chipLabel: "ESP32-S3",
    usb: usb("xiao-esp32s3"),
  },
  rak3112: {
    name: "RAK3112 (WisBlock)",
    maker: "RAKwireless",
    chip: "ESP32-S3",
    chipLabel: "ESP32-S3",
    usb: usb("rak3112"),
  },
  "lilygo-tdeck": {
    name: "LilyGo T-Deck",
    maker: "LilyGo",
    chip: "ESP32-S3",
    chipLabel: "ESP32-S3",
    usb: usb("lilygo-tdeck"),
  },
  "heltec-v3": {
    name: "Heltec WiFi LoRa 32 V3",
    maker: "Heltec",
    chip: "ESP32-S3",
    chipLabel: "ESP32-S3",
    usb: usb("heltec-v3"),
    aliases: "hv3 v3 cp2102",
    check:
      "A LilyGo T-Beam Supreme has the same chip, so the flasher cannot tell the two apart unless EmberMesh is on it. Make sure this is a Heltec V3, not a V4 either.",
    connect:
      "The V3 shows up in the browser's list as CP2102 USB to UART Bridge. If it is not there, install the CP210x driver from Silicon Labs (some Windows and macOS systems need it). Unplug other devices with the same name.",
  },
  "heltec-v4": {
    name: "Heltec WiFi LoRa 32 V4",
    maker: "Heltec",
    chip: "ESP32-S3",
    chipLabel: "ESP32-S3",
    usb: usb("heltec-v4"),
    aliases: "hv4 v4 v4.2 v4.3",
    check:
      "The V4 (2 MB PSRAM) and the V4-R8 (8 MB PSRAM) look alike but are wired differently: on the R8, GPIO33 to GPIO37 belong to its PSRAM. Make sure this is the V4, not the V4-R8.",
    antenna: PA_ANTENNA,
  },
  "heltec-v4r8": {
    name: "Heltec WiFi LoRa 32 V4-R8",
    maker: "Heltec",
    chip: "ESP32-S3",
    chipLabel: "ESP32-S3",
    usb: usb("heltec-v4r8"),
    aliases: "hv4r8 v4r8 v4 r8",
    check:
      "The V4-R8 (8 MB PSRAM) and the V4 (2 MB PSRAM) look alike but are wired differently: on the R8, GPIO33 to GPIO37 belong to its PSRAM. Make sure this is the V4-R8, not the V4.",
    antenna: PA_ANTENNA,
  },
  "lilygo-tbeam-1w": {
    name: "LilyGo T-Beam 1W",
    maker: "LilyGo",
    chip: "ESP32-S3",
    chipLabel: "ESP32-S3",
    usb: usb("lilygo-tbeam-1w"),
    aliases: "tbeam1w tbeam t-beam-1w",
    check:
      "The Heltec V4-R8, Station G2, T-Deck and RAK3112 have the same chip, flash and PSRAM, so the flasher cannot tell them apart unless EmberMesh is on them. Make sure this is a T-Beam 1W.",
    antenna: PA_ANTENNA,
    connect: `With other firmware on it, the board may not show up in the browser's list: ${BOOT_RST}. If it does not start after an action, press RST.`,
    downloadMode: BOOT_RST,
  },
  "station-g2": {
    name: "B&Q Station G2",
    maker: "B&Q Consulting",
    chip: "ESP32-S3",
    chipLabel: "ESP32-S3",
    usb: usb("station-g2"),
    aliases: "g2 bq unit engineering",
    check:
      "The Heltec V4-R8, T-Beam 1W, T-Deck and RAK3112 have the same chip, flash and PSRAM, so the flasher cannot tell them apart unless EmberMesh is on them. Make sure this is a Station G2.",
    antenna:
      "Attach an antenna before you power the board. Its power amplifier can be damaged without one: even set tx 7, where it starts, is about 27 dBm out.",
    connect:
      "If the board does not connect, hold BOOT, press RESET, then release BOOT. If it does not start after an action, press RESET.",
    downloadMode: "hold BOOT, press RESET, then release BOOT",
  },
  "lilygo-tbeam-supreme": {
    name: "LilyGo T-Beam Supreme (SX1262)",
    maker: "LilyGo",
    chip: "ESP32-S3",
    chipLabel: "ESP32-S3",
    usb: usb("lilygo-tbeam-supreme"),
    aliases: "tbeams3 tbeam s3 t-beam-supreme",
    check:
      "Only the version with the SX1262 radio is supported, not the LR1121. A Heltec V3 has the same chip, so the flasher cannot tell the two apart unless EmberMesh is on it. Make sure this is a T-Beam Supreme with an SX1262.",
    connect:
      "If the board does not connect, hold BOOT, press RESET, then release BOOT. If it does not start after an action, press RESET.",
    downloadMode: "hold BOOT, press RESET, then release BOOT",
  },
};

/** Display data of a board, or null when there is none (or em-web's is malformed). */
export function boardUi(name: string): BoardUi | null {
  const data = boardData(name);
  if (data.kind === "malformed") return null;
  if (data.kind === "page") {
    const { chip, page } = data;
    const screen = page.screen === undefined ? screenFallback(name) : page.screen;
    return {
      name: page.title,
      maker: page.maker,
      chip,
      chipLabel: chip,
      usb: boardUsb(name) ?? NO_USB,
      ...(page.aliases === "" ? {} : { aliases: page.aliases }),
      ...(page.check === null ? {} : { check: page.check }),
      ...(page.antenna === null ? {} : { antenna: page.antenna }),
      ...(page.connect === null ? {} : { connect: page.connect }),
      ...(page.downloadMode === null ? {} : { downloadMode: page.downloadMode }),
      ...(screen === null ? {} : { screen }),
    };
  }
  const ui = Object.hasOwn(BOARD_UI, name) ? (BOARD_UI[name] ?? null) : null;
  const screen = screenFallback(name);
  return ui === null || screen === null ? ui : { ...ui, screen };
}
