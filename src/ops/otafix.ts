// Bootloader update (nRF52840) to OTAFIX or GDFU, FLASHER-DESIGN.md "otafixUpdate" and its note 11.
// The package's manifest kind says which; the run is the same, with that bootloader's own checks
// (GDFU: `gdfuCheck` and `gdfuAfterCheck`, and it waits for a LoRa update, not Bluetooth).
// The OTAFIX steps:
//  1. em-web's otafixCheck (src/ops/otafix-rules.ts): the drive's Board-ID is the package's
//     `boardId` or a stock `replacesBoardIds`, the installed version is lower than the pinned one,
//     and the package's SoftDevice gives this board's app base. The updater package holds one
//     bootloader image with the unlock revision (sent with START mode "bootloader").
//  2. A full backup (kept in the session; an encrypted save offered).
//  3. Confirm USB power.
//  4. DFU the updater. The board resets, the MBR copies the new bootloader into place (the driver
//     waits for its port to go and then a few seconds more), and the app area is left erased.
//  5. Bring USB back. OTAFIX starts in Bluetooth DFU mode when there is no valid app: no drive,
//     no port, only a BLE advertisement (`<BOARD>_DFU`). A double reset asks for the UF2 drive, so
//     the user is asked to double-press reset (with retries); a run stopped there is finished
//     later with `otafixFinish`. (A node left waiting in GDFU takes anyone's image over LoRa.)
//  6. Re-read the drive: INFO_UF2.TXT must show the pinned version and `boardId`
//     (otafixAfterCheck); maint must then report the backup's device id.
//  7. DFU wipe. It resets into the bootloader with GPREGRET 0x57 (UF2 mode), which OTAFIX honours
//     (src/main.c check_dfu_mode: an explicit UF2 request is not turned into OTA); should the port
//     not come back anyway, the same double-press step brings it.
//  8. DFU maint: each data region's SHA-256 must be that of all-0xFF.
//  9. Optionally write the backup's data back (ext, bond, lfs).
// 10. DFU the app; with no app, DFU wipe again (the node stays in its bootloader).
// Every image is checked before the first write.
//
// `otafixFinish` picks a run that stopped after step 4 back up: the new bootloader must already be
// on the drive; a backup is taken again, the data to put back is the file the user opens, else
// the earlier backup of this node still in the tab, else the one just taken; then steps 7 to 10.
import { PLAIN_BACKUP_WARNING } from "../backup/archive";
import { VerifiedImage } from "../catalog/manifest";
import { gdfuPin } from "../catalog/policy";
import type { BootKind, GdfuBootloader, OtafixBootloader } from "../catalog/types";
import {
  GDFU_RISK_TEXT,
  bootKindOfVersion,
  doublePressText,
  lowerFirst as lower,
  noAppText,
  nrfBoardHints,
} from "../drivers/nrf52/hints";
import {
  DeviceError,
  type DeviceDriver,
  type Identity,
  type InstallImage,
  type RunCtx,
} from "../drivers/types";
import type { BackupFileName } from "../wasm/types";
import {
  DATA_ORDER,
  OpError,
  Run,
  ask,
  begin,
  checkAbort,
  isNrf,
  leaveNrf,
  saveBackup,
  takeBackup,
  type NrfDriver,
} from "./common";
import { nrfZip, prepareNrfImage, refuseUnverified } from "./flash";
import { gdfuNotApplied, gdfuVerdict } from "./gdfu-rules";
import { opsDeps } from "./deps";
import { otafixNotApplied, otafixVerdict } from "./otafix-rules";
import { openBackup } from "./restore";
import {
  bootKindOf,
  completeBackup,
  hasPartialData,
  journalRead,
  setPartialData,
  sha256Hex,
  type JournalEntry,
} from "./session";
import type { OtafixRequest, SaveFile, Session } from "./types";

/** The base request plus the board's wipe package and an optional save of the backup. */
export type OtafixRequestNrf = OtafixRequest & {
  /** The board's wipe-dfu package from the same release. */
  wipe: VerifiedImage;
  /** With `save`: seal the step-2 backup with this passphrase (null: plaintext, after a warning). */
  passphrase?: string | null;
  /** Save the step-2 backup as a file. Required with `after: "fresh"`. */
  save?: SaveFile;
};

