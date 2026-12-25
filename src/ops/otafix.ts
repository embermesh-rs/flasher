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
// on the drive; a backup is taken again, then steps 7 to 10. The data to put back is the file the
// user opened, else the stopped run's own backup in this tab, else the user is asked (unproven.ts):
// a node with a stopped update has no app, so nothing on it proves that its data is complete.
import { PLAIN_BACKUP_WARNING } from "../backup/archive";
import { VerifiedImage } from "../catalog/manifest";
import { gdfuPin } from "../catalog/policy";
import type { BootKind, GdfuBootloader, OtafixBootloader } from "../catalog/types";
import type { AppVerdict } from "../drivers/nrf52/app-proof";
import {
  GDFU_RISK_TEXT,
  UNPLUG_OTHERS_TEXT,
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
  deviceIdOf,
  hasNoApp,
  isNrf,
  leaveNrf,
  saveBackup,
  takeBackup,
  unproven,
  type NrfDriver,
} from "./common";
import { nrfZip, prepareNrfImage, refuseUnverified } from "./flash";
import { gdfuNotApplied, gdfuVerdict } from "./gdfu-rules";
import { opsDeps } from "./deps";
import { otafixNotApplied, otafixVerdict } from "./otafix-rules";
import {
  backupForFinish,
  bootKindOf,
  clearForFinish,
  fileForFinish,
  isWiped,
  journalRead,
  markForFinish,
  sha256Hex,
  type JournalEntry,
} from "./session";
import type { OtafixRequest, SaveFile, Session, SessionBackup } from "./types";
import {
  askForData,
  checkFile,
  dropBackup,
  fromNode,
  holdsAllOf,
  nameForFinish,
  openBackup,
  type OpenedFile,
} from "./unproven";

/** The base request plus the board's wipe package and an optional save of the backup. */
export type OtafixRequestNrf = OtafixRequest & {
  /** The board's wipe-dfu package from the same release. */
  wipe: VerifiedImage;
  /**
   * Required with `save`: seal the step-2 backup with this passphrase (null: plaintext, after a
   * warning).
   */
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
  archive?: { bytes: Uint8Array; passphrase: string | null; name?: string };
  /**
   * Called before the wipe when an earlier backup file stands for the node's data, so this run
   * saves none: with the file's name, or null when that is not known.
   */
  goesBy?: (name: string | null) => void;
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
 * that kind's pinned bootloader. The node must hold no whole app (`app`; null: not known now, as
 * after a second cut, and then the journal alone says), and the journal must not name a stopped run
 * of another device or bootloader. A board that is offered no new update
 * (`offersUpdate` false) also needs the journal's own stopped run, and so does a node whose app
 * may well be complete: most of those have nothing to finish.
 */
