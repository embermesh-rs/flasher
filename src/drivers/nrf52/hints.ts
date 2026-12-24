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

import { boardData } from "../../catalog/board-data";
import type { BootKind } from "../../catalog/types";
import type { BootloaderHints } from "../../wasm/types";
import { boardLabel } from "../util";

export interface NrfBoardHints {
  /** The reset control, as a noun phrase: "the RAK's reset button". Null: the board has none. */
  reset: string | null;
  /**
   * For a board without a reset button: how to open its bootloader by hand, as an imperative
   * phrase that stands where "Double-press ..." does.
   */
  enter?: string;
  /**
   * For a board without a reset button: how to force a restart, as an imperative phrase. It also
   * gets a unit that is stuck in its bootloader to start its app.
   */
  restart?: string;
  /** The OTAFIX Bluetooth DFU advertising name, or null when unknown. */
  bleName: string | null;
  /** The bootloader drive's volume label (board.h UF2_VOLUME_LABEL), or null when unknown. */
  drive: string | null;
  /** The drive name of the board's stock (vendor) bootloader when it differs from `drive`. */
  stockDrive?: string;
  /** Extra sentences for when the page does not know the drive's Board-ID. */
  unknownIdNote?: string;
}

/**
 * FROZEN FALLBACK, only for an em-web without `page` in `boards()`. Never add a board here: a new
 * board comes from em-web (embermesh em-web/src/board_page.rs). Delete the table once the vendored
 * em-web has pages.
 */
