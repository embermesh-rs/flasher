// Human messages for what a run, a connect or a file read can throw.
import { BackupError } from "../backup/envelope";
import { ManifestError } from "../catalog/manifest";
import { DriverUnavailableError } from "../drivers";
import { DeviceError, type DeviceState } from "../drivers/types";
import { OpError } from "../ops/common";
import type { JournalEntry, JournalOp } from "../ops/session";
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

function withCode(text: string, code: string): string {
  return `${text} (${code})`;
}

/**
 * Turn a thrown value into text for the run log. `DeviceError`s thrown by an operation already
 * carry its advice for the device's state; pass `advise` for errors that did not pass through
 * one (connecting), so the state advice is added.
 */
export function describeError(e: unknown, advise = false): Described {
  if (e instanceof UserCancelledError) return { kind: "cancelled", text: "Cancelled.", code: null };
  if (e instanceof FsaError && e.code === "E_CANCELLED") {
    return { kind: "cancelled", text: "Cancelled.", code: null };
  }
  if (e instanceof OpError) {
    if (e.code === "E_CANCELLED") return { kind: "cancelled", text: "Cancelled.", code: e.code };
    if (e.code === "E_ABORTED") return { kind: "stopped", text: e.message, code: e.code };
    return { kind: "failed", text: withCode(e.message, e.code), code: e.code };
  }
  if (e instanceof DeviceError) {
    const text =
      advise && !e.message.includes(STATE_ADVICE[e.state])
        ? `${e.message} ${STATE_ADVICE[e.state]}`
        : e.message;
    return { kind: "failed", text: withCode(text, e.code), code: e.code };
  }
  if (e instanceof DriverUnavailableError) {
    return { kind: "failed", text: e.message, code: e.code };
  }
  if (e instanceof BackupError) {
    if (e.code === "E_KDF_DECLINED") return { kind: "cancelled", text: "Cancelled.", code: e.code };
    const hint = e.code === "E_DECRYPT" ? " Check the passphrase, or the file may be damaged." : "";
    return { kind: "failed", text: withCode(`${e.message}${hint}`, e.code), code: e.code };
  }
  if (e instanceof FsaError || e instanceof ManifestError) {
    return { kind: "failed", text: withCode(e.message, e.code), code: e.code };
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
  // An nRF52 backup puts the app back through the bootloader: that step writes.
  const writes = e.op !== "backup" || e.step === "put app back";
  return {
    title: `A ${what} on ${e.board} did not finish`,
    body: writes
      ? `This page was closed or reloaded during the step "${e.step}", after the node may have been changed. Plug the node in and choose Connect: the flasher reads what state it is in. If it does not start, put it in its bootloader (ESP32-S3: hold BOOT while plugging in; nRF52840: double-tap reset), then use Recover (ESP32-S3) or Restore (nRF52840) with your backup file, or Install to put firmware back. A backup held in a tab is gone once the tab closes, so keep your saved backup file.`
      : `This page was closed or reloaded during the step "${e.step}". A backup only reads the node, so nothing on it was changed. Connect and run it again.`,
  };
}