export function otafixFinishOnDrive(
  e: JournalEntry | null,
  board: string,
  app: AppVerdict | null,
  current: boolean,
  offersUpdate: boolean,
  deviceId: string | null = null,
  kind: BootKind = "otafix",
): boolean {
  if (!current || app?.proven === true) return false;
  const stopped = otafixResumable(e, board, deviceId, kind);
  if (app === null) return stopped;
  if (!offersUpdate || app.why === "not-seen-running" || app.why === "unknown") return stopped;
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

/** Where the data is that goes back when a stopped run is finished: `opened` is a file's name. */
type Held = "tab" | "saved" | { opened: string };

function heldText(held: Held): string {
  if (held === "tab") return "Your backup is held in this tab, so keep the tab open.";
  if (held === "saved") return "Your backup is held in this tab and in the file you saved.";
  const file = held.opened === "" ? "the backup file" : `${held.opened}, the file`;
  return `Keep ${file} you opened: the page asks for it again.`;
}

/** The same for what `markForFinish` was given. `b`: the backup in this tab; `file`: opened now. */
function heldAt(
  from: SessionBackup | string | null,
  file: OpenedFile | null,
  b: SessionBackup,
): Held {
  if (typeof from === "string") return { opened: from };
  if (file !== null) return { opened: file.name };
  return b.savedSha256 !== null ? "saved" : "tab";
}

/** The run stopped while the node waits for an update on its own link: safe, finished later. */
function paused(d: NrfDriver, boot: BootKind, held: Held): OpError {
  const name = d.board.name;
  return new OpError(
    "E_OTAFIX_PAUSED",
    `Stopped with the new bootloader installed. ${noAppText(name, boot)} To finish later: ${lower(doublePressText(name))} so its USB drive appears, press Connect, then choose "Finish bootloader update" on the Bootloader tab. ${heldText(held)}`,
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
  held: Held,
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
      throw paused(d, boot, held);
    }
    checkAbort(ctx);
    const back = await d.waitBootloader(ctx, {
      pick: true,
      purpose: `Choose the ${name}'s bootloader port in the list, then press Connect. ${UNPLUG_OTHERS_TEXT} If it is not listed, close this list and try ${reset ? "the double-press " : ""}again.`,
    });
    if (back) return;
    const again = await ctx.ui.confirm({
      title: "Didn't work? Try again",
      body: `The ${name}'s USB drive did not appear. ${reset ? "The two presses must come within half a second of each other: quick, but each one a full press." : "It can take several tries."} Try again, or stop here and finish later.\n\n${noAppText(name, boot)}`,
      action: "Try again",
    });
    checkAbort(ctx);
    if (!again) throw paused(d, boot, held);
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
    data: ReadonlyMap<BackupFileName, Uint8Array>;
    held: Held;
    boot: BootKind;
  },
  ctx: RunCtx,
): Promise<void> {
  // 7. Wipe; it resets into UF2 mode, or the user brings USB back.
  run.step("wipe", true);
  await d.install(o.wipe, ctx);
  await bringBackUsb(d, "The wipe tool has run.", o.boot, o.held, ctx);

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
        `${f} is not blank after the wipe. The node is in the maint tool. ${heldText(o.held)}`,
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
  }

  // 10. The app, or the wipe tool again.
  if (o.app !== null) {
    run.step("install", true);
    // Checked blank above, and the data that was to go back is there.
    await d.install(o.app, ctx, { settled: true });
  } else {
    run.step("wipe again", true);
    await d.install(o.wipe, ctx, { settled: true });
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

/** What the backup is sealed with; null only when a plaintext file was asked for in so many words. */
function passphraseOf(r: OtafixRequestNrf): string | null {
  if (r.passphrase === undefined) {
    throw new OpError(
      "E_BAD_REQUEST",
      "The backup file needs a passphrase, or a choice to save it without one.",
    );
  }
  return r.passphrase;
}

function checkRequest(r: OtafixRequestNrf, fileGiven: boolean): void {
  if (r.install === null && r.after === "restore") {
    throw new OpError(
      "E_BAD_REQUEST",
      "Putting the data back needs an app to install; with no app the node is left wiped.",
    );
  }
  if (r.save !== undefined) passphraseOf(r);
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

  /** The backup file opened instead of the node's own data, when that is unproven. */
  let file: OpenedFile | null = null;
  const run = new Run("otafix", d.board, ctx, kind);
  const work = async (): Promise<void> => {
    // 2. Full backup (maint gives the device id; the bond store is cross-checked).
    run.step("backup", false);
    const b = await takeBackup(d, id, s, ctx);
    run.setDevice(b.deviceId);
    const doubt = unproven(d, id);
    try {
      if (doubt !== null && r.after === "restore") {
        const wiped = isWiped(b);
        const o = { step: "update", why: doubt, deviceId: b.deviceId, wiped } as const;
        file = await askForData(d, o, ctx);
      }
      if (r.save !== undefined) {
        run.step("save backup", false);
        await saveOwn(b, r, r.save, id.source, ctx);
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
    // Unproven data counts once the user goes on with it. To start fresh is no word on it, and an
    // empty node has none: a file opened before (`used`) then stays the way back.
    const used = fileForFinish(s, b.board, b.deviceId);
    const good = doubt === null || (r.after === "restore" && !isWiped(b));
    const from = file !== null ? nameForFinish(d, file, used) : good ? b : used;
    markForFinish(s, b.board, b.deviceId, from);
    const held = heldAt(from, file, b);

    // 4. The updater (the driver waits out the MBR's copy of the new bootloader).
    run.setUnsent(reinstall);
    run.step("updater", true);
    await d.install(updater, ctx);
    run.setUnsent(false);

    // 5. With the app gone the new bootloader waits for an update: the user brings USB back.
    run.step(hasReset(d) ? "double-press reset" : "open the bootloader drive", true);
    await bringBackUsb(d, "The new bootloader is installed.", kind, held, ctx);

    // 6. The new bootloader's drive.
    run.step("check bootloader", true);
    await d.identify(ctx);
    const nowText = d.bootInfoText;
    const why = nowText === null ? "The bootloader drive was not read." : notApplied(nowText, u);
    if (why !== null) {
      throw new OpError("E_BOOTLOADER", `${why} The node is in its bootloader. ${heldText(held)}`);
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

    const data = file?.files ?? b.files;
    await wipeAndInstall(d, run, { wipe, app, after: r.after, data, held, boot: kind }, ctx);
    clearForFinish(s, b.board, b.deviceId);
  };
  try {
    await run.exec(work);
  } finally {
    dropBackup(file);
  }
}

/** Save what the node held as a file; an erased one is nothing to keep. */
async function saveOwn(
  b: SessionBackup,
  r: OtafixRequestNrf,
  save: SaveFile,
  source: string,
  ctx: RunCtx,
): Promise<void> {
  if (b.unverified !== undefined && isWiped(b)) {
    ctx.log("info", "The node holds no data, so no backup file is saved.");
    return;
  }
  await saveBackup(b, passphraseOf(r), save, source, ctx);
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
  const other = notApplied(info, u);
  if (other !== null) {
    throw new OpError(
      "E_BOOTLOADER",
      `${other} This node does not have the new bootloader yet; use "Update the bootloader" instead.`,
    );
  }
  // A node with a complete app is not "finished": that would wipe a node that works.
  const why = unproven(d, id);
  if (why === null) {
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
  let file: OpenedFile | null =
    r.archive === undefined
      ? null
      : {
          ...(await openBackup(d, r.archive.bytes, r.archive.passphrase, ctx)),
          name: r.archive.name ?? "",
        };

  /** Everything up to the wipe: checks the node, backs it up, and settles which data goes back. */
  const settle = async (
    run: Run,
  ): Promise<{ data: ReadonlyMap<BackupFileName, Uint8Array>; held: Held }> => {
    const devId = (await d.learnDeviceId(ctx)).toUpperCase();
    if (priorDevice !== null && priorDevice !== devId) {
      throw new OpError(
        "E_DEVICE_MISMATCH",
        `The unfinished bootloader update was on device ${priorDevice}, but this is ${devId}. Nothing was wiped. To finish this node, open this page in a new tab. Choose Disconnect here first.`,
      );
    }
    run.setDevice(devId);
    if (file !== null && !fromNode(file, devId)) {
      throw new OpError(
        "E_DEVICE_MISMATCH",
        `This backup is from device ${file.meta.device ?? "unknown"}, but this is ${devId}. Nothing was wiped. Open the backup of this node, or finish without a file.`,
      );
    }

    run.step("finish backup", false);
    const now = await takeBackup(d, id, s, ctx);
    const mine = backupForFinish(s, d.board.name, devId);
    const own = mine !== null && holdsAllOf(mine, now) ? mine : null;
    const used = fileForFinish(s, d.board.name, devId);

    // The file, this run's own backup, or what the user says.
    const back = r.after === "restore";
    if (back) {
      const o = { step: "finish", why, deviceId: devId } as const;
      if (file !== null) file = await checkFile(d, file, file.name, o, ctx);
      else if (own === null) file = await askForData(d, { ...o, wiped: isWiped(now), used }, ctx);
    }
    const kept = own ?? now;
    if (own !== null && own.savedSha256 !== null) r.goesBy?.(own.savedName ?? null);
    else if (own === null && used !== null && isWiped(now)) r.goesBy?.(used === "" ? null : used);
    if (r.save !== undefined && kept.savedSha256 === null) {
      run.step("finish save backup", false);
      await saveOwn(kept, r, r.save, id.source, ctx);
    }
    // Before the wipe: once it has run, an older backup that did not fit the node fits it again.
    // To start fresh puts nothing back, not from a file open on the Restore tab either, and an
    // empty node has nothing to give: neither takes the place of what was known before.
    const opened = back ? file : null;
    const from =
      opened !== null
        ? nameForFinish(d, opened, used)
        : (own ?? (back && !isWiped(now) ? now : used));
    markForFinish(s, d.board.name, devId, from);
    const held = heldAt(from, opened, kept);
    if (!back) return { data: kept.files, held };
    if (opened !== null) {
      ctx.log("info", "The data goes back from the backup file you opened.");
      return { data: opened.files, held };
    }
    ctx.log(
      "info",
      `The data goes back from ${own !== null ? "the backup this update took in this tab" : "what is on the node now"}.`,
    );
    if (isWiped(kept)) {
      ctx.log(
        "warn",
        `The node had already been wiped, so there is nothing to put back. To get your identity and contacts back, use Restore with ${used === null || used === "" ? "the backup file you opened for the bootloader update" : used} once this finishes.${used === null ? " If you opened none, use the one that the update had you save." : ""}`,
      );
    }
    return { data: kept.files, held };
  };

  const run = new Run("otafix", d.board, ctx, kind);
  try {
    await run.exec(async () => {
      // An update is under way: a failure from here keeps the journal, so it can be finished.
      if (priorDevice !== null) run.setDevice(priorDevice);
      run.step("finish", true);
      let use: Awaited<ReturnType<typeof settle>>;
      try {
        use = await settle(run);
      } catch (e) {
        // An app that may be complete goes back in the place of the maint tool.
        if (!hasNoApp(id)) await leaveNrf(d, ctx);
        throw e;
      }
      await wipeAndInstall(d, run, { wipe, app, after: r.after, ...use, boot: kind }, ctx);
      clearForFinish(s, d.board.name, deviceIdOf(d, id));
    });
  } finally {
    dropBackup(file);
  }
}
