// The action of each tab, as calls to the operations (src/ops). No DOM here: the app passes in
// the driver, session and run context, and tests pass in fakes.
import type { Release } from "../catalog/manifest";
import { localImage } from "../catalog/manifest";
import { gdfuCandidates, installImages, otafixFor } from "../catalog/policy";
import type { GdfuBand, ManifestFile } from "../catalog/types";
import type { DeviceDriver, RunCtx } from "../drivers/types";
import { OpError, isNrf } from "../ops/common";
import { backup } from "../ops/backup";
import { erase, type EraseRequestWithSave } from "../ops/erase";
import { flash, type FlashRequestEsp } from "../ops/flash";
import {
  otafixFinish,
  otafixUpdate,
  type OtafixFinishRequestNrf,
  type OtafixRequestNrf,
} from "../ops/otafix";
import { recover } from "../ops/recover";
import { restore } from "../ops/restore";
import type {
  BackupRequest,
  RecoverRequest,
  RestoreRequest,
  FlashRequest,
  SaveFile,
  Session,
  SessionBackup,
} from "../ops/types";
import type { BackupFileName } from "../wasm/types";
import { formatSize } from "./format";
import { bootChoice, skipBackupChosen } from "./rules";
import type { SavedBackup, TabId, UiBoard, UiState } from "./state";
import { TAB_NAMES } from "./state";

/** The operations a tab can call. Production uses `realOps`. */
export interface Ops {
  flash(d: DeviceDriver, r: FlashRequestEsp, s: Session, ctx: RunCtx): Promise<void>;
  backup(d: DeviceDriver, r: BackupRequest, s: Session, ctx: RunCtx): Promise<SessionBackup>;
  restore(d: DeviceDriver, r: RestoreRequest, s: Session, ctx: RunCtx): Promise<void>;
  erase(d: DeviceDriver, r: EraseRequestWithSave, s: Session, ctx: RunCtx): Promise<void>;
  recover(d: DeviceDriver, r: RecoverRequest, s: Session, ctx: RunCtx): Promise<void>;
  otafix(d: DeviceDriver, r: OtafixRequestNrf, s: Session, ctx: RunCtx): Promise<void>;
  /** Finish an update that stopped after the new bootloader went on. */
  otafixFinish(d: DeviceDriver, r: OtafixFinishRequestNrf, s: Session, ctx: RunCtx): Promise<void>;
}

export const realOps: Ops = {
  flash,
  backup,
  restore,
  erase,
  recover,
  otafix: otafixUpdate,
  otafixFinish,
};

export interface ActionInput {
  board: UiBoard;
  /** A copy of the UI state taken when the user clicked. */
  state: UiState;
  release: Release | null;
  driver: DeviceDriver;
  session: Session;
  ctx: RunCtx;
  /** Hands a finished backup file to the user (a save dialog or download). */
  save: SaveFile;
  /** Install of the user's own file: which session backups it may rely on; absent: any. */
  accepts?: NonNullable<FlashRequest["accepts"]>;
}

export interface ActionResult {
  /** Set when a backup file was saved. */
  backup: SavedBackup | null;
  /**
   * Finishing a bootloader update: the file saved earlier that the run went by, in place of a new
   * one; null when its name is not known. Absent: there was none.
   */
  earlier?: string | null;
  /** True when the device was written to and its facts are out of date. */
  wrote: boolean;
}

/** What the run panel is titled while this tab runs. */
export function runTitle(tab: TabId, board: UiBoard): string {
  return `${TAB_NAMES[tab]} · ${board.name}`;
}

function entry(
  release: Release,
  board: string,
  kind: string,
  role: string,
  files: readonly ManifestFile[],
): ManifestFile {
  const f = files.find((x) => x.board === board && x.kind === kind && x.role === role);
  if (f === undefined) {
    throw new OpError(
      "E_BAD_IMAGE",
      `Release ${release.tag} has no ${kind} file for ${board} as ${role}.`,
    );
  }
  return f;
}

function requireRelease(r: Release | null): Release {
  if (r === null) {
    throw new OpError(
      "E_BAD_REQUEST",
      "No signed release is loaded, so there is nothing to install.",
    );
  }
  return r;
}

