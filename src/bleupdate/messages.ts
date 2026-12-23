// User-visible wording for the update page. Plain strings and pure functions, so the wording is
// in one place and tests can pin it. Wording rules (UX doc): say "T-Deck", say what happened and
// what to do, never show internal codes. Device and file strings go through `q()` by the caller.
import { q, type Newer, type ReasonName, type Trust } from "./protocol";

/** Failure reasons that mean "this computer cannot update the T-Deck yet"; they have their own card. */
export type BlockReason = "pin_default" | "pin_restart" | "not_trusted" | "not_bonded" | "locked";

const BLOCKS: readonly ReasonName[] = [
  "pin_default",
  "pin_restart",
  "not_trusted",
  "not_bonded",
  "locked",
];

export function isBlockReason(r: ReasonName): r is BlockReason {
  return BLOCKS.includes(r);
}

export interface BlockText {
  title: string;
  body: string;
  /** The alert line (short; the card itself takes focus and carries the detail). */
  alert: string;
}

export const BLOCK_TEXT: Record<BlockReason, BlockText> = {
  pin_default: {
    title: "Set your own PIN first",
    body: "Bluetooth updates need a PIN of your own. On the T-Deck open Settings, Bluetooth, PIN, set a new 6-digit PIN, and restart the T-Deck. Then remove ('forget') the T-Deck in this computer's or phone's Bluetooth settings and choose it again here; you will be asked for the new PIN. Devices paired while the PIN was 123456 must pair again.",
    alert: "Bluetooth updates are off while the T-Deck PIN is 123456.",
  },
  pin_restart: {
    title: "Restart the T-Deck",
    body: "Restart the T-Deck to use the new PIN. Then remove ('forget') the T-Deck in this computer's or phone's Bluetooth settings and choose it again here; you will be asked for the new PIN.",
    alert: "The T-Deck must restart to use its new PIN.",
  },
  not_trusted: {
    title: "Pair with the T-Deck again",
    body: "This computer or phone was paired with the T-Deck while its PIN was 123456, so it cannot update it. Remove ('forget') the T-Deck in this computer's or phone's Bluetooth settings, then choose it again here and type the PIN when you are asked.",
    alert: "This computer must pair with the T-Deck again.",
  },
  not_bonded: {
    title: "Pair with the T-Deck first",
    body: "This computer or phone is not paired with the T-Deck. Choose the T-Deck again here and type its Bluetooth PIN when you are asked. The PIN is in Settings, Bluetooth on the T-Deck (press Enter on PIN to show it for 10 seconds).",
    alert: "This computer is not paired with the T-Deck.",
  },
  locked: {
    title: "Bluetooth updates are locked",
    body: "Bluetooth updates are locked after too many failed or discarded updates. On the T-Deck, open Firmware update and select Bluetooth upload to allow them again.",
    alert: "Bluetooth updates are locked on the T-Deck.",
  },
};

/** Failure text for a reason the device reported (not a block reason). */
export const REASON_TEXT: Record<ReasonName, string> = {
  header: "Not a valid EmberMesh image.",
  board: "This file is for a different board.",
  role: "This file is for a different kind of firmware than this T-Deck runs.",
  too_large: "The file is too large for this T-Deck.",
  signature: "The file's signature is not valid, so the T-Deck will not install it.",
  hash: "The file is damaged (checksum mismatch). Try again.",
  flash: "Could not write to the T-Deck. Try again.",
  busy: "Another update is in progress.",
  cancelled: "Cancelled.",
  timeout: "Timed out. The update was discarded.",
  declined: "Discarded on the T-Deck. Nothing was installed.",
  unconfirmed: "The T-Deck is still checking the running firmware. Wait a minute and try again.",
  protocol: "The T-Deck and this page disagreed about the transfer. Try again.",
  link_lost: "The T-Deck lost the Bluetooth connection during the update. Try again.",
  other: "The update failed. Try again.",
  pin_default: BLOCK_TEXT.pin_default.alert,
  pin_restart: BLOCK_TEXT.pin_restart.alert,
  not_trusted: BLOCK_TEXT.not_trusted.alert,
  not_bonded: BLOCK_TEXT.not_bonded.alert,
  locked: BLOCK_TEXT.locked.alert,
};

/** Failures the page itself detects. */
export type LocalFailure = "no_answer" | "write_failed" | "stalled" | "lost_session";

export const LOCAL_FAILURE_TEXT: Record<LocalFailure, string> = {
  no_answer: "The T-Deck did not answer. Nothing was installed. Keep it close and try again.",
  write_failed: "Could not send the file over Bluetooth. Nothing was installed. Try again.",
  stalled:
    "The T-Deck stopped answering during the upload. Nothing was installed. Keep it close and try again.",
  lost_session:
    "The T-Deck stopped reporting this update to this page. Look at the T-Deck screen to see what happened.",
};