export const HINTS: Readonly<Record<string, NrfBoardHints>> = {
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
  // README table: RAK 4631 `4631_DFU`.
  // Drive: OTAFIX src/boards/wiscore_rak4631_board/board.h "RAK4631".
  rak4631: {
    reset: "the reset button on the WisBlock base board",
    bleName: "4631_DFU",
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
  // README table: Seeed T1000e `T1KE_DFU`. No reset button. The flasher's 1200-baud touch is the
  // way in; the button often takes several tries (embermesh docs/flashing.md, "Seeed T1000-E").
  // The button sequence and the forced restart are Seeed's: wiki.seeedstudio.com/sensecap_t1000_e
  // and .../sensecap_t1000_e_meshcore. It has a battery, so unplugging may not restart it.
  // Drive: OTAFIX src/boards/t1000_e/board.h "T1000-E".
  "seeed-t1000e": {
    reset: null,
    enter:
      "Press and hold the T1000-E's button, then quickly connect the charging cable twice, until the green LED stays solid (this can take several tries; the drive takes 10 to 15 seconds to appear)",
    restart:
      "Unplug the cable, press and hold the T1000-E's button, then connect the cable again (it has a battery, so unplugging alone may not restart it)",
    bleName: "T1KE_DFU",
    drive: "T1000-E",
  },
  // README table: Seeed SenseCAP Solar Node P1 `SCAP_DFU`.
  // Drive: OTAFIX src/boards/sensecap_solar_p1/board.h "SENSECAP"; a unit shipped with the XIAO
  // bootloader shows "XIAO-BOOT".
  "seeed-sensecap-solar": {
    reset: "the Solar Node's reset button",
    bleName: "SCAP_DFU",
    drive: "SENSECAP",
    stockDrive: "XIAO-BOOT",
  },
  // README table: Heltec T114 `T114_DFU`. Drive: OTAFIX src/boards/heltec_t114/board.h "HT-n5262".
  "heltec-t114": { reset: "the T114's reset button", bleName: "T114_DFU", drive: "HT-n5262" },
  // README table: Seeed WioTracker L1 `WTL1_DFU`.
  // Drive: OTAFIX src/boards/wio_tracker_l1/board.h "TRACKER L1".
  "seeed-wio-tracker-l1": {
    reset: "the Wio Tracker's reset button",
    bleName: "WTL1_DFU",
    drive: "TRACKER L1",
  },
  // README table: RAK WisMesh Tag `RTAG_DFU`. A double press of the button on its back opens the
  // bootloader (the seller's page and a RAK forum thread, not RAK's own documentation).
  // Drive: OTAFIX src/boards/wismesh_tag/board.h "RAK4631" (the factory bootloader's too).
  "rak-wismesh-tag": {
    reset: "the button on the Tag's back",
    bleName: "RTAG_DFU",
    drive: "RAK4631",
  },
};

const GENERIC: NrfBoardHints = { reset: "its reset button", bleName: null, drive: null };

function pageHints(h: BootloaderHints): NrfBoardHints {
  return {
    reset: h.reset,
    // They stand in for a reset button, so they mean nothing on a board that has one.
    ...(h.reset !== null || h.enter === null ? {} : { enter: h.enter }),
    ...(h.reset !== null || h.restart === null ? {} : { restart: h.restart }),
    bleName: h.bleName,
    drive: h.drive,
    ...(h.stockDrive === null ? {} : { stockDrive: h.stockDrive }),
    ...(h.unknownIdNote === null ? {} : { unknownIdNote: h.unknownIdNote }),
  };
}

/** The board's hints; a generic text for a board without any. */
export function nrfBoardHints(board: string): NrfBoardHints {
  const data = boardData(board);
  if (data.kind === "malformed") return GENERIC;
  if (data.kind === "page") return data.page.hints === null ? GENERIC : pageHints(data.page.hints);
  return Object.hasOwn(HINTS, board) ? (HINTS[board] ?? GENERIC) : GENERIC;
}

/**
 * "Double-press the T1's power button quickly (two presses within half a second)", or the other
 * way in for a board without a reset button.
 */
export function doublePressText(board: string): string {
  const { reset, enter } = nrfBoardHints(board);
  if (reset === null) return enter ?? "Open its bootloader";
  return `Double-press ${reset} quickly (two presses within half a second)`;
}

/** How to force a restart of a board without a reset button; null for a board that has one. */
export function restartText(board: string): string | null {
  return nrfBoardHints(board).restart ?? null;
}

/** The dialog for a restart that gave a serial updater but no bootloader drive. */
export function drivePromptText(board: string): { title: string; body: string } {
  const none = nrfBoardHints(board).reset === null;
  return {
    title: none ? "Open the bootloader drive" : "Double-press reset to open the bootloader drive",
    body: `${none ? "Restarting this firmware" : "This firmware's reset"} only opens a serial updater, without the drive the flasher reads. ${doublePressText(board)}${none ? "" : " now"}; ${driveText(board)} will appear. Then continue.`,
  };
}

/** Said wherever the browser's port chooser is to give a tool's or a bootloader's port. */
export const UNPLUG_OTHERS_TEXT =
  "Unplug other nodes of the same kind first: the browser cannot tell them apart.";

/** The dialog that gets a board nothing was written to out of its bootloader. */
export function leaveBootloaderText(board: string): string {
  const name = boardLabel(board);
  const restart = restartText(board);
  return restart !== null
    ? `The ${name} is still in its bootloader, and it has no reset button. Nothing was written to it, so any app on it is intact. To start it, force a restart: ${lowerFirst(restart)}. Running Back up on this page also ends by starting the app again.`
    : `Press the reset button of the ${name} once (or unplug it and plug it back in) so it leaves its bootloader and starts its app. Nothing was written to it.`;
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
 * Which bootloader a drive's INFO_UF2.TXT version names. em-web gives the line's first words
 * ("UF2 Bootloader gdfu-2026.12.3-em1"), so any word may be GDFU's `gdfu-...`.
 */
export function bootKindOfVersion(version: string): BootKind {
  return version.split(/\s+/).some((w) => w.startsWith("gdfu-")) ? "gdfu" : "otafix";
}

/** What GDFU does not protect against. Said wherever GDFU is chosen or left waiting. */
export const GDFU_RISK_TEXT =
  "GDFU does not check who made an image. Anyone in radio range with a GDFU sender can install firmware while the node waits in GDFU, and that firmware could read the node's identity key.";

/**
 * `bluetoothDfuText` for either bootloader: with no app a GDFU node waits for an update over the
 * LoRa radio, not Bluetooth. `kind` left out: the page does not know which one the node has.
 */
export function noAppText(board: string, kind?: BootKind): string {
  if (kind === "otafix") return bluetoothDfuText(board);
  if (kind === "gdfu") {
    return `With the GDFU bootloader and no app, the node waits for an update over the LoRa radio and shows no drive or port on USB until you open its bootloader drive by hand. It is not broken. ${GDFU_RISK_TEXT} Finish the update soon.`;
  }
  const name = nrfBoardHints(board).bleName;
  return `With the OTAFIX or GDFU bootloader and no app, the node shows no drive or port on USB. OTAFIX waits in Bluetooth update mode${name === null ? "" : ` (it advertises as ${name})`}; GDFU waits for an update over the LoRa radio. It is not broken. ${GDFU_RISK_TEXT} With GDFU, finish the update soon.`;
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
  const { reset } = nrfBoardHints(board);
  const next =
    reset === null
      ? "It has no reset button: run the action again to go on from the bootloader."
      : `Press ${reset} once to return to its app.`;
  return `The ${boardLabel(board)} is waiting in its bootloader; nothing was written to it. ${next}`;
}

/** A sentence start used mid-sentence: "Double-press ..." to "double-press ...". */
export function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}