/**
 * Finishing a stopped update. `updater` is the same package (it pins the version the drive must
 * show now); nothing of it is sent again.
 */
export type OtafixFinishRequestNrf = OtafixRequestNrf & {
  /** The backup file saved by the stopped run, to put the data back from. */
  archive?: { bytes: Uint8Array; passphrase: string | null };
};

/** Journal steps of an OTAFIX run before the updater was sent: nothing to finish. */
const BEFORE_UPDATER: readonly string[] = ["backup", "save backup"];

/**
 * Whether the journal says a bootloader update on `board` got as far as the updater and did not
 * finish, so "Finish bootloader update" applies (the drive must still show the new bootloader).
 * `kind`: only a run that was installing that bootloader.
 */
export function otafixResumable(
  e: JournalEntry | null,
  board: string,
  deviceId: string | null = null,
  kind?: BootKind,
): boolean {
  // With a device id known, the journal must not name another device.
  return (
    e !== null &&
    e.op === "otafix" &&
    e.board === board &&
    e.unsent !== true &&
    (kind === undefined || bootKindOf(e) === kind) &&
    !BEFORE_UPDATER.includes(e.step) &&
    (deviceId === null || e.device === undefined || e.device === deviceId.toUpperCase())
  );
}

/**
 * Whether Connect (which reads no drive) offers "Finish bootloader update": the board showed up
 * in its bootloader (or maint) and the journal holds a stopped update for it. Only an offer:
 * `otafixFinish`'s own identify refuses a node that runs an app or is another device.
 */
export function otafixFinishOffered(
  e: JournalEntry | null,
  board: string,
  firmware: string,
  driveRead: boolean,
  deviceId: string | null = null,
): boolean {
  return !driveRead && (firmware === "unknown" || firmware === "maint")
    ? otafixResumable(e, board, deviceId)
    : false;
}

/**
 * Whether a drive read offers "Finish bootloader update" for `kind`. `current`: the drive shows
 * that kind's pinned bootloader. The node must run no app (blank, or a tool image) and the journal
 * must not name a stopped run of another device or bootloader. A board that is offered no new
 * update (`offersUpdate` false) also needs the journal's own stopped run.
 */
export function otafixFinishOnDrive(
  e: JournalEntry | null,
  board: string,
  firmware: string,
  current: boolean,
  offersUpdate: boolean,
  deviceId: string | null = null,
  kind: BootKind = "otafix",
): boolean {
  if (!current || !["blank", "wipe", "maint"].includes(firmware)) return false;
  const stopped = otafixResumable(e, board, deviceId, kind);
  if (!offersUpdate) return stopped;
  return stopped || e === null || e.op !== "otafix" || e.board !== board;
}

/** The updater's bootloader, with the kind its manifest entry says. */
type Updater = { img: InstallImage } & (
  { kind: "otafix"; pinned: OtafixBootloader } | { kind: "gdfu"; pinned: GdfuBootloader }
);

/** Null when INFO_UF2.TXT shows the bootloader that `u` installs, else why not. */
function notApplied(info: string, u: Updater): string | null {
  return u.kind === "gdfu" ? gdfuNotApplied(info, u.pinned) : otafixNotApplied(info, u.pinned);
}

function updaterOf(d: NrfDriver, u: OtafixRequestNrf["updater"]): Updater {
  if (!(u instanceof VerifiedImage)) {
    throw new OpError(
      "E_REFUSED",
      "A bootloader update is only installed from a signed release, never from a local file.",
    );
  }
  const e = u.entry;
  if (e.kind === "gdfu-dfu") {
    const pinned = gdfuPin(e);
    if (pinned === null || e.board !== d.board.name) {
      throw new OpError("E_BAD_IMAGE", `${e.path} is not a GDFU updater for ${d.board.name}.`);
    }
    if (opsDeps().em.gdfu === null) {
      throw new OpError(
        "E_UNSUPPORTED",
        "This version of the flasher cannot check a GDFU bootloader.",
      );
    }
    return { kind: "gdfu", pinned, img: nrfZip(u, "bootloader") };
  }
  if (e.kind !== "otafix-dfu" || e.board !== d.board.name || e.bootloader === undefined) {
    throw new OpError("E_BAD_IMAGE", `${e.path} is not the OTAFIX updater for ${d.board.name}.`);
  }
  return { kind: "otafix", pinned: e.bootloader, img: nrfZip(u, "bootloader") };
}

