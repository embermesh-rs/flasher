// "Flash other firmware": which existing action a click runs, with which choices, and why it may
// not run yet. Pure. It adds no way to write: every run is one of the calls in actions.ts, and the
// operations repeat every check.
import { formatSize } from "./format";
import type { BootKind } from "../catalog/types";
import { nrfBoardHints } from "../drivers/nrf52/hints";
import { gdfuSelected, passphraseOk, passphraseProblem } from "./rules";
import type { SealedBackup, TabId, UiBoard, UiState } from "./state";

/** The bootloader that goes on with the file; null: the one on the node stays. */
export interface OtherBoot {
  kind: BootKind;
  /** It is on the node already, by an update that stopped: only the rest is left to do. */
  finish: boolean;
}

/**
 * Unlike the Bootloader tab, nothing is preselected here. A choice that this board or release does
 * not have counts as none.
 */
export function otherBoot(board: UiBoard, s: UiState): OtherBoot | null {
  if (board.chip !== "nRF52840") return null;
  if (board.lockedBoot !== undefined) return { kind: board.lockedBoot, finish: true };
  const has = s.bootChoice === "gdfu" ? Boolean(board.gdfu) : (board.otafixPin ?? null) !== null;
  return s.bootChoice !== null && has ? { kind: s.bootChoice, finish: false } : null;
}

export const BOOT_NAME: Record<BootKind, string> = { otafix: "OTAFIX", gdfu: "GDFU" };

/** Firmware without a bootloader or partition table, for the table on the node. */
function appOnly(board: UiBoard, s: UiState): boolean {
  return board.chip === "ESP32-S3" && s.fileCheck?.ok === true && s.fileCheck.kind === "app";
}

export function sameId(a: string, b: string): boolean {
  return a.toUpperCase() === b.toUpperCase();
}

/**
 * The kept backup, if it is of this node. An nRF52840 may not have said its id yet; then any node
 * of the board counts, and the restore checks the id before it writes.
 */
export function sealedOf(board: UiBoard, s: UiState): SealedBackup | null {
  const k = s.sealed;
  if (k === null || k.boardId !== board.id) return null;
  return board.deviceId === "" || sameId(k.deviceId, board.deviceId) ? k : null;
}

/**
 * An earlier run here began to write more than the firmware to this ESP32-S3. The backup in this
 * tab may not match the node's partition table then, whatever file is chosen now, so an install
 * would refuse it.
 */
export function halfWritten(board: UiBoard, s: UiState): boolean {
  return (
    board.chip === "ESP32-S3" && s.tableChanged !== null && sameId(s.tableChanged, board.deviceId)
  );
}

/** Whether a run may have changed the partition table of an ESP32-S3, had it begun to write. */
export function mayChangeTable(run: {
  tab: TabId;
  does: "flash" | "back" | null;
  keep: boolean;
}): boolean {
  // Of the other view's installs, only firmware alone keeps the rest of the node.
  return run.tab !== "erase" && !(run.does === "flash" && run.keep);
}

/**
 * Whether the backup in this tab can stand in for a new one. `held`: this tab holds one of this
 * node, saved as a file. A new bootloader always takes its own.
 */
export function tabBackupOffered(board: UiBoard, s: UiState, held: boolean): boolean {
  return held && otherBoot(board, s) === null && !halfWritten(board, s);
}

export function usesTabBackup(board: UiBoard, s: UiState, held: boolean): boolean {
  return s.useTabBackup && tabBackupOffered(board, s, held);
}

export interface MappedRun {
  tab: Extract<TabId, "install" | "bootloader" | "restore">;
  state: UiState;
}

/**
 * The action behind "Back up and flash". The click accepts the risk of an unverified file; the
 * run's own dialog spells it out and asks again.
 */
export function otherRun(board: UiBoard, s: UiState, held = false): MappedRun {
  const own = { src: "local", localAck: true, enc: true, bk: null, rpass: "" } as const;
  const boot = otherBoot(board, s);
  if (boot !== null) {
    return {
      tab: "bootloader",
      state: {
        ...s,
        ...own,
        tab: "bootloader",
        bootChoice: boot.kind,
        blReinstall: false,
        blFw: "local",
        blAfter: "fresh",
        blSave: true,
        backupFirst: false,
      },
    };
  }
  return {
    tab: "install",
    state: {
      ...s,
      ...own,
      tab: "install",
      // Firmware alone leaves the rest of the node as it is: the data areas of EmberMesh may hold
      // something else there, so they must not be blanked.
      keep: appOnly(board, s),
      newNode: null,
      backupFirst: !usesTabBackup(board, s, held),
    },
  };
}