/** What the save callback handed out, for `savedAs`. */
interface Saved {
  name?: string;
  size?: number;
}

/** `i.save`, noting under which name the file was saved. */
function noteSave(i: ActionInput, saved: Saved): SaveFile {
  return async (name, bytes) => {
    const chosen = await i.save(name, bytes);
    saved.name = typeof chosen === "string" ? chosen : name;
    saved.size = bytes.length;
    return saved.name;
  };
}

/** The backup file a run saved on its way, or null when it saved none. */
function savedAs(
  i: ActionInput,
  saved: Saved,
  how: { enc: boolean; viaBootloader: boolean },
): SavedBackup | null {
  const b = i.session.current(i.board.id, null);
  return saved.name !== undefined && saved.size !== undefined && typeof b?.savedSha256 === "string"
    ? {
        boardId: i.board.id,
        name: saved.name,
        enc: how.enc,
        size: formatSize(saved.size),
        hash: b.savedSha256,
        viaBootloader: how.viaBootloader,
      }
    : null;
}

/** The user's own file as an image, or a refusal while the risk is not accepted. */
function ownImage(i: ActionInput): ReturnType<typeof localImage> {
  const { local, localAck } = i.state;
  if (local === null || !localAck) {
    throw new OpError("E_NOT_ACKNOWLEDGED", "Choose a file and acknowledge that it is unverified.");
  }
  i.ctx.log("warn", `Installing ${local.name}: not from a signed release, not verified.`);
  return localImage(local.name, local.bytes, true);
}

async function installRequest(i: ActionInput, saved: Saved): Promise<FlashRequestEsp> {
  const { state: s, board, ctx } = i;
  const have = i.session.current(board.id, board.deviceId === "" ? null : board.deviceId) !== null;
  const skipBackup = skipBackupChosen(board, s, have);
  if (s.src === "local") {
    const req: FlashRequestEsp = {
      image: ownImage(i),
      role: null,
      keepData: s.keep,
      ota: null,
      skipBackup,
    };
    if (i.accepts !== undefined) req.accepts = i.accepts;
    if (s.backupFirst) req.backupFirst = { passphrase: s.pw1, save: noteSave(i, saved) };
    return req;
  }
  const release = requireRelease(i.release);
  const role = s.role ?? board.defaultRole;
  const files = release.manifest.files;
  ctx.log("info", `Fetching ${role} for ${board.name} from ${release.tag} and checking it ...`);
  if (board.chip === "ESP32-S3") {
    const merged = entry(release, board.id, "esp-merged", role, files);
    const ota = entry(release, board.id, "esp-ota", role, files);
    const image = await release.fetchVerified(merged, ctx.signal);
    const otaImage = await release.fetchVerified(ota, ctx.signal);
    return { image, role, keepData: s.keep, ota: otaImage, skipBackup };
  }
  const dfu = installImages(files, { name: board.id, chip: board.chip })[role];
  if (dfu === undefined) {
    throw new OpError(
      "E_BAD_IMAGE",
      `Release ${release.tag} has no ${role} image for ${board.name}.`,
    );
  }
  return {
    image: await release.fetchVerified(dfu, ctx.signal),
    role,
    keepData: s.keep,
    skipBackup,
  };
}

function eraseFiles(board: UiBoard, s: UiState): BackupFileName[] {
  const has = (id: string): boolean => board.regions.some((r) => r.id === id);
  const out: BackupFileName[] = [];
  if (s.wipe.bonds && has("bonds")) out.push("bond.bin");
  if (s.wipe.lfs && has("lfs")) out.push("lfs.bin");
  if (s.wipe.ext && board.ext !== null) out.push("ext.bin");
  return out;
}

function archiveOf(s: UiState): Uint8Array {
  const bytes = s.bk?.bytes;
  if (bytes === undefined) throw new OpError("E_BAD_REQUEST", "Choose a backup file first.");
  return bytes;
}

function passOf(s: UiState): string | null {
  return s.bk?.encrypted === true ? s.rpass : null;
}