/** Every package of the request, each checked before the user is asked anything. */
function updatersOf(d: NrfDriver, r: OtafixRequestNrf): [Updater, ...Updater[]] {
  return [updaterOf(d, r.updater), ...(r.otherUpdaters ?? []).map((u) => updaterOf(d, u))];
}

/** The package for the drive's Board-ID. With none, the first: its check says why it is refused. */
function pickUpdater(all: [Updater, ...Updater[]], boardId: string | undefined): Updater {
  return (
    all.find((u) => u.pinned.boardId === boardId) ??
    all.find((u) => boardId !== undefined && u.pinned.replacesBoardIds?.includes(boardId)) ??
    all[0]
  );
}

/** Whether the drive identify read shows GDFU. */
function runsGdfu(d: NrfDriver): boolean {
  const v = d.bootInfo?.version;
  return v !== undefined && bootKindOfVersion(v) === "gdfu";
}

/** What the confirm of an update says about the link updates will come over. */
function linkNote(d: NrfDriver, u: Updater): string {
  if (u.kind === "otafix") {
    return runsGdfu(d) ? " This replaces GDFU: LoRa radio updates stop working." : "";
  }
  const lost = runsGdfu(d) ? "" : " Bluetooth updates stop working.";
  return ` It is the ${u.pinned.band} MHz build: the band must match the board's radio, the GDFU sender and what is legal where you are. With GDFU, updates come over the LoRa radio.${lost} ${GDFU_RISK_TEXT}`;
}

function wipeOf(d: NrfDriver, w: VerifiedImage): InstallImage {
  if (!(w instanceof VerifiedImage)) {
    throw new OpError("E_REFUSED", "The wipe tool must come from a signed release.");
  }
  if (w.entry.kind !== "wipe-dfu" || w.entry.board !== d.board.name) {
    throw new OpError("E_BAD_IMAGE", `${w.entry.path} is not the wipe tool for ${d.board.name}.`);
  }
  return nrfZip(w, "wipe");
}

function present(d: DeviceDriver): BackupFileName[] {
  const have = d.board.backupFiles.map((f) => f.name);
  return DATA_ORDER.filter((n) => have.includes(n));
}

/** The run stopped while the node waits for an update on its own link: safe, finished later. */
function paused(d: NrfDriver, boot: BootKind, saved: boolean): OpError {
  const name = d.board.name;
  return new OpError(
    "E_OTAFIX_PAUSED",
    `Stopped with the new bootloader installed. ${noAppText(name, boot)} To finish later: ${lower(doublePressText(name))} so its USB drive appears, press Connect, then choose "Finish bootloader update" on the Bootloader tab. Your backup is held in this tab${saved ? " and in the file you saved" : ", so keep the tab open"}.`,
  );
}

/** Whether the board has a reset button to double-press; without one its hints say what to do. */
function hasReset(d: NrfDriver): boolean {
  return nrfBoardHints(d.board.name).reset !== null;
}

/**
 * Get the bootloader port back. It may come by itself (a tool that resets into UF2 mode); if not,
 * the board waits for an update over Bluetooth (OTAFIX) or LoRa (GDFU) and the user double-presses reset (or
 * does what the board has instead), as often as it takes. Closing the instruction, or declining
 * another try, stops the run with E_OTAFIX_PAUSED.
 */
