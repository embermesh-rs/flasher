// OTAFIX bootloader update (nRF52840), FLASHER-DESIGN.md "otafixUpdate":
//  1. The drive's Board-ID is the package's `boardId` or one of the stock `replacesBoardIds`, the
//     installed version is lower than the pinned one (an unreadable version only from a known
//     stock Board-ID), and the package's SoftDevice gives this board's app base.
//  2. A full backup (kept in the session; an encrypted save offered).
//  3. Confirm USB power.
//  4. DFU the updater.
//  5. Re-read the drive: INFO_UF2.TXT must show the pinned version and `boardId`.
//  6. DFU wipe.
//  7. DFU maint: each data region's SHA-256 must be that of all-0xFF.
//  8. Optionally write the backup's data back (ext, bond, lfs).
//  9. DFU the app; with no app, DFU wipe again (the node stays in its bootloader).
// Every image is checked before the first write.
import { PLAINTEXT_WARNING } from "../backup/archive";
import { VerifiedImage } from "../catalog/manifest";
import type { OtafixBootloader } from "../catalog/types";
import type { DeviceDriver, InstallImage, RunCtx } from "../drivers/types";
import type { BackupFileName, BootInfo } from "../wasm/types";
import {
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
import { sha256Hex } from "./session";
import type { OtafixRequest, Session } from "./types";

/** The base request plus the board's wipe package and an optional save of the backup. */
export type OtafixRequestNrf = OtafixRequest & {
  /** The board's wipe-dfu package from the same release. */
  wipe: VerifiedImage;
  /** With `save`: seal the step-2 backup with this passphrase (null: plaintext, after a warning). */
  passphrase?: string | null;
  save?: (name: string, bytes: Uint8Array) => Promise<void>;
};

/** Data files in restore order (identity last). */
const DATA_ORDER: readonly BackupFileName[] = ["ext.bin", "bond.bin", "lfs.bin"];

/**
 * The numbers of a version: every digit run of its first token that starts with a digit
 * ("UF2 Bootloader 0.9.2-OTAFIX2.1" gives [0, 9, 2, 2, 1]). Null when there is none.
 */
export function versionNumbers(text: string): number[] | null {
  const token = text.split(/\s+/).find((t) => /^v?\d/.test(t));
  if (token === undefined) return null;
  return Array.from(token.matchAll(/\d+/g), (m) => Number.parseInt(m[0], 10));
}

/**
 * Compare two version strings by their numbers (see `versionNumbers`); a version that is a
 * prefix of another is lower. Null when either has no version.
 */
export function compareVersions(a: string, b: string): number | null {
  const x = versionNumbers(a);
  const y = versionNumbers(b);
  if (x === null || y === null) return null;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = x[i];
    const q = y[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/** The app base a SoftDevice name implies: S140 6.x at 0x26000, S140 7.x at 0x27000. */
export function softdeviceAppBase(softdevice: string): number | null {
  const m = /^S140\s+v?(\d+)\./i.exec(softdevice.trim());
  if (m === null) return null;
  switch (m[1]) {
    case "6":
      return 0x26000;
    case "7":
      return 0x27000;
    default:
      return null;
  }
}

/** What the Bootloader tab shows and step 1 checks: null when the update may go ahead. */
export function otafixRefusal(
  board: { name: string; app: { addr: number } },
  info: BootInfo,
  pinned: OtafixBootloader,
): string | null {
  const stock = (pinned.replacesBoardIds ?? []).includes(info.boardId);
  if (info.boardId !== pinned.boardId && !stock) {
    const ids = [pinned.boardId, ...(pinned.replacesBoardIds ?? [])].join(", ");
    return `The bootloader reports Board-ID ${info.boardId}, but this ${pinned.name} package is for ${ids}.`;
  }
  const order = compareVersions(info.version, pinned.version);
  // An unreadable version is accepted only from a known stock bootloader (by its Board-ID).
  if (order === null && !stock) {
    return `The installed bootloader version (${info.version}) cannot be compared with ${pinned.version}.`;
  }
  if (order !== null && order >= 0) {
    return `The installed bootloader (${info.version}) is ${order === 0 ? "already" : "newer than"} ${pinned.name} ${pinned.version}. Nothing to do.`;
  }
  const base = softdeviceAppBase(pinned.softdevice);
  if (base !== board.app.addr) {
    return `${pinned.name} ${pinned.version} comes with SoftDevice ${pinned.softdevice}, which does not match the ${board.name}'s app base 0x${board.app.addr.toString(16)}: its backup and release images would no longer fit.`;
  }
  return null;
}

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
  const info = d.bootInfo;
  if (info === null) throw new OpError("E_BOOTLOADER", "The bootloader drive was not read.");
  const why = otafixRefusal(d.board, info, pinned);
  if (why !== null) throw new OpError("E_BOOTLOADER", why);
  const app =
    r.install === null
      ? null
      : await prepareNrfImage(d, r.install, null, r.after === "restore", ctx);
  if (r.save !== undefined && r.passphrase === null) {
    await ask(ctx, {
      title: "Save without a passphrase?",
      body: `${PLAINTEXT_WARNING}\n\nThe file is named PLAINTEXT. Keep it somewhere private.`,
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
    const now = d.bootInfo;
    if (now === null || compareVersions(now.version, pinned.version) !== 0) {
      throw new OpError(
        "E_BOOTLOADER",
        `After the update the bootloader reports ${now?.version ?? "nothing"}, not ${pinned.name} ${pinned.version}. The node is in its bootloader; your backup is in this tab.`,
      );
    }
    if (now.boardId !== pinned.boardId) {
      throw new OpError(
        "E_BOOTLOADER",
        `After the update the bootloader reports Board-ID ${now.boardId}, not ${pinned.boardId}.`,
      );
    }
    ctx.log("info", `Bootloader is now ${now.version}.`);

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