/**
 * Run the operation of `tab`. Rejects with whatever the operation threw (`OpError`,
 * `DeviceError`, `BackupError`, `ManifestError`); the caller turns that into a message. A node
 * that a refusal left in its loader starts its app again where it can (`startApp`), except when
 * Install stopped with a backup of it in this tab: a node that runs changes its data, and the
 * next try would need a new backup.
 */
export async function runAction(
  tab: TabId,
  i: ActionInput,
  ops: Ops = realOps,
): Promise<ActionResult> {
  try {
    return await run(tab, i, ops);
  } catch (e) {
    const id = i.board.deviceId === "" ? null : i.board.deviceId;
    if (tab !== "install" || i.session.current(i.board.id, id) === null) {
      await i.driver.startApp?.();
    }
    throw e;
  }
}

async function run(tab: TabId, i: ActionInput, ops: Ops): Promise<ActionResult> {
  const { state: s, board, driver, session, ctx } = i;
  switch (tab) {
    case "install": {
      const saved: Saved = {};
      await ops.flash(driver, await installRequest(i, saved), session, ctx);
      return { backup: savedAs(i, saved, { enc: true, viaBootloader: false }), wrote: true };
    }
    case "backup": {
      const saved: Saved = {};
      const b = await ops.backup(
        driver,
        {
          passphrase: s.enc ? s.pw1 : null,
          save: noteSave(i, saved),
        },
        session,
        ctx,
      );
      if (saved.name === undefined || saved.size === undefined || b.savedSha256 === null) {
        return { backup: null, wrote: false };
      }
      return {
        backup: {
          boardId: board.id,
          name: saved.name,
          enc: s.enc,
          size: formatSize(saved.size),
          hash: b.savedSha256,
          viaBootloader: false,
        },
        wrote: false,
      };
    }
    case "restore": {
      const bk = s.bk;
      if (bk === null) throw new OpError("E_BAD_REQUEST", "Choose a backup file first.");
      // ESP32-S3 and nRF54L15 back up one flat image (full.bin); nRF52 restores data, then an app:
      // the backup's own (its app.bin, through DFU) when "Everything" is chosen, else the node's.
      const esp = board.chip !== "nRF52840";
      const withApp = esp ? bk.full : bk.full && bk.hasApp === true;
      await ops.restore(
        driver,
        {
          archive: archiveOf(s),
          passphrase: passOf(s),
          mode: esp && bk.full ? "full" : "data-only",
          app: withApp ? "backup" : "keep",
          cloneIdentity: s.clone,
          name: bk.name,
        },
        session,
        ctx,
      );
      return { backup: null, wrote: true };
    }
    case "recover": {
      await ops.recover(driver, { archive: archiveOf(s), passphrase: passOf(s) }, session, ctx);
      return { backup: null, wrote: true };
    }
    case "erase": {
      const files = eraseFiles(board, s);
      const req: EraseRequestWithSave = { files };
      if (s.saveSafety) {
        req.passphrase = s.pw1;
        req.save = i.save;
      }
      await ops.erase(driver, req, session, ctx);
      return { backup: null, wrote: true };
    }
    case "bootloader": {
      const saved: Saved = {};
      const by: Pick<ActionResult, "earlier"> = {};
      const req = await otafixRequest(i, saved);
      if (finishingBoot(board, s)) {
        // A backup file opened on the Restore tab is where the data comes back from.
        const bytes = s.bk?.bytes;
        const fin: OtafixFinishRequestNrf = {
          ...req,
          goesBy: (name) => {
            by.earlier = name;
          },
        };
        if (bytes !== undefined) {
          fin.archive = { bytes, passphrase: passOf(s), name: s.bk?.name ?? "" };
        }
        await ops.otafixFinish(driver, fin, session, ctx);
      } else await ops.otafix(driver, req, session, ctx);
      return {
        backup: savedAs(i, saved, { enc: s.enc, viaBootloader: true }),
        ...by,
        wrote: true,
      };
    }
  }
}

function finishingBoot(board: UiBoard, s: UiState): boolean {
  return bootChoice(board, s) === "gdfu"
    ? board.gdfu?.finish === true
    : board.otafixFinish === true;
}

/**
 * The GDFU packages to run with: the chosen band's, or any band's to finish a run. One per
 * Board-ID: the operation takes the one for the drive it reads.
 */