async function bringBackUsb(
  d: NrfDriver,
  what: string,
  boot: BootKind,
  saved: boolean,
  ctx: RunCtx,
): Promise<void> {
  if (await d.waitBootloader(ctx, { pick: false })) return;
  const name = d.board.name;
  const reset = hasReset(d);
  for (;;) {
    try {
      await ctx.ui.instruct({
        title: reset ? "Double-press reset" : "Open the bootloader drive",
        body: `${what} To continue, ${lower(doublePressText(name))}. The board's USB drive will appear.\n\n${noAppText(name, boot)}`,
        action: reset ? "I pressed it twice" : "Continue",
      });
    } catch {
      checkAbort(ctx);
      // Closed: the node is safe where it is. (No cause: a dialog cancel would read as "Cancelled.")
      throw paused(d, boot, saved);
    }
    checkAbort(ctx);
    const back = await d.waitBootloader(ctx, {
      pick: true,
      purpose: `Choose the ${name}'s bootloader port in the list, then press Connect. If it is not listed, close this list and try ${reset ? "the double-press " : ""}again.`,
    });
    if (back) return;
    const again = await ctx.ui.confirm({
      title: "Didn't work? Try again",
      body: `The ${name}'s USB drive did not appear. ${reset ? "The two presses must come within half a second of each other: quick, but each one a full press." : "It can take several tries."} Try again, or stop here and finish later.\n\n${noAppText(name, boot)}`,
      action: "Try again",
    });
    checkAbort(ctx);
    if (!again) throw paused(d, boot, saved);
  }
}

/** Steps 7 to 10: wipe, blank check, data back (from `data`), then the app or the wipe again. */
async function wipeAndInstall(
  d: NrfDriver,
  run: Run,
  o: {
    wipe: InstallImage;
    app: InstallImage | null;
    after: "restore" | "fresh";
    data: Map<BackupFileName, Uint8Array>;
    deviceId: string;
    saved: boolean;
    boot: BootKind;
  },
  ctx: RunCtx,
): Promise<void> {
  // 7. Wipe; it resets into UF2 mode, or the user brings USB back.
  run.step("wipe", true);
  // From here until the data is back, or is shown to be gone, what the node holds is not its data.
  setPartialData(o.deviceId, true);
  await d.install(o.wipe, ctx);
  await bringBackUsb(d, "The wipe tool has run.", o.boot, o.saved, ctx);

  // 8. Blank check through maint.
  run.step("check blank", true);
  const files = present(d);
  const sums = await d.regionSha256(files, ctx);
  for (const f of files) {
    const size = d.board.backupFiles.find((x) => x.name === f)?.size ?? 0;
    const blank = await sha256Hex(new Uint8Array(size).fill(0xff));
    if (sums.get(f) !== blank) {
      throw new OpError(
        "E_NOT_BLANK",
        `${f} is not blank after the wipe. The node is in the maint tool; your backup is in this tab.`,
      );
    }
  }

  // 9. Data back.
  if (o.after === "restore") {
    run.step("restore data", true);
    const writes = files.flatMap((f) => {
      const data = o.data.get(f);
      return data === undefined ? [] : [{ file: f, data }];
    });
    await d.writeData(writes, ctx);
    if (writes.length === files.length) setPartialData(o.deviceId, false);
  } else setPartialData(o.deviceId, false);

  // 10. The app, or the wipe tool again.
  if (o.app !== null) {
    run.step("install", true);
    await d.install(o.app, ctx);
  } else {
    run.step("wipe again", true);
    await d.install(o.wipe, ctx);
    if (await d.waitBootloader(ctx, { pick: false })) {
      ctx.log(
        "info",
        "The node is blank in its bootloader: its UF2 drive shows and it runs nothing until you install firmware.",
      );
    } else {
      ctx.log(
        "warn",
        `The node did not come back on USB. ${noAppText(d.board.name, o.boot)} ${doublePressText(d.board.name)} to bring its UF2 drive back, then install firmware.`,
      );
    }
  }
}

