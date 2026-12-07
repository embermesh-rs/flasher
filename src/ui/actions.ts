// The action of each tab, as calls to the operations (src/ops). No DOM here: the app passes in
// the driver, session and run context, and tests pass in fakes.
import type { Release } from "../catalog/manifest";
import { localImage } from "../catalog/manifest";
import { installImages } from "../catalog/policy";
import type { ManifestFile } from "../catalog/types";
import type { DeviceDriver, RunCtx } from "../drivers/types";
import { OpError } from "../ops/common";
import { backup } from "../ops/backup";
import { erase, type EraseRequestWithSave } from "../ops/erase";
import { flash, type FlashRequestEsp } from "../ops/flash";
import { recover } from "../ops/recover";
import { restore } from "../ops/restore";
import type {
  BackupRequest,
  RecoverRequest,
  RestoreRequest,
  Session,
  SessionBackup,
} from "../ops/types";
import type { BackupFileName } from "../wasm/types";
import { formatSize } from "./format";
import type { SavedBackup, TabId, UiBoard, UiState } from "./state";
import { TAB_NAMES } from "./state";

/** The operations a tab can call. Production uses `realOps`. */
export interface Ops {
  flash(d: DeviceDriver, r: FlashRequestEsp, s: Session, ctx: RunCtx): Promise<void>;
  backup(d: DeviceDriver, r: BackupRequest, s: Session, ctx: RunCtx): Promise<SessionBackup>;
  restore(d: DeviceDriver, r: RestoreRequest, s: Session, ctx: RunCtx): Promise<void>;
  erase(d: DeviceDriver, r: EraseRequestWithSave, s: Session, ctx: RunCtx): Promise<void>;
  recover(d: DeviceDriver, r: RecoverRequest, s: Session, ctx: RunCtx): Promise<void>;
}

export const realOps: Ops = { flash, backup, restore, erase, recover };

export interface ActionInput {
  board: UiBoard;
  /** A copy of the UI state taken when the user clicked. */
  state: UiState;
  release: Release | null;
  driver: DeviceDriver;
  session: Session;
  ctx: RunCtx;
  /** Hands a finished backup file to the user (a save dialog or download). */
  save(name: string, bytes: Uint8Array): Promise<void>;
}

export interface ActionResult {
  /** Set when a backup file was saved. */
  backup: SavedBackup | null;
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

async function installRequest(i: ActionInput): Promise<FlashRequestEsp> {
  const { state: s, board, ctx } = i;
  if (s.src === "local") {
    if (s.local === null || !s.localAck) {
      throw new OpError(
        "E_NOT_ACKNOWLEDGED",
        "Choose a file and acknowledge that it is unverified.",
      );
    }
    ctx.log("warn", `Installing ${s.local.name}: not from a signed release, not verified.`);
    return {
      image: localImage(s.local.name, s.local.bytes, true),
      role: null,
      keepData: s.keep,
      ota: null,
    };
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
    return { image, role, keepData: s.keep, ota: otaImage };
  }
  const dfu = installImages(files, { name: board.id, chip: board.chip })[role];
  if (dfu === undefined) {
    throw new OpError(
      "E_BAD_IMAGE",
      `Release ${release.tag} has no ${role} image for ${board.name}.`,
    );
  }
  return { image: await release.fetchVerified(dfu, ctx.signal), role, keepData: s.keep };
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
 * `DeviceError`, `BackupError`, `ManifestError`); the caller turns that into a message.
 */
export async function runAction(
  tab: TabId,
  i: ActionInput,
  ops: Ops = realOps,
): Promise<ActionResult> {
  const { state: s, board, driver, session, ctx } = i;
  switch (tab) {
    case "install": {
      await ops.flash(driver, await installRequest(i), session, ctx);
      return { backup: null, wrote: true };
    }
    case "backup": {
      const saved: { name?: string; size?: number } = {};
      const b = await ops.backup(
        driver,
        {
          passphrase: s.enc ? s.pw1 : null,
          save: async (name, bytes) => {
            await i.save(name, bytes);
            saved.name = name;
            saved.size = bytes.length;
          },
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
      const esp = board.chip === "ESP32-S3";
      await ops.restore(
        driver,
        {
          archive: archiveOf(s),
          passphrase: passOf(s),
          mode: esp && bk.full ? "full" : "data-only",
          app: esp && bk.full ? "backup" : "keep",
          cloneIdentity: s.clone,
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
        req.save = (name, bytes) => i.save(name, bytes);
      }
      await ops.erase(driver, req, session, ctx);
      return { backup: null, wrote: true };
    }
    case "bootloader":
      throw new OpError(
        "E_UNSUPPORTED",
        "The bootloader update is not available in this build. Nothing was changed.",
      );
  }
}
