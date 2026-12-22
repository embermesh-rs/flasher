// Human messages for what a run, a connect or a file read can throw.
import { BackupError } from "../backup/envelope";
import { ManifestError } from "../catalog/manifest";
import { ReleaseListError } from "../catalog/releases";
import { DriverUnavailableError } from "../drivers";
import { DeviceError, type DeviceState } from "../drivers/types";
import {
  WAITING_IN_BOOTLOADER,
  noAppText,
  doublePressText,
  lowerFirst,
  nrfBoardHints,
} from "../drivers/nrf52/hints";
import { OpError } from "../ops/common";
import { otafixResumable } from "../ops/otafix";
import { bootKindOf, type JournalEntry, type JournalOp } from "../ops/session";
import { FsaError } from "../transport/fsa";
import { UserCancelledError } from "./userport";

export interface Described {
  /** "cancelled" when the user backed out: not a failure, nothing to report as an error. */
  kind: "cancelled" | "stopped" | "failed";
  text: string;
  code: string | null;
}

/** What to do next for each state a device can be left in (used where the op did not add it). */
export const STATE_ADVICE: Record<DeviceState, string> = {
  untouched: "Nothing on the device was changed; you can try again.",
  interrupted:
    "The write was interrupted, so the device may not start. Keep it connected and try again; if it will not respond, use Recover with your backup file.",
  "in-maint":
    "The device is in maintenance mode. Reconnect it and finish the restore, or put an app back.",
  "in-bootloader":
    "The device is in its bootloader. Reconnect it and flash an app, or restore your backup.",
};

/** An internal code in the text, like " (ESP_IDENTIFY_FAILED)" or "E_BOOT_INFO". */
const CODE_IN_PARENS = /\s*\((?:[A-Z][A-Z0-9]*_)+[A-Z0-9]+\)/g;
const BARE_CODE = /\b(?:E|ESP|SERIAL|MAINT|DFU|SWD|NRF)_[A-Z0-9_]+\b:?/g;

/** Text for the user: never an internal code. The code is kept in `Described.code` for the log. */
export function plain(text: string): string {
  return text
    .replace(CODE_IN_PARENS, "")
    .replace(BARE_CODE, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([.,;:])/g, "$1")
    .trim();
}

/** Whether the user closing a dialog is the error, or the cause of it, at any depth. */
function causedByCancel(e: unknown): boolean {
  let at: unknown = e;
  for (let depth = 0; depth < 6 && at instanceof Error; depth++) {
    if (at instanceof UserCancelledError) return true;
    at = at.cause;
  }
  return false;
}

/**
 * Turn a thrown value into text for the run log. `DeviceError`s thrown by an operation already
 * carry its advice for the device's state; pass `advise` for errors that did not pass through
 * one (connecting), so the state advice is added.
 */
