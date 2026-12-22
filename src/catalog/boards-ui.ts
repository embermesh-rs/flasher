// What em-web does not know about a board: its name, maker and USB identity.
// Keyed by the em board name; a test requires an entry for every board `boards()` returns that is
// not withheld (policy.ts). Entries may be ahead of the vendored em-web.
import { boardUsb, type BoardUsb } from "../transport/usb-ids";
import type { Chip } from "../wasm/types";

export interface BoardUi {
  name: string;
  maker: string;
  chipLabel: string;
  chip: Chip;
  usb: BoardUsb;
}

const NO_USB: BoardUsb = { app: [], bootloader: [], serialOnly: [], maint: [] };

function usb(key: string): BoardUsb {
  return boardUsb(key) ?? NO_USB;
}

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
};

/** Display data of a board, or null for a name this table does not know. */
export function boardUi(name: string): BoardUi | null {
  return Object.hasOwn(BOARD_UI, name) ? (BOARD_UI[name] ?? null) : null;
}
