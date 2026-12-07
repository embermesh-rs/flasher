// Flash: install a release image (or a local one, with checks) on a node.
import { VerifiedImage } from "../catalog/manifest";
import type { DeviceDriver, Identity, InstallImage, RunCtx } from "../drivers/types";
import type { BackupFileName, EspReleaseLayout, Region, Verdict } from "../wasm/types";
import { OpError, Run, ask, begin, fromEm, isEsp, sessionBackupFor, tableOf } from "./common";
import { opsDeps } from "./deps";
import type { FlashRequest, ImageSource, Session, SessionBackup } from "./types";

/** `FlashRequest` plus the release's `.ota` file, which the base contract has no field for. */
export type FlashRequestEsp = FlashRequest & { ota?: VerifiedImage | null };

/** True when the write needs a session backup first (design, "Safety ordering"). */
export function needsBackup(image: ImageSource, keepData: boolean, id: Identity): boolean {
  return !(image instanceof VerifiedImage && keepData && id.firmware === "embermesh");
}

function checkAcknowledged(image: ImageSource): void {
  if (image instanceof VerifiedImage) return;
  const given: unknown = image.acknowledged;
  if (given !== true) {
    throw new OpError(
      "E_NOT_ACKNOWLEDGED",
      "This file is not from a signed release. Acknowledge the risk before using it.",
    );
  }
}

function sub(b: Uint8Array, addr: number, len: number): Uint8Array {
  if (addr < 0 || len < 0 || addr + len > b.length) {
    throw new OpError("E_BAD_IMAGE", "The image is shorter than its layout says.");
  }
  return b.subarray(addr, addr + len);
}

function verifiedEsp(
  d: DeviceDriver,
  image: VerifiedImage,
  role: string | null,
  ota: VerifiedImage | null,
): InstallImage {
  const deps = opsDeps();
  const board = d.board.name;
  if (image.entry.kind !== "esp-merged") {
    throw new OpError("E_BAD_IMAGE", `${image.entry.path} is not an ESP32-S3 merged image.`);
  }
  if (image.entry.board !== board) {
    throw new OpError(
      "E_BOARD_MISMATCH",
      `${image.entry.path} is for ${image.entry.board ?? "no board"}, not ${board}.`,
    );
  }
  const want = role ?? image.entry.role;
  let layout: EspReleaseLayout;
  try {
    layout = deps.em.espReleaseLayout(board, image.bytes);
  } catch (e) {
    throw fromEm(e, "E_BAD_IMAGE", "The release image has an unexpected layout");
  }
  let app: Uint8Array;
  if (ota !== null) {
    if (ota.entry.kind !== "esp-ota" || ota.entry.board !== board) {
      throw new OpError("E_BAD_IMAGE", `${ota.entry.path} is not an OTA package for ${board}.`);
    }
    if (want === null || ota.entry.role !== want) {
      throw new OpError("E_BAD_IMAGE", "The OTA package is for a different role than the image.");
    }
    try {
      const info = deps.em.verifyOta(ota.bytes, board, want, deps.otaPubkey);
      app = sub(ota.bytes, info.bodyOffset, info.bodyLen);
    } catch (e) {
      throw fromEm(e, "E_BAD_IMAGE", "The OTA package did not verify");
    }
  } else {
    app = sub(image.bytes, layout.appInMerged.addr, layout.appInMerged.len);
  }
  if (app.length === 0 || app.length > layout.appSlot.len) {
    throw new OpError("E_BAD_IMAGE", "The app does not fit its slot.");
  }
  return {
    kind: "esp",
    writes: [
      { addr: layout.boot.addr, data: sub(image.bytes, layout.boot.addr, layout.boot.len) },
      { addr: layout.appSlot.addr, data: app },
    ],
    blankOtadata: layout.otadata,
  };
}