function checkRequest(r: OtafixRequestNrf, fileGiven: boolean): void {
  if (r.install === null && r.after === "restore") {
    throw new OpError(
      "E_BAD_REQUEST",
      "Putting the data back needs an app to install; with no app the node is left wiped.",
    );
  }
  // The run can stop part way (before its drive is back, or after the wipe with the tab then closed):
  // the saved file is the way back, whatever is chosen after the wipe.
  if (r.save === undefined && !fileGiven) {
    throw new OpError(
      "E_BAD_REQUEST",
      "A bootloader update can stop part way (before the drive is back, or after the wipe), so the backup must be saved as a file first. Choose to save the backup.",
    );
  }
}

/** With an unknown Board-ID a local app file is refused before anything is asked. */
function refuseLocalApp(id: Identity, r: OtafixRequestNrf): void {
  if (r.install !== null) refuseUnverified(id, r.install);
}

async function askPlainSave(r: OtafixRequestNrf, ctx: RunCtx): Promise<void> {
  if (r.save !== undefined && r.passphrase === null) {
    await ask(ctx, {
      title: "Save without a passphrase?",
      body: `${PLAIN_BACKUP_WARNING}\n\nThe file is named PLAINTEXT. Keep it somewhere private.`,
    });
  }
}

export async function otafixUpdate(
  d: DeviceDriver,
  r: OtafixRequestNrf,
  s: Session,
  ctx: RunCtx,
): Promise<void> {
  if (!isNrf(d)) {
    throw new OpError("E_UNSUPPORTED", "Bootloader updates are for nRF52840 boards only.");
  }
  checkRequest(r, false);
  // Packages first: nothing is asked of the user for a request that cannot run.
  const all = updatersOf(d, r);
  let u = all[0];
  const wipe = wipeOf(d, r.wipe);
  // The drive as read before this run, if it was: the band and the other choices were made for it.
  const seen = d.bootInfoText;
  const asked = u.kind === "gdfu" || r.replaceGdfu === true;

  const id = await begin(
    d,
    "Update the bootloader",
    () =>
      `This replaces the bootloader of the ${d.board.name} with ${u.pinned.name} ${u.pinned.version} and wipes the node.${linkNote(d, u)} A full backup is taken first. Partway through you will be asked to ${hasReset(d) ? "double-press its reset button" : "open its bootloader drive by hand"}.`,
    ctx,
    (_d, identity) => {
      refuseLocalApp(identity, r);
      if (asked && seen !== null && d.bootInfoText !== seen) {
        throw new OpError(
          "E_REFUSED",
          "The bootloader drive differs from the one read before. Check your choices on the Bootloader tab and start again. Nothing was written.",
        );
      }
      u = pickUpdater(all, d.bootInfo?.boardId);
      if (u.kind === "otafix" && runsGdfu(d) && r.replaceGdfu !== true) {
        throw new OpError(
          "E_REFUSED",
          "This node runs GDFU, and OTAFIX would replace it. LoRa radio updates would stop working. Choose OTAFIX or GDFU on the Bootloader tab, then start again. Nothing was written.",
        );
      }
    },
  );
  const { kind, pinned, img: updater } = u;
  // 1. The checks, from INFO_UF2.TXT as identify read it.
  const info = d.bootInfoText;
  if (info === null) throw new OpError("E_BOOTLOADER", "The bootloader drive was not read.");
  let reinstall = false;
  if (u.kind === "gdfu") {
    const verdict = gdfuVerdict(d.board.name, info, u.pinned, r.reinstall === true);
    if (!verdict.ok) throw new OpError("E_BOOTLOADER", `${verdict.why} (${verdict.code})`);
    reinstall = verdict.plan.reinstall;
  } else {
    const verdict = otafixVerdict(d.board.name, info, u.pinned);
    if (!verdict.ok) throw new OpError("E_BOOTLOADER", `${verdict.why} (${verdict.code})`);
  }
  const app =
    r.install === null
      ? null
      : await prepareNrfImage(d, r.install, null, r.after === "restore", ctx);
  await askPlainSave(r, ctx);

  const run = new Run("otafix", d.board.name, ctx, kind);
  await run.exec(async () => {
    // 2. Full backup (maint gives the device id; the bond store is cross-checked).
    run.step("backup", false);
    const b = await takeBackup(d, id, s, ctx);
    run.setDevice(b.deviceId);
    try {
      if (b.partial === true && r.after === "restore") throw partialData();
      if (r.save !== undefined) {
        run.step("save backup", false);
        await saveBackup(b, r.passphrase ?? null, r.save, id.source, ctx);
      }
      // 3. Power.
      await ask(ctx, {
        title: "Keep it on USB power",
        body: `The bootloader is about to be replaced. Keep the ${d.board.name} plugged into USB and do not unplug it until this finishes: power lost while the bootloader is written needs an SWD probe to recover. Then bonds, /lfs${d.board.ext ? " and the external flash" : ""} are erased${r.after === "restore" ? " and written back from the backup" : ""}.`,
      });
    } catch (e) {
      await leaveNrf(d, ctx);
      throw e;
    }
    const saved = b.savedSha256 !== null;

    // 4. The updater (the driver waits out the MBR's copy of the new bootloader).
    run.setUnsent(reinstall);
    run.step("updater", true);
    await d.install(updater, ctx);
    run.setUnsent(false);

    // 5. With the app gone the new bootloader waits for an update: the user brings USB back.
    run.step(hasReset(d) ? "double-press reset" : "open the bootloader drive", true);
    await bringBackUsb(d, "The new bootloader is installed.", kind, saved, ctx);

    // 6. The new bootloader's drive.
    run.step("check bootloader", true);
    await d.identify(ctx);
    const nowText = d.bootInfoText;
    const why = nowText === null ? "The bootloader drive was not read." : notApplied(nowText, u);
    if (why !== null) {
      throw new OpError(
        "E_BOOTLOADER",
        `${why} The node is in its bootloader; your backup is in this tab.`,
      );
    }
    const installed = `Bootloader is now ${d.bootInfo?.version ?? pinned.version}.`;
    if (u.kind === "gdfu") {
      // The drive does not show the band. After a reinstall it also shows the same version as
      // before, so nothing read here tells the new build from the old one.
      const unconfirmed = `${installed} The drive does not show the radio band, so the ${u.pinned.band} MHz build that was sent cannot be confirmed from the drive.`;
      if (reinstall) {
        ctx.log(
          "warn",
          `${unconfirmed} If radio updates do not work, run "Reinstall to change the radio band" again.`,
        );
      } else ctx.log("info", unconfirmed);
    } else ctx.log("info", installed);

    // 6b. The drive (and maybe the port) was picked again: before the wipe, maint must report the
    // backup's device id, or a board picked by mistake would be wiped.
    run.step("check device", true);
    d.expectDevice(b.deviceId);
    let now: string;
    try {
      now = await d.learnDeviceId(ctx);
    } catch (e) {
      if (!(e instanceof DeviceError && e.code === "DEVICE_CHANGED")) throw e;
      now = "";
    }
    if (now.toUpperCase() !== b.deviceId.toUpperCase()) {
      await leaveNrf(d, ctx);
      throw new OpError(
        "E_DEVICE_MISMATCH",
        `The board in the bootloader now is not the one backed up (${b.deviceId}). Nothing was wiped; only the bootloader update was written, to the board backed up. Connect that board again and choose "Finish bootloader update" on the Bootloader tab.`,
      );
    }

    const data = b.files;
    await wipeAndInstall(
      d,
      run,
      { wipe, app, after: r.after, data, deviceId: b.deviceId, saved, boot: kind },
      ctx,
    );
  });
}