/** "Put the old firmware back": null when no backup of this node is kept here or it has none. */
export function putBackRun(board: UiBoard, s: UiState): MappedRun | null {
  const from = sealedOf(board, s);
  if (from === null || !from.hasApp) return null;
  return {
    tab: "restore",
    state: {
      ...s,
      tab: "restore",
      clone: false,
      rpass: from.passphrase,
      bk: {
        name: from.name,
        from: "",
        same: true,
        full: true,
        hasApp: true,
        content: formatSize(from.bytes.length),
        bytes: from.bytes,
        encrypted: true,
      },
    },
  };
}

/**
 * `putBackRun` for the form: after a run that stopped once it had begun to change the node. A
 * bootloader update is finished first.
 */
export function putBackOnForm(board: UiBoard, s: UiState): SealedBackup | null {
  const from = sealedOf(board, s);
  if (from?.wrote !== true || otherBoot(board, s)?.finish === true) return null;
  return putBackRun(board, s) === null ? null : from;
}

/** Why this node can't be read or written for want of a release, or null. */
export function needsRelease(
  board: UiBoard,
  releaseTag: string | null,
  loading: boolean,
): string | null {
  if (board.chip !== "nRF52840" || releaseTag !== null) return null;
  return loading
    ? "Wait a moment: the page is loading a tool that this board needs."
    : "This board needs a tool from an EmberMesh release, and none is loaded. Choose a release or retry at the top of the page.";
}

/** Why the chosen bootloader can't go on, or null. What is on the node may only show in the run. */
function bootBlocked(board: UiBoard, s: UiState): string | null {
  const boot = otherBoot(board, s);
  if (boot === null || boot.finish) return null;
  const already = `This node already has this ${BOOT_NAME[boot.kind]} or a newer one. Keep the bootloader that is on the node.`;
  if (boot.kind === "otafix") {
    return board.otafix === "current" ? already : (board.otafixBlock ?? null);
  }
  const g = board.gdfu;
  if (!g) return null;
  const { chosen, shown } = gdfuSelected(g, s);
  const offer = shown?.offer;
  if (offer?.state === "refused") return offer.why;
  if (offer?.state === "same" || offer?.state === "newer") return already;
  if (chosen === null) return "Choose a radio band.";
  return g.tested || s.blAck ? null : "Tick the box about the SWD probe.";
}

/** Why "Back up and flash" is off, in the order of the page; null when it can run. */
export function otherBlocked(
  board: UiBoard,
  s: UiState,
  releaseTag: string | null,
  loading = false,
  held = false,
): string | null {
  const release = needsRelease(board, releaseTag, loading);
  if (release !== null) return release;
  if (s.local === null) return "Choose a firmware file.";
  if (s.fileCheck === null) return "Checking the file.";
  if (!s.fileCheck.ok) return "This file can't be used here. Choose another one.";
  const boot = bootBlocked(board, s);
  if (boot !== null) return boot;
  if (usesTabBackup(board, s, held) || passphraseOk(s.pw1, s.pw2)) return null;
  return passphraseProblem(s.pw1, s.pw2) || "Choose a passphrase for the backup.";
}

/**
 * What the click will do, in a sentence or two. `held`, to finish a bootloader update: this tab
 * has the backup that the update saved, so it is not saved again.
 */
export function otherPlan(board: UiBoard, s: UiState, held = false): string {
  const boot = otherBoot(board, s);
  const start = usesTabBackup(board, s, held) ? "Uses the backup in this tab" : "Saves a backup";
  if (boot?.finish === true) {
    return `${held ? "Uses the backup you saved" : start}, erases the node, then installs the firmware.`;
  }
  if (boot !== null) {
    const ask =
      nrfBoardHints(board.id).reset === null
        ? "You open the bootloader drive when the page asks."
        : "You press reset twice when the page asks.";
    return `${start}, installs ${BOOT_NAME[boot.kind]}, erases the node, then installs the firmware. ${ask}`;
  }
  if (appOnly(board, s)) {
    return `${start}, then replaces only the firmware. The node's keys and contacts stay on it. This firmware can read them, but may not understand them. It takes a few minutes.`;
  }
  const what = board.chip === "ESP32-S3" ? "the firmware and its bootloader" : "the firmware";
  return `${start}, then installs ${what}. Expect to set up the node again.`;
}