export function describeError(e: unknown, advise = false): Described {
  // A driver wraps the user's "Cancel" in its own error (with the cause attached): still a cancel.
  if (causedByCancel(e)) return { kind: "cancelled", text: "Cancelled.", code: null };
  if (e instanceof UserCancelledError) return { kind: "cancelled", text: "Cancelled.", code: null };
  if (e instanceof FsaError && e.code === "E_CANCELLED") {
    return { kind: "cancelled", text: "Cancelled.", code: null };
  }
  if (e instanceof OpError) {
    if (e.code === "E_CANCELLED") return { kind: "cancelled", text: "Cancelled.", code: e.code };
    if (e.code === "E_ABORTED") return { kind: "stopped", text: e.message, code: e.code };
    // The user stopped a bootloader update at the double-press step: safe, and finished later.
    if (e.code === "E_OTAFIX_PAUSED") return { kind: "stopped", text: e.message, code: e.code };
    return { kind: "failed", text: plain(e.message), code: e.code };
  }
  // The user closed a dialog with the board in its bootloader: a stop, with the way back.
  if (e instanceof DeviceError && e.code === WAITING_IN_BOOTLOADER) {
    return { kind: "stopped", text: e.message, code: e.code };
  }
  if (e instanceof DeviceError) {
    const text =
      advise && !e.message.includes(STATE_ADVICE[e.state])
        ? `${e.message} ${STATE_ADVICE[e.state]}`
        : e.message;
    return { kind: "failed", text: plain(text), code: e.code };
  }
  if (e instanceof DriverUnavailableError) {
    return { kind: "failed", text: e.message, code: e.code };
  }
  if (e instanceof BackupError) {
    if (e.code === "E_KDF_DECLINED") return { kind: "cancelled", text: "Cancelled.", code: e.code };
    const hint = e.code === "E_DECRYPT" ? " Check the passphrase, or the file may be damaged." : "";
    return { kind: "failed", text: plain(`${e.message}${hint}`), code: e.code };
  }
  if (e instanceof ReleaseListError) {
    const text =
      e.code === "E_RELEASES_FETCH"
        ? "The list of releases could not be loaded. Check your connection and try again. You can still install a file from your computer."
        : "The list of releases from this site was not understood. Try again later. You can still install a file from your computer.";
    return { kind: "failed", text, code: e.code };
  }
  if (e instanceof ManifestError && (e.code === "E_TOOLS_FETCH" || e.code === "E_TOOLS_FORMAT")) {
    const text =
      e.code === "E_TOOLS_FETCH"
        ? "The release's tools bundle could not be downloaded. Check your connection and try again."
        : "The release's tools bundle is damaged or does not hold this file, so it was not used. Nothing was written to the node.";
    return { kind: "failed", text, code: e.code };
  }
  if (e instanceof ManifestError && e.code === "E_RELEASE_TOO_OLD") {
    return {
      kind: "failed",
      text: "This release is older than the oldest this site allows, so it was not used. Choose a newer release.",
      code: e.code,
    };
  }
  if (e instanceof ManifestError && e.code === "E_RELEASE_EXCLUDED") {
    return {
      kind: "failed",
      text: "This release has been withdrawn, so it was not used. Choose another release.",
      code: e.code,
    };
  }
  if (e instanceof FsaError || e instanceof ManifestError) {
    return { kind: "failed", text: plain(e.message), code: e.code };
  }
  return {
    kind: "failed",
    text: e instanceof Error ? e.message : "The run failed.",
    code: null,
  };
}

const JOURNAL_OP_NAMES: Record<JournalOp, string> = {
  flash: "install",
  backup: "backup",
  restore: "restore",
  erase: "erase",
  recover: "recover",
  otafix: "bootloader update",
};

/** The prompt shown on load when the journal says a run did not finish. */
export function journalNotice(e: JournalEntry): { title: string; body: string } {
  const what = JOURNAL_OP_NAMES[e.op];
  if (otafixResumable(e, e.board)) {
    return {
      title: "Your bootloader update didn't finish",
      body: `The page was closed or reloaded during the bootloader update on ${e.board}, at the step "${e.step}", after the new bootloader may have gone on. ${noAppText(e.board, bootKindOf(e))} ${doublePressText(e.board)} so its USB drive appears. Then choose Finish bootloader update below, press Connect, and start it on the Bootloader tab: it wipes the node, puts your data back and installs the app. A backup held in a tab is gone once the tab closes; if the node's data was already wiped, use Restore with the backup file you saved afterwards.`,
    };
  }
  if (e.op === "otafix" && e.unsent === true) {
    return {
      title: "Your GDFU reinstall didn't finish",
      body: `The page was closed or reloaded while GDFU was being sent again to ${e.board}, so its radio band may not have changed. ${noAppText(e.board, "gdfu")} ${doublePressText(e.board)} so its USB drive appears, then connect and use "Reinstall to change the radio band" on the Bootloader tab again. If the node's data was already wiped, use Restore with your backup file.`,
    };
  }
  // Without a reset button the way in gets its own sentence: it may hold parentheses itself.
  const wayIn =
    nrfBoardHints(e.board).reset === null
      ? `put it in its bootloader: ${lowerFirst(doublePressText(e.board))}. Then use Restore with your backup file`
      : "put it in its bootloader (ESP32-S3: hold BOOT while plugging in; nRF52840: double-press reset quickly, two presses within half a second), then use Recover (ESP32-S3) or Restore (nRF52840) with your backup file";
  // An nRF52 backup puts the app back through the bootloader: that step writes.
  const writes = e.op !== "backup" || e.step === "put app back";
  return {
    title: `Your last run (${what}) didn't finish`,
    body: writes
      ? `This page was closed or reloaded during the ${what} on ${e.board}, at the step "${e.step}", after the node may have been changed. Plug the node in and choose Connect: the flasher reads what state it is in. If it does not start, ${wayIn}, or Install to put firmware back. A backup held in a tab is gone once the tab closes, so keep your saved backup file.`
      : `This page was closed or reloaded during the ${what} on ${e.board}, at the step "${e.step}". A backup only reads the node, so nothing on it was changed. Connect and run it again.`,
  };
}
