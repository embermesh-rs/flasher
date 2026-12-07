// Restore: write a backup file back to the device.
import { parseBackup, type ParsedBackup } from "../backup/archive";
import type { DeviceDriver, Identity, RunCtx } from "../drivers/types";
import type { BackupFileName } from "../wasm/types";
import { OpError, Run, ask, begin, isEsp, takeBackup, verifyWritten } from "./common";
import { opsDeps } from "./deps";
import { prepareEspImage } from "./flash";
import type { Session } from "./types";
import type { RestoreRequest } from "./types";

/** Write order: identity last. */
const DATA_ORDER: readonly BackupFileName[] = ["ext.bin", "bond.bin", "lfs.bin"];

function sameDevice(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a.toUpperCase() === b.toUpperCase();
}

/** Shared by restore and recover: parse, check the board, show the plaintext warning. */
export async function openBackup(
  d: DeviceDriver,
  archive: Uint8Array,
  passphrase: string | null,
  ctx: RunCtx,
): Promise<ParsedBackup> {
  const deps = opsDeps();
  const parsed = await parseBackup(deps.em, d.board.name, archive, passphrase, deps.envelope);
  try {
    if (parsed.meta.board !== d.board.name) {
      throw new OpError(
        "E_BOARD_MISMATCH",
        `This backup is for ${parsed.meta.board}, not ${d.board.name}.`,
      );
    }
    if (parsed.unencrypted) {
      await ask(ctx, {
        title: "Unencrypted backup",
        body: `${parsed.warning ?? ""}\n\nA restore cannot tell whether this file was changed. Continue only if you trust where it came from.`,
      });
    }
    return parsed;
  } catch (e) {
    for (const f of parsed.files.values()) f.fill(0);
    throw e;
  }
}

async function confirmDevice(
  parsed: ParsedBackup,
  id: Identity,
  clone: boolean,
  ctx: RunCtx,
): Promise<void> {
  if (sameDevice(parsed.meta.device, id.deviceId)) return;
  const from = parsed.meta.device ?? "unknown";
  const here = id.deviceId ?? "unknown";
  if (!clone) {
    throw new OpError(
      "E_DEVICE_MISMATCH",
      `This backup is from device ${from}, but this is ${here}. Restoring it here would copy that node's identity.`,
    );
  }
  await ask(ctx, {
    title: "Copy another node's identity",
    body: `This backup is from device ${from}. Restoring it onto ${here} makes two nodes with the same identity; run only one of them. Type CLONE to continue.`,
    typed: "CLONE",
  });
}

export async function restore(
  d: DeviceDriver,
  r: RestoreRequest,
  s: Session,
  ctx: RunCtx,
): Promise<void> {
  const id = await begin(
    d,
    "Restore a backup",
    `This writes a backup to the ${d.board.name} you connected.`,
    ctx,
  );
  const esp = isEsp(d);
  if (esp && r.mode === "data-only" && id.firmware !== "embermesh") {
    throw new OpError(
      "E_FOREIGN_TABLE",
      "This device does not have the EmberMesh layout, so data cannot be restored alone. Use a full restore.",
    );
  }
  if (esp && typeof r.app !== "string" && r.mode === "full") {
    throw new OpError("E_BAD_REQUEST", "A full restore already includes the app.");
  }
  if (esp && r.mode === "full" && r.app === "keep") {
    throw new OpError("E_BAD_REQUEST", "A full restore replaces the app; it cannot keep it.");
  }
  if (!esp && r.app !== "keep") {
    throw new OpError("E_UNSUPPORTED", `Restoring an app on ${d.board.chip} is not available yet.`);
  }
  if (esp && r.mode === "data-only" && r.app === "backup") {
    throw new OpError("E_BAD_REQUEST", "A data-only restore has no app in it.");
  }

  const parsed = await openBackup(d, r.archive, r.passphrase, ctx);
  try {
    await confirmDevice(parsed, id, r.cloneIdentity, ctx);

    const writes: { file: BackupFileName; data: Uint8Array }[] = [];
    const known = d.board.backupFiles.map((f) => f.name);
    if (esp && r.mode === "full") {
      const full = parsed.files.get("full.bin");
      if (full === undefined) {
        throw new OpError(
          "E_BAD_BACKUP",
          "This backup has no full.bin, so it cannot restore everything.",
        );
      }
      writes.push({ file: "full.bin", data: full });
    } else {
      for (const f of DATA_ORDER) {
        const data = parsed.files.get(f);
        if (data !== undefined && known.includes(f)) writes.push({ file: f, data });
      }
      if (writes.length === 0) {
        throw new OpError("E_BAD_BACKUP", "This backup has no data files to restore.");
      }
    }
    await ask(ctx, {
      title: "Restore now?",
      body: `This replaces ${writes.map((w) => w.file).join(", ")} on the device. A backup of what is there now is taken first and kept in this tab.`,
    });

    const run = new Run("restore", d.board.name, ctx);
    await run.exec(async () => {
      run.step("safety backup", false);
      const safety = await takeBackup(d, id, s, ctx);
      // An image to install afterwards: checked (and refused) before anything is written. The
      // safety backup is this device's, so it also serves as the session backup a local file needs.
      const app = r.app;
      const image =
        typeof app === "string" ? null : await prepareEspImage(d, app, null, null, safety, ctx);
      run.step("write", true);
      await d.writeData(writes, ctx);
      run.step("verify", true);
      await verifyWritten(d, writes, ctx);
      if (image !== null) {
        run.step("install", true);
        await d.install(image, ctx);
      }
      run.step("reset", false);
      await d.reset(ctx);
    });
  } finally {
    for (const f of parsed.files.values()) f.fill(0);
  }
}
