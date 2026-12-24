// What the Bootloader tab offers for a connected nRF52840: the node's bootloader as INFO_UF2.TXT
// showed it, against the release's OTAFIX and GDFU packages and the journal of a stopped run.
import { uiGdfu } from "../catalog/boards";
import { otafixEnabled, otafixFor } from "../catalog/policy";
import { GDFU_BANDS, type ManifestFile } from "../catalog/types";
import { bootKindOfVersion } from "../drivers/nrf52/hints";
import type { AppVerdict } from "../drivers/nrf52/app-proof";
import type { Identity } from "../drivers/types";
import { opsDeps } from "../ops/deps";
import { gdfuNotApplied, gdfuVerdict } from "../ops/gdfu-rules";
import { otafixFinishOffered, otafixFinishOnDrive, otafixResumable } from "../ops/otafix";
import { otafixVerdict } from "../ops/otafix-rules";
import { bootKindOf, type JournalEntry } from "../ops/session";
import type { BootInfo } from "../wasm/types";
import type { GdfuOffer, UiBoard } from "./state";

export interface BootNode {
  firmware: Identity["firmware"];
  /** What the drive's app area holds; null when no identify has read it. */
  app: AppVerdict | null;
  /** The drive, when an identify has read it. */
  drive: { info: BootInfo; text: string } | null;
  deviceId: string | null;
}

function offerOf(board: string, text: string, pin: Parameters<typeof gdfuVerdict>[2]): GdfuOffer {
  const v = gdfuVerdict(board, text, pin, false);
  if (v.ok) return { state: "ok" };
  if (v.code !== "E_GDFU_NOT_NEWER") return { state: "refused", why: v.why };
  // The same version passes with reinstall; a newer installed one does not.
  const again = gdfuVerdict(board, text, pin, true);
  return again.ok && again.plan.reinstall ? { state: "same" } : { state: "newer", why: v.why };
}

/** Fill the bootloader fields of `out` (the board with the release applied) for the node. */
export function offerBootloader(
  out: UiBoard,
  files: readonly ManifestFile[] | null,
  node: BootNode,
  j: JournalEntry | null,
): void {
  const { firmware, app, drive, deviceId } = node;
  const board = out.id;
  const rules = opsDeps().em.gdfu !== null;
  const releasePin = out.otafixPin;
  const resumable = otafixResumable(j, board, deviceId);
  const stoppedKind = j !== null && resumable ? bootKindOf(j) : null;

  if (drive === null) {
    // Connect read no drive: the board is in its bootloader and a stopped run is journalled for
    // it. Finish is offered; its own identify checks the drive (the pinned bootloader, no app,
    // the same device) and refuses otherwise.
    if (stoppedKind === null || !otafixFinishOffered(j, board, firmware, false, deviceId)) return;
    if (stoppedKind === "gdfu") {
      const g = files !== null && rules ? uiGdfu(board, files) : null;
      if (g === null) return;
      out.gdfu = { ...g, finish: true };
    } else {
      const entry = files !== null ? otafixFor(files, board, undefined, true) : null;
      if (entry?.bootloader === undefined) return;
      out.otafixImage = entry.path;
      out.otafixPin = entry.bootloader;
      out.otafix = "current";
      out.otafixBlock = null;
      out.otafixFinish = true;
    }
    out.bootloader = "Checked when an action starts";
    out.lockedBoot = stoppedKind;
    return;
  }

  const { info, text } = drive;
  out.bootloader = info.version;
  out.runsGdfu = bootKindOfVersion(info.version) === "gdfu";

  // OTAFIX. A stopped run can be finished even where the site offers no new update.
  const offersUpdate = otafixEnabled(board);
  const stopped = stoppedKind === "otafix";
  // A board may have one package per bootloader Board-ID: take the one for this drive.
  const entry = files !== null ? otafixFor(files, board, info.boardId, stopped) : null;
  const pin = entry?.bootloader ?? null;
  if (entry !== null && pin !== null) {
    // em-web decides (otafixCheck): E_OTAFIX_NOT_NEWER means it is already there.
    const v = otafixVerdict(board, text, pin);
    const current = !v.ok && v.current;
    // The new bootloader is in, but the update stopped before the app went back on.
    const finish = otafixFinishOnDrive(j, board, app, current, offersUpdate, deviceId);
    if (offersUpdate || finish) {
      out.otafixImage = entry.path;
      out.otafixPin = pin;
      out.otafix = current ? "current" : "stock";
      out.otafixBlock = v.ok || current ? null : v.why;
      out.otafixFinish = finish;
      if (finish && stopped) out.lockedBoot = "otafix";
    }
  } else if (releasePin) {
    out.otafix = "na";
    out.otafixBlock = `This release has no OTAFIX package for a bootloader with Board-ID ${info.boardId}.`;
  }

  // GDFU.
  const g = files !== null && rules ? uiGdfu(board, files, info.boardId) : null;
  out.gdfu = null;
  if (g === null) return;
  g.installed = out.runsGdfu;
  let current = false;
  for (const band of GDFU_BANDS) {
    const p = g.packages[band];
    if (p === undefined) continue;
    p.offer = offerOf(board, text, p.pin);
    current ||= gdfuNotApplied(text, p.pin) === null;
  }
  g.finish = otafixFinishOnDrive(j, board, app, current, true, deviceId, "gdfu");
  if (g.finish && stoppedKind === "gdfu") out.lockedBoot = "gdfu";
  out.gdfu = g;
}
