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

export interface NrfBoardHints {
  /** The reset control, as a noun phrase: "the RAK's reset button". */
  reset: string;
  /** The OTAFIX Bluetooth DFU advertising name, or null when unknown. */
  bleName: string | null;
}

const HINTS: Readonly<Record<string, NrfBoardHints>> = {
  // README table: Heltec T1 `T1_DFU`. Its reset is a double-click of the power button
  // (embermesh docs/flashing.md, "Double-tap"; this repo docs/using.md).
  "heltec-t1": { reset: "the T1's power button", bleName: "T1_DFU" },
  // README table: Heltec T096 `T096_DFU`. Its reset control is not confirmed, so the hint is generic.
  "heltec-t096": { reset: "the T096's reset button", bleName: "T096_DFU" },
  // README table: RAK 3401 `3401_DFU`. The reset button is on the WisBlock base board.
  "rak3401-1w": { reset: "the reset button on the WisBlock base board", bleName: "3401_DFU" },
  // README table: XIAO NRF52 BLE / SENSE `XIAO_DFU`. A tiny button next to the USB-C connector.
  "xiao-nrf52840": {
    reset: "the XIAO's tiny reset button beside the USB-C connector",
    bleName: "XIAO_DFU",
  },
  // README table: LILYGO T-Echo `LGTE_DFU`.
  "lilygo-techo": { reset: "the T-Echo's reset button", bleName: "LGTE_DFU" },
};

/** The board's hints; a generic text for a board not in the table. */
export function nrfBoardHints(board: string): NrfBoardHints {
  return Object.hasOwn(HINTS, board)
    ? (HINTS[board] ?? { reset: "its reset button", bleName: null })
    : { reset: "its reset button", bleName: null };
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

/** A sentence start used mid-sentence: "Double-press ..." to "double-press ...". */
export function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}
