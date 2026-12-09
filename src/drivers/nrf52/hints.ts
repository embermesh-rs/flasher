// What a person sees and presses on each nRF52840 board, for the texts that ask them to bring the
// bootloader back. Shared by the driver, the OTAFIX operation and the page.
//
// The OTAFIX bootloader (2.0 and later) starts in Bluetooth OTA DFU mode when there is no valid
// app: no UF2 drive and no serial port, only a BLE advertisement under a board-specific name. A
// double reset (two presses of reset within 0.5 s) asks for the UF2 drive and serial port instead.
// Sources: github.com/oltaco/Adafruit_nRF52_Bootloader_OTAFIX, tag 0.9.2-OTAFIX2.3-BP1.4:
// src/main.c check_dfu_mode() (`_ota_dfu = true` when there is no valid app and no explicit
// UF2/serial/double-reset request; DFU_DBL_RESET_DELAY 500 ms) and README.md ("Device does not
// appear as a USB drive or serial port"; the "BLE advertising names" table).

import { boardLabel } from "../util";

export interface NrfBoardHints {
  /** The reset control, as a noun phrase: "the RAK's reset button". */
  reset: string;
  /** The OTAFIX Bluetooth DFU advertising name, or null when unknown. */
  bleName: string | null;
  /** The bootloader drive's volume label (board.h UF2_VOLUME_LABEL), or null when unknown. */
  drive: string | null;
  /** The drive name of the board's stock (vendor) bootloader when it differs from `drive`. */
  stockDrive?: string;
}

const HINTS: Readonly<Record<string, NrfBoardHints>> = {
  // Drive names are each bootloader's board.h UF2_VOLUME_LABEL.
  // README table: Heltec T1 `T1_DFU`. Its reset is a double-click of the power button
  // (embermesh docs/flashing.md, "Double-tap"; this repo docs/using.md).
  // Drive: OTAFIX src/boards/heltec_t1/board.h "HeltecT1".
  "heltec-t1": { reset: "the T1's power button", bleName: "T1_DFU", drive: "HeltecT1" },
  // README table: Heltec T096 `T096_DFU`. Its reset control is not confirmed, so the hint is generic.
  // Drive: OTAFIX src/boards/heltec_t096/board.h "HeltecT096".
  "heltec-t096": { reset: "the T096's reset button", bleName: "T096_DFU", drive: "HeltecT096" },
  // README table: RAK 3401 `3401_DFU`. The reset button is on the WisBlock base board.
  // Drive: OTAFIX src/boards/wiscore_rak3401/board.h "RAK3401". RAK's stock bootloader 0.4.3
  // (Board-ID WisBlock-RAK4631-Board) names its drive "RAK4631" (seen on a new RAK3401 bench unit).
  "rak3401-1w": {
    reset: "the reset button on the WisBlock base board",
    bleName: "3401_DFU",
    drive: "RAK3401",
    stockDrive: "RAK4631",
  },
  // Dev and test only. Drive: OTAFIX src/boards/wiscore_rak4631_board/board.h "RAK4631".
  rak4631: {
    reset: "the reset button on the WisBlock base board",
    bleName: null,
    drive: "RAK4631",
  },
  // README table: XIAO NRF52 BLE / SENSE `XIAO_DFU`. A tiny button next to the USB-C connector.
  // Drive: Adafruit_nRF52_Bootloader src/boards/xiao_nrf52840_ble/board.h "XIAO-BOOT" (the
  // Sense build's is "XIAO-SENSE").
  "xiao-nrf52840": {
    reset: "the XIAO's tiny reset button beside the USB-C connector",
    bleName: "XIAO_DFU",
    drive: "XIAO-BOOT",
  },
  // README table: LILYGO T-Echo `LGTE_DFU`.
  // Drive: lyusupov/Adafruit_nRF52_Bootloader src/boards/lilygo_techo/board.h "TECHOBOOT".
  "lilygo-techo": { reset: "the T-Echo's reset button", bleName: "LGTE_DFU", drive: "TECHOBOOT" },
};

const GENERIC: NrfBoardHints = { reset: "its reset button", bleName: null, drive: null };

/** The board's hints; a generic text for a board not in the table. */
export function nrfBoardHints(board: string): NrfBoardHints {
  return Object.hasOwn(HINTS, board) ? (HINTS[board] ?? GENERIC) : GENERIC;
}

/** "Double-press the T1's power button quickly (two presses within half a second)". */
export function doublePressText(board: string): string {
  return `Double-press ${nrfBoardHints(board).reset} quickly (two presses within half a second)`;
}

/**
 * Why a node may show nothing on USB: with the OTAFIX bootloader and no app it waits in Bluetooth
 * update mode. That is safe, not broken.
 */
export function bluetoothDfuText(board: string): string {
  const name = nrfBoardHints(board).bleName;
  return `With the OTAFIX bootloader and no app, the node waits in Bluetooth update mode${name === null ? "" : ` (it advertises as ${name})`} and shows no drive or port on USB. That is safe: it is not broken.`;
}

/**
 * "a drive named RAK3401 or RAK4631" (OTAFIX's name, then the stock bootloader's), "a drive named
 * T1", or "its bootloader drive" when the name is not known.
 */
export function driveText(board: string): string {
  const { drive, stockDrive } = nrfBoardHints(board);
  if (drive === null) return "its bootloader drive";
  return stockDrive === undefined
    ? `a drive named ${drive}`
    : `a drive named ${drive} or ${stockDrive}`;
}

/**
 * The code of the driver's error for a run that stopped (a dialog closed) before any write, with
 * the board left in its bootloader. Here, not in the driver, so the page can know it without
 * loading the driver.
 */
export const WAITING_IN_BOOTLOADER = "WAITING_IN_BOOTLOADER";

/**
 * The board left waiting in its bootloader by a run that stopped before writing. One press of
 * reset starts the app again: with a valid app and no DFU request the Adafruit bootloader boots
 * it after its 500 ms double-reset window (OTAFIX tag 0.9.2-OTAFIX2.3-BP1.4 src/main.c,
 * check_dfu_mode(): dfu_start stays false and `if (dfu_start || !valid_app)` is skipped); xtask
 * says the same ("press reset to start its app", backup/nrf52/mod.rs flash_foreign).
 */
export function waitingInBootloaderText(board: string): string {
  return `The ${boardLabel(board)} is waiting in its bootloader; nothing was written to it. Press ${nrfBoardHints(board).reset} once to return to its app.`;
}

/** A sentence start used mid-sentence: "Double-press ..." to "double-press ...". */
export function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}
