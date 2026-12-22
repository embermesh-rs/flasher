// Warnings for nRF52840 boards whose bootloader identity another board has too, so the bootloader
// drive cannot say which one is attached. A port of `shared_bootloader_warning` (embermesh
// em-backup/src/drive.rs), with the same conditions. A warning only: em-web makes the refusals.
import { emSharedWarning } from "../../catalog/board-data";
import type { BootInfo } from "../../wasm/types";
import { boardLabel } from "../util";
import { lowerFirst, nrfBoardHints, restartText } from "./hints";

// Ids are matched as whole words against Model and Board-ID together, in lower case.
const SOLAR_OWN = /(?<![a-z0-9])(nrf52840-seeedsensecapsolarp1-v1(?![a-z0-9_-])|solar)/;
const TAG_OWN = /(?<![a-z0-9])wismesh[- ]tag(?![a-z0-9_-])/;
const RAK4631_STOCK = /(?<![a-z0-9])wisblock-rak4631-board/;

/** What the person should check before going on with `board`, or null: em-web's answer, else ours. */
export function sharedBootloaderWarning(board: string, info: BootInfo): string | null {
  return (emSharedWarning() ?? portedSharedWarning)(board, info);
}

/**
 * FROZEN FALLBACK, only for an em-web that does not export `sharedBootloaderWarning`. Never add a
 * board here. Delete it, and the ids above, once the vendored em-web exports it.
 */
export function portedSharedWarning(board: string, info: BootInfo): string | null {
  const text = `${info.model} ${info.boardId}`.toLowerCase();
  switch (board) {
    case "seeed-wio-tracker-l1":
      return "The Wio Tracker L1 1W is a different product and is not supported. Its stock bootloader looks the same, so the flasher cannot tell them apart. Do not go on with an L1 1W: its radio power and RF switch are wired differently.";
    case "rak-wismesh-tag":
      return TAG_OWN.test(text)
        ? null
        : "This bootloader does not identify itself as a WisMesh Tag. A factory Tag has the RAK4631's bootloader, so the flasher cannot tell the two apart. Make sure the board you picked really is the one attached: a WisMesh Tag.";
    case "rak4631":
      return RAK4631_STOCK.test(text)
        ? "A factory RAK WisMesh Tag has this same bootloader, so the flasher cannot tell a RAK4631 from a Tag. Make sure the board you picked really is the one attached. Never install a RAK4631 image on a Tag."
        : null;
    case "xiao-nrf52840":
      return SOLAR_OWN.test(text)
        ? null
        : "A SenseCAP Solar Node P1 can have this same bootloader, and a XIAO image on a Solar Node drives the wrong pins. If a XIAO nRF52840 is what is attached, carry on.";
    case "seeed-sensecap-solar":
      return SOLAR_OWN.test(text)
        ? null
        : "This bootloader is the XIAO nRF52840's, so the flasher cannot tell which of the two is attached. Make sure the board you picked really is a SenseCAP Solar Node P1: its image on a XIAO drives the pin of the XIAO's button.";
    default:
      return null;
  }
}

/**
 * The paragraphs of an action's first confirm when em-web does not know the bootloader's Board-ID
 * (`cargo xtask` asks for --allow-unknown-bootloader then). `boardId` is text from the drive: show
 * it as text only. By this confirm the board is in its bootloader, so it says how to get out.
 * `maint`: the maint tool is in place of the board's app (an earlier run did not finish), so there
 * is no app to start and the data may be half written.
 */
export function unknownBootloaderText(board: string, boardId: string, maint = false): string {
  const { reset, unknownIdNote } = nrfBoardHints(board);
  const restart = restartText(board);
  const leave =
    restart === null
      ? `press ${reset ?? "reset"} once`
      : `force a restart, as it has no reset button: ${lowerFirst(restart)}`;
  const cancel = maint
    ? "Otherwise cancel: this run has written nothing yet. The board stays with the maintenance tool in place of its app, and its data may be incomplete until a restore finishes. To get it going again, finish the restore or put an app back."
    : `Otherwise cancel: nothing has been written. The board then stays in its bootloader; to start its app again, ${leave}.`;
  const text = `The page does not know this bootloader's Board-ID ("${boardId}"), so it cannot confirm which board is attached. Firmware for the wrong board can damage it or leave it not starting. Go on only if you are sure that this is a board of this model: ${boardLabel(board)}. ${cancel}`;
  return unknownIdNote === undefined ? text : `${text}\n\n${unknownIdNote}`;
}
