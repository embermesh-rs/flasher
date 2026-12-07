// OTAFIX bootloader update (nRF52840), FLASHER-DESIGN.md "otafixUpdate":
//  1. em-web's otafixCheck (src/ops/otafix-rules.ts): the drive's Board-ID is the package's
//     `boardId` or a stock `replacesBoardIds`, the installed version is lower than the pinned one,
//     and the package's SoftDevice gives this board's app base. The updater package holds one
//     bootloader image with the unlock revision (sent with START mode "bootloader").
//  2. A full backup (kept in the session; an encrypted save offered).
//  3. Confirm USB power.
//  4. DFU the updater.
//  5. Re-read the drive: INFO_UF2.TXT must show the pinned version and `boardId`
//     (otafixAfterCheck); maint must then report the backup's device id.
//  6. DFU wipe.
//  7. DFU maint: each data region's SHA-256 must be that of all-0xFF.
//  8. Optionally write the backup's data back (ext, bond, lfs).
//  9. DFU the app; with no app, DFU wipe again (the node stays in its bootloader).
// Every image is checked before the first write.
import { PLAIN_BACKUP_WARNING } from "../backup/archive";
import { VerifiedImage } from "../catalog/manifest";
import type { OtafixBootloader } from "../catalog/types";
import { DeviceError, type DeviceDriver, type InstallImage, type RunCtx } from "../drivers/types";
import type { BackupFileName } from "../wasm/types";
import {
  DATA_ORDER,
  OpError,
  Run,
  ask,
  begin,
  isNrf,
  leaveNrf,
  saveBackup,
  takeBackup,
  type NrfDriver,
} from "./common";
import { nrfZip, prepareNrfImage } from "./flash";
import { otafixNotApplied, otafixVerdict } from "./otafix-rules";
import { sha256Hex } from "./session";
import type { OtafixRequest, Session } from "./types";

/** The base request plus the board's wipe package and an optional save of the backup. */
export type OtafixRequestNrf = OtafixRequest & {
  /** The board's wipe-dfu package from the same release. */
  wipe: VerifiedImage;
  /** With `save`: seal the step-2 backup with this passphrase (null: plaintext, after a warning). */
  passphrase?: string | null;
  /** Save the step-2 backup as a file. Required with `after: "fresh"`. */
  save?: (name: string, bytes: Uint8Array) => Promise<void>;
};

function updaterOf(
  d: NrfDriver,
  r: OtafixRequestNrf,
): {
  pinned: OtafixBootloader;
  img: InstallImage;
} {
  const u = r.updater;
  if (!(u instanceof VerifiedImage)) {
    throw new OpError(
      "E_REFUSED",
      "A bootloader update is only installed from a signed release, never from a local file.",
    );
  }
  const e = u.entry;
  if (e.kind !== "otafix-dfu" || e.board !== d.board.name || e.bootloader === undefined) {
    throw new OpError("E_BAD_IMAGE", `${e.path} is not the OTAFIX updater for ${d.board.name}.`);
  }
  return { pinned: e.bootloader, img: nrfZip(u, "otafix") };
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

export async function otafixUpdate(
  d: DeviceDriver,
  r: OtafixRequestNrf,
  s: Session,
  ctx: RunCtx,
): Promise<void> {
  if (!isNrf(d)) {
    throw new OpError("E_UNSUPPORTED", `The OTAFIX bootloader is for nRF52840 boards only.`);
  }
  if (r.install === null && r.after === "restore") {
    throw new OpError(
      "E_BAD_REQUEST",
      "Putting the data back needs an app to install; with no app the node is left wiped.",
    );
  }
  if (r.after === "fresh" && r.save === undefined) {
    throw new OpError(
      "E_BAD_REQUEST",
      "Starting fresh erases the node's identity and contacts for good, so the backup must be saved as a file first. Choose to save the backup.",
    );
  }
  // Packages first: nothing is asked of the user for a request that cannot run.
  const { pinned, img: updater } = updaterOf(d, r);
  const wipe = wipeOf(d, r.wipe);

  const id = await begin(
    d,
    "Update the bootloader",
    `This replaces the bootloader of the ${d.board.name} with ${pinned.name} ${pinned.version} and wipes the node. A full backup is taken first.`,
    ctx,
  );
  // 1. The checks, from INFO_UF2.TXT as identify read it.
  const info = d.bootInfoText;
  if (info === null) throw new OpError("E_BOOTLOADER", "The bootloader drive was not read.");
  const verdict = otafixVerdict(d.board.name, info, pinned);
  if (!verdict.ok) throw new OpError("E_BOOTLOADER", `${verdict.why} (${verdict.code})`);
  const app =
    r.install === null
      ? null
      : await prepareNrfImage(d, r.install, null, r.after === "restore", ctx);
  if (r.save !== undefined && r.passphrase === null) {
    await ask(ctx, {
      title: "Save without a passphrase?",
      body: `${PLAIN_BACKUP_WARNING}\n\nThe file is named PLAINTEXT. Keep it somewhere private.`,
    });
  }

  const run = new Run("otafix", d.board.name, ctx);
  await run.exec(async () => {
    // 2. Full backup (maint gives the device id; the bond store is cross-checked).
    run.step("backup", false);
    const b = await takeBackup(d, id, s, ctx);
    try {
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

    // 4. The updater.
    run.step("updater", true);
    await d.install(updater, ctx);

    // 5. The new bootloader's drive.
    run.step("check bootloader", true);
    await d.identify(ctx);
    const nowText = d.bootInfoText;
    const notApplied =
      nowText === null ? "The bootloader drive was not read." : otafixNotApplied(nowText, pinned);
    if (notApplied !== null) {
      throw new OpError(
        "E_BOOTLOADER",
        `${notApplied} The node is in its bootloader; your backup is in this tab.`,
      );
    }
    ctx.log("info", `Bootloader is now ${d.bootInfo?.version ?? pinned.version}.`);

    // 5b. The drive (and maybe the port) was picked again: before the wipe, maint must report the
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
        `The board in the bootloader now is not the one backed up (${b.deviceId}). Nothing was wiped; only the bootloader update was written, to the board backed up. Connect that board again and finish with Restore.`,
      );
    }

    // 6. Wipe.
    run.step("wipe", true);
    await d.install(wipe, ctx);

    // 7. Blank check through maint.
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

    // 8. Data back.
    if (r.after === "restore") {
      run.step("restore data", true);
      const writes = files.flatMap((f) => {
        const data = b.files.get(f);
        return data === undefined ? [] : [{ file: f, data }];
      });
      await d.writeData(writes, ctx);
    }

    // 9. The app, or the wipe tool again.
    if (app !== null) {
      run.step("install", true);
      await d.install(app, ctx);
    } else {
      run.step("wipe again", true);
      await d.install(wipe, ctx);
      ctx.log(
        "info",
        "The node is blank in its bootloader: its UF2 drive shows and it runs nothing until you install firmware.",
      );
    }
  });
}