function gdfuUpdaters(i: ActionInput, release: Release): [ManifestFile, ...ManifestFile[]] {
  const { state: s, board } = i;
  const g = board.gdfu;
  let band: GdfuBand | undefined;
  if (g?.finish !== true) {
    if (s.blBand === null) throw new OpError("E_BAD_REQUEST", "Choose a radio band first.");
    if (g?.tested !== true && !s.blAck) {
      throw new OpError(
        "E_NOT_ACKNOWLEDGED",
        "GDFU is not tested on this board: tick the box about the SWD probe first.",
      );
    }
    band = s.blBand;
  }
  const [first, ...rest] = gdfuCandidates(release.manifest.files, board.id, band);
  if (first === undefined) {
    throw new OpError(
      "E_BAD_IMAGE",
      `Release ${release.tag} has no GDFU package for ${board.name}${band === undefined ? "" : ` on ${band} MHz`}.`,
    );
  }
  return [first, ...rest];
}

/**
 * The Bootloader tab: the board's OTAFIX or GDFU updater, wipe tool and chosen app, all fetched and
 * checked. The app can also be the user's own file (`blFw` "local"), which starts fresh.
 */
async function otafixRequest(i: ActionInput, saved: Saved): Promise<OtafixRequestNrf> {
  const { state: s, board, ctx } = i;
  if (board.chip !== "nRF52840") {
    throw new OpError("E_UNSUPPORTED", "Bootloader updates are for nRF52840 boards only.");
  }
  const release = requireRelease(i.release);
  const files = release.manifest.files;
  // One package per bootloader Board-ID: take the one for the drive identify read.
  const driveId = isNrf(i.driver) ? i.driver.bootInfo?.boardId : undefined;
  const boot = bootChoice(board, s);
  const name = boot === "gdfu" ? "GDFU" : "OTAFIX";
  let updater: ManifestFile | null;
  let others: ManifestFile[] = [];
  if (boot === "gdfu") [updater, ...others] = gdfuUpdaters(i, release);
  else updater = otafixFor(files, board.id, driveId, board.otafixFinish === true);
  if (updater === null) {
    throw new OpError(
      "E_BAD_IMAGE",
      `Release ${release.tag} has no OTAFIX package for ${board.name}.`,
    );
  }
  const wipe = files.find((f) => f.kind === "wipe-dfu" && f.board === board.id);
  if (wipe === undefined) {
    throw new OpError("E_BAD_IMAGE", `Release ${release.tag} has no wipe tool for ${board.name}.`);
  }
  const own = s.blFw === "local" ? ownImage(i) : null;
  const role =
    s.blFw === "none" || s.blFw === "local" ? null : (s.blFw ?? s.role ?? board.defaultRole);
  let appEntry: ManifestFile | null = null;
  if (role !== null) {
    const e = installImages(files, { name: board.id, chip: board.chip })[role];
    if (e === undefined) {
      throw new OpError(
        "E_BAD_IMAGE",
        `Release ${release.tag} has no ${role} image for ${board.name}.`,
      );
    }
    appEntry = e;
  }
  ctx.log(
    "info",
    `Fetching the ${name} updater, wipe tool and app from ${release.tag} and checking them ...`,
  );
  const fetched = await release.fetchVerified(updater, ctx.signal);
  const otherUpdaters = [];
  for (const f of others) otherUpdaters.push(await release.fetchVerified(f, ctx.signal));
  const req: OtafixRequestNrf = {
    updater: fetched,
    wipe: await release.fetchVerified(wipe, ctx.signal),
    install: appEntry === null ? own : await release.fetchVerified(appEntry, ctx.signal),
    after: role === null ? "fresh" : s.blAfter,
  };
  if (otherUpdaters.length > 0) req.otherUpdaters = otherUpdaters;
  if (boot === "gdfu" && s.blReinstall) req.reinstall = true;
  // Only a choice the person made counts, never the preselection.
  if (boot === "otafix" && s.bootChoice === "otafix") req.replaceGdfu = true;
  if (s.blSave) {
    req.passphrase = s.enc ? s.pw1 : null;
    req.save = noteSave(i, saved);
  }
  return req;
}