async function localEsp(
  d: DeviceDriver,
  image: Extract<ImageSource, { verified: false }>,
  backup: SessionBackup | null,
  ctx: RunCtx,
): Promise<InstallImage> {
  let v: Verdict;
  try {
    v = opsDeps().em.checkForeign(d.board.name, image.bytes, tableOf(backup));
  } catch (e) {
    throw fromEm(e, "E_BAD_IMAGE", "The file could not be checked");
  }
  if (v.refusals.length > 0) {
    const why = v.refusals.map((r) => `${r.code}: ${r.detail}`).join("\n");
    throw new OpError("E_REFUSED", `This file cannot be installed.\n${why}`);
  }
  if (v.plan === null) {
    throw new OpError(
      "E_REFUSED",
      v.needsNodeTable
        ? "This is an app without a partition table, and no backup of this node's table is available."
        : "This file has no install plan.",
    );
  }
  await ask(ctx, {
    title: "Install an unverified file",
    body: `${image.name} is not from a signed release. Nobody has checked it. It can stop the node from working or expose its keys.${
      v.warnings.length > 0 ? `\n\n${v.warnings.map((w) => w.detail).join("\n")}` : ""
    }`,
  });
  for (const c of v.confirm) {
    await ask(ctx, {
      title: c === "ReplaceBootloader" ? "Replace the bootloader" : "Board not confirmed",
      body:
        c === "ReplaceBootloader"
          ? "This file replaces the bootloader and partition table. Your backup is the way back."
          : `The file does not say which board it is for. Continue only if it was built for ${d.board.name}.`,
    });
  }
  const writes: { addr: number; data: Uint8Array }[] = [];
  let blankOtadata: Region | null = null;
  for (const st of v.plan.steps) {
    if (st.kind === "write") {
      writes.push({ addr: st.addr, data: sub(image.bytes, st.from, st.len) });
    } else if (st.kind === "eraseOtadata") {
      blankOtadata = { addr: st.addr, len: st.len };
    } else {
      throw new OpError("E_REFUSED", "This plan is not for an ESP32-S3.");
    }
  }
  return { kind: "esp", writes, blankOtadata };
}

/**
 * Build the install for an ESP image. Refuses before any write. Shared with restore.
 * `backup` is the session backup (its table is the node's table for an app-only file).
 */
export async function prepareEspImage(
  d: DeviceDriver,
  image: ImageSource,
  role: string | null,
  ota: VerifiedImage | null,
  backup: SessionBackup | null,
  ctx: RunCtx,
): Promise<InstallImage> {
  checkAcknowledged(image);
  if (image instanceof VerifiedImage) return verifiedEsp(d, image, role, ota);
  return localEsp(d, image, backup, ctx);
}

function dataFiles(d: DeviceDriver): BackupFileName[] {
  const have = d.board.backupFiles.map((f) => f.name);
  return (["bond.bin", "lfs.bin"] as const).filter((n) => have.includes(n));
}

export async function flash(
  d: DeviceDriver,
  r: FlashRequestEsp,
  s: Session,
  ctx: RunCtx,
): Promise<void> {
  const id = await begin(
    d,
    "Install firmware",
    `This will write firmware to the ${d.board.name} you connected.`,
    ctx,
  );
  if (!isEsp(d)) {
    throw new OpError("E_UNSUPPORTED", `Installing on ${d.board.chip} is not available yet.`);
  }
  checkAcknowledged(r.image);
  const backup = sessionBackupFor(s, id, d.board.name);
  if (needsBackup(r.image, r.keepData, id) && backup === null) {
    throw new OpError(
      "E_NO_BACKUP",
      "Back up this device first. Installing here can erase its identity and contacts.",
    );
  }
  const img = await prepareEspImage(d, r.image, r.role, r.ota ?? null, backup, ctx);
  if (!r.keepData) {
    await ask(ctx, {
      title: "Erase contacts and identity",
      body: "This install also erases the node's keys and contacts. Your session backup is the only copy.",
    });
  }
  const run = new Run("flash", d.board.name, ctx);
  await run.exec(async () => {
    run.step("install", true);
    await d.install(img, ctx);
    if (!r.keepData) {
      run.step("erase data", true);
      await d.eraseData(dataFiles(d), ctx);
    }
    run.step("reset", false);
    await d.reset(ctx);
  });
}