export type WrongDeviceKind = "no_service" | "board" | "proto" | "bad_info";

export function wrongDeviceText(kind: WrongDeviceKind, detail: string): string {
  switch (kind) {
    case "no_service":
      return `This is not a T-Deck running EmberMesh with Bluetooth update (it reported: ${q(detail)}). Choose another device, or update this one over Wi-Fi first.`;
    case "board":
      return `This is an EmberMesh ${q(detail)}, not a T-Deck. This page only updates a T-Deck.`;
    case "proto":
      return `This T-Deck uses a different version of the Bluetooth update protocol (${q(detail)}). Reload this page to get the newest flasher, or update the T-Deck first.`;
    case "bad_info":
      return "This device answered with data this page does not understand. Choose another device.";
  }
}

export type IdleNote = "bluetooth_off" | "connect_failed" | "pair_failed" | "blocked" | "link_lost";

export const IDLE_NOTE_TEXT: Record<IdleNote, string> = {
  bluetooth_off: "Bluetooth is off on this computer. Turn it on and try again.",
  connect_failed: "Could not connect to the T-Deck. Keep it close and try again.",
  pair_failed:
    "Pairing failed or the connection dropped. Check the PIN and choose the T-Deck again.",
  blocked: "This page is not allowed to use Bluetooth here. Open the flasher in its own tab.",
  link_lost: "The Bluetooth connection to the T-Deck closed. Choose the T-Deck again.",
};

/** Local file problems, from `inspectOta`'s E_OTA_* codes and the size checks. */
export type FileProblem =
  | "not_ota"
  | "too_large"
  | "damaged"
  | "wrong_board"
  | "wrong_role"
  | "unavailable"
  | "unreadable"
  | "no_answer";

export const FILE_PROBLEM_TEXT: Record<FileProblem, string> = {
  not_ota: "This is not an EmberMesh .ota file.",
  too_large: "The file is too large for this T-Deck.",
  damaged: "The file is damaged (checksum mismatch). Choose it again or get a new copy.",
  wrong_board: "This file is for a different board, not this T-Deck.",
  wrong_role: "This file is for a different kind of firmware than this T-Deck runs.",
  unavailable: "This page cannot read update files yet. Reload it, or try again later.",
  unreadable: "The file could not be read. Choose it again.",
  no_answer: "The T-Deck did not answer. Keep it close and choose the file again.",
};

/** The `E_OTA_*` codes that say the file itself is not an update for this T-Deck's format. */
const NOT_OTA_CODES: readonly string[] = [
  "E_OTA_MAGIC",
  "E_OTA_FORMAT",
  "E_OTA_NOT_APP",
  "E_OTA_TEXT",
  "E_OTA_UNSIGNED",
  "E_OTA_SIGNATURE",
];

/**
 * What to tell the user about an error from the file check. Only a code that means a bad file says
 * so; an error without a known code (the wasm not loaded, a bug) is the page's problem, not the
 * file's, and must not blame the file.
 */
export function fileProblemFor(code: string): FileProblem {
  switch (code) {
    case "E_OTA_TOO_LARGE":
      return "too_large";
    case "E_OTA_HASH":
    case "E_OTA_LENGTH":
      return "damaged";
    case "E_OTA_BOARD":
      return "wrong_board";
    case "E_OTA_ROLE":
      return "wrong_role";
    default:
      return NOT_OTA_CODES.includes(code) ? "not_ota" : "unavailable";
  }
}

export function trustLabel(t: Trust): { text: string; tone: "ok" | "warn" | "bad" } {
  switch (t) {
    case "signed":
      return { text: "Signed, key matches this T-Deck", tone: "ok" };
    case "unsigned":
      return { text: "Not signed", tone: "warn" };
    case "foreign":
      return { text: "Signed by a different key", tone: "bad" };
  }
}

export function newerLabel(n: Newer): { text: string; tone: "ok" | "warn" | "bad" } {
  switch (n) {
    case "newer":
      return { text: "Newer", tone: "ok" };
    case "same":
      return { text: "Same version", tone: "bad" };
    case "older":
      return { text: "Older", tone: "bad" };
    case "unknown":
      return { text: "Version unknown", tone: "warn" };
  }
}

/** mm:ss for the confirm countdown. */
export function mmss(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  return `${String(Math.floor(s / 60))}:${String(s % 60).padStart(2, "0")}`;
}

/** The hash in groups of four, for reading aloud and typing: the first group is what the T-Deck asks for. */
export function hashGroups(hex: string): string[] {
  return hex.match(/.{1,4}/g) ?? [];
}