/**
 * Finish an update that stopped after the updater went on (E_OTAFIX_PAUSED, a closed tab, a
 * failure after step 4): the drive must show the pinned bootloader already.
 */
export async function otafixFinish(
  d: DeviceDriver,
  r: OtafixFinishRequestNrf,
  s: Session,
  ctx: RunCtx,
): Promise<void> {
  if (!isNrf(d)) {
    throw new OpError("E_UNSUPPORTED", "Bootloader updates are for nRF52840 boards only.");
  }
  checkRequest(r, r.archive !== undefined);
  const all = updatersOf(d, r);
  let u = all[0];
  // One kind and version in all of them: only the Board-ID differs, picked once the drive is read.
  const { kind, pinned } = u;
  // A stopped run is finished as what it was installing, never checked as the other bootloader.
  const stopped = journalRead();
  if (stopped !== null && stopped.op === "otafix" && stopped.board === d.board.name) {
    if (stopped.unsent === true) {
      throw new OpError(
        "E_REFUSED",
        'The GDFU reinstall stopped before the updater was sent, so it cannot be finished. Use "Reinstall to change the radio band" again. Nothing was written.',
      );
    }
    if (!BEFORE_UPDATER.includes(stopped.step) && bootKindOf(stopped) !== kind) {
      throw new OpError(
        "E_REFUSED",
        `The unfinished update was installing ${bootKindOf(stopped) === "gdfu" ? "GDFU" : "OTAFIX"}, not ${pinned.name}. Nothing was written.`,
      );
    }
  }
  const wipe = wipeOf(d, r.wipe);

  const id = await begin(
    d,
    "Finish the bootloader update",
    `The ${d.board.name} already has ${pinned.name} ${pinned.version}; this finishes the update.${kind === "gdfu" ? ` The drive does not show the radio band, so it is not checked. ${GDFU_RISK_TEXT}` : ""} It wipes the node${r.after === "restore" ? ", writes your identity and contacts back" : ""} and ${r.install === null ? "leaves the wipe tool in place of an app" : "installs the app"}. A full backup is taken first.`,
    ctx,
    (_d, identity) => {
      refuseLocalApp(identity, r);
      u = pickUpdater(all, d.bootInfo?.boardId);
    },
  );
  const info = d.bootInfoText;
  if (info === null) throw new OpError("E_BOOTLOADER", "The bootloader drive was not read.");
  const why = notApplied(info, u);
  if (why !== null) {
    throw new OpError(
      "E_BOOTLOADER",
      `${why} This node does not have the new bootloader yet; use "Update the bootloader" instead.`,
    );
  }
  // Evidence of a stopped run: the app area holds no app (blank, or one of the tools). A node that
  // runs an app is not "finished": that would wipe and roll back a working node.
  if (id.firmware !== "blank" && id.firmware !== "wipe" && id.firmware !== "maint") {
    throw new OpError(
      "E_REFUSED",
      `This ${d.board.name} runs an app, so it has no stopped bootloader update to finish. Nothing was written.`,
    );
  }
  const app =
    r.install === null
      ? null
      : await prepareNrfImage(d, r.install, null, r.after === "restore", ctx);
  await askPlainSave(r, ctx);
  // The journal of the stopped run names its device once that was known.
  const prior = journalRead();
  const priorDevice =
    prior !== null && prior.op === "otafix" && prior.board === d.board.name
      ? (prior.device ?? null)
      : null;
  // The file is opened (and its passphrase checked) before anything is written.
  const file =
    r.archive === undefined
      ? null
      : await openBackup(d, r.archive.bytes, r.archive.passphrase, ctx);

  // Copies of the data to put back, owned (and zeroed) here.
  const held: {
    data: Map<BackupFileName, Uint8Array> | null;
    earlier: Map<BackupFileName, Uint8Array> | null;
  } = { data: null, earlier: null };
  const run = new Run("otafix", d.board.name, ctx, kind);
  try {
    await run.exec(async () => {
      // An update is under way: a failure from here keeps the journal, so it can be finished.
      if (priorDevice !== null) run.setDevice(priorDevice);
      run.step("finish", true);
      // The device id first, so the backup this node had in the tab is copied before a new one
      // (which may replace it) is taken.
      const devId = (await d.learnDeviceId(ctx)).toUpperCase();
      if (priorDevice !== null && priorDevice !== devId) {
        throw new OpError(
          "E_DEVICE_MISMATCH",
          `The unfinished bootloader update was on device ${priorDevice}, but this is ${devId}. Nothing was wiped.`,
        );
      }
      run.setDevice(devId);
      const earlier = completeBackup(s, d.board.name, devId);
      held.earlier = earlier === null ? null : copyFiles(earlier.files);
      const partial = hasPartialData(devId);
      if (partial && r.after === "restore" && file === null && earlier === null) {
        throw partialData();
      }
      let saved = file !== null || (earlier !== null && earlier.savedSha256 !== null);

      run.step("finish backup", false);
      const b = await takeBackup(d, id, s, ctx);
      const nowBlank = present(d).every((f) => isBlank(b.files.get(f)));
      // Of a node that is wiped or holds only a part of its data, a new file would pass for its
      // backup: the complete one is what gets saved, unless it is in a file already.
      const gone = partial || (nowBlank && earlier !== null);
      const toSave = !gone ? b : saved ? null : (earlier ?? b);
      if (r.save !== undefined && toSave !== null) {
        run.step("finish save backup", false);
        await saveBackup(toSave, r.passphrase ?? null, r.save, id.source, ctx);
        saved = true;
      } else if (toSave === null) {
        ctx.log("info", "No new backup file: your complete backup is in a file already.");
      }

      // The earlier backup in the tab is used only when the node's data is gone (the run stopped
      // after the wipe) or partial; while the data is still there, it is what goes back.
      const fromTab = held.earlier;
      if (file !== null) {
        const from = (file.meta.device ?? "").toUpperCase();
        if (from !== b.deviceId.toUpperCase()) {
          throw new OpError(
            "E_DEVICE_MISMATCH",
            `This backup is from device ${file.meta.device ?? "unknown"}, but this is ${b.deviceId}. Nothing was wiped. Open the backup of this node, or finish without a file.`,
          );
        }
        if (!partial) {
          // The file is opened because the node's data is not to be trusted, and any backup of it
          // in this tab may be as incomplete: none of them goes back in its place later.
          for (const x of s.backups) {
            if (x.board === b.board && x.deviceId === b.deviceId) x.partial = true;
          }
        }
        held.data = copyFiles(file.files);
        ctx.log("info", "The data goes back from the backup file you opened.");
      } else if ((nowBlank || partial) && held.earlier !== null) {
        held.data = held.earlier;
        held.earlier = null;
        ctx.log("info", "The data goes back from the backup taken earlier in this tab.");
      } else {
        held.data = copyFiles(b.files);
        ctx.log("info", "The data goes back from the backup just taken.");
      }
      if (file !== null || held.data === fromTab) {
        // What was just read is not what goes back. Of a node known to be partial it is worth
        // nothing; otherwise it stays in the tab, but never as this node's complete backup.
        b.partial = true;
        if (partial && b.savedSha256 === null) {
          s.backups.splice(0, s.backups.length, ...s.backups.filter((x) => x !== b));
          for (const f of b.files.values()) f.fill(0);
        }
      }
      const data = held.data;
      if (r.after === "restore" && present(d).every((f) => isBlank(data.get(f)))) {
        ctx.log(
          "warn",
          "The data to put back is blank: the node had already been wiped. To put your identity and contacts back, use Restore with the backup file you saved once this finishes.",
        );
      }

      await wipeAndInstall(
        d,
        run,
        {
          wipe,
          app,
          after: r.after,
          data,
          deviceId: b.deviceId,
          saved,
          boot: kind,
        },
        ctx,
      );
    });
  } finally {
    if (file !== null) for (const f of file.files.values()) f.fill(0);
    if (held.data !== null) for (const f of held.data.values()) f.fill(0);
    if (held.earlier !== null) for (const f of held.earlier.values()) f.fill(0);
  }
}

/** Refused: the only data at hand is what a stopped run left on the node. */
function partialData(): OpError {
  return new OpError(
    "E_PARTIAL_DATA",
    "An earlier run stopped before all of this node's data was back, so the node holds only a part of it. Nothing was wiped. Open the backup file you saved before that to finish the update, or put the data back with Restore first.",
  );
}

function copyFiles(m: Map<BackupFileName, Uint8Array>): Map<BackupFileName, Uint8Array> {
  return new Map([...m].map(([k, v]) => [k, v.slice()]));
}

function isBlank(b: Uint8Array | undefined): boolean {
  return b === undefined || b.every((x) => x === 0xff);
}
