// Restore: write a backup file back to the device.
// Order: safety backup, then ext, bond, lfs (identity last), SHA compare, then the app per r.app.
// nRF52: the device id comes from maint, so with no id yet the device check follows the safety
// backup; a node that will not start is restored the same way from a double-tapped bootloader.
import { parseBackup, savedApp, type ParsedBackup } from "../backup/archive";
import type { DeviceDriver, Identity, InstallImage, RunCtx } from "../drivers/types";
import type { BackupFileName } from "../wasm/types";
import {
  DATA_ORDER,
  OpError,
  Run,
  ask,
  begin,
  deviceIdOf,
  hasNoApp,
  isEsp,
  isNrf,
  isNrf54,
  leaveNrf,
  takeBackup,
  type NrfDriver,
} from "./common";
import { opsDeps } from "./deps";
import { checkEspLabel, requireEspBoard } from "./esp-board";
import {
  dataFiles,
  prepareEspImage,
  prepareNrf54Image,
  prepareNrfImage,
  putBackAfter,
  refuseUnverified,
} from "./flash";
import { hasPartialData, setPartialData } from "./session";
import type { Session } from "./types";
import type { RestoreRequest } from "./types";

function sameDevice(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a.toUpperCase() === b.toUpperCase();
}

/** The app that a backup can put back. Erased flash is none, and neither is one of the tools. */
export async function appToPutBack(
  d: NrfDriver,
  files: ReadonlyMap<BackupFileName, Uint8Array>,
): Promise<Uint8Array | undefined> {
  const app = savedApp(files);
  return app === undefined || (await d.toolInApp(app)) !== null ? undefined : app;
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
  deviceId: string | null,
  clone: boolean,
  ctx: RunCtx,
): Promise<void> {
  if (sameDevice(parsed.meta.device, deviceId)) return;
  const from = parsed.meta.device ?? "unknown";
  const here = deviceId ?? "unknown";
  if (!clone) {
    throw new OpError(
      "E_DEVICE_MISMATCH",
      `This backup is from device ${from}, but this is ${here}. Restoring it here would copy that node's identity.`,
    );
  }
  await ask(ctx, {
    title: "Copy another node's identity",
    body: `This backup is from device ${from}. Restoring it onto ${here} makes two nodes with the same identity. Both will pretend to be the same node and may disrupt your mesh; run only one of them. You confirmed this when you ticked the box. Type CLONE to continue.`,
    typed: "CLONE",
  });
}

/**
 * nRF52: what to install after the data, checked before any write. "keep" puts back the app the
 * drive showed (the driver's reset does that), unless there is none (blank, or a tool image) and
 * the backup has one; "backup" is the backup's app.bin; an image is checked as for flash. Null, so
 * data only, for a backup taken while the node had no app: its app.bin is erased flash or a tool.
 */
async function nrfApp(
  d: NrfDriver,
  app: RestoreRequest["app"],
  parsed: ParsedBackup,
  id: Identity,
  ctx: RunCtx,
): Promise<InstallImage | null> {
  if (typeof app !== "string") return prepareNrfImage(d, app, null, true, ctx);
  const saved = await appToPutBack(d, parsed.files);
  const none = hasNoApp(id);
  if (app === "keep" && !none) return null;
  if (saved === undefined && parsed.files.has("app.bin")) {
    ctx.log(
      "warn",
      `The backup was taken while the node had no app, so only the data is restored.${none ? " Install firmware afterwards: the node has no app now." : ""}`,
    );
    return null;
  }
  if (app === "keep") {
    if (saved === undefined) return null;
    ctx.log("info", "The node has no app of its own, so the app in the backup is put back.");
  }
  if (saved === undefined) {
    throw new OpError("E_BAD_BACKUP", "This backup has no app.bin, so its app cannot be put back.");
  }
  // With an unknown Board-ID, only this node's own saved app may go on, not another node's.
  if (id.unknownBootloader !== undefined && !sameDevice(parsed.meta.device, deviceIdOf(d, id))) {
    throw new OpError(
      "E_BOOTLOADER",
      "The page does not know this bootloader's Board-ID, so the app from another node's backup cannot be installed. Nothing in the data was changed. Install an EmberMesh release first, then restore with Data only.",
    );
  }
  const pkg = await d.packageApp(saved);
  return { kind: "nrf-dfu", bin: pkg.bin, dat: pkg.dat, label: "app" };
}

/** Whether these writes cover all the data the board has. */
function wholeData(d: DeviceDriver, writes: readonly { file: BackupFileName }[]): boolean {
  const written = writes.map((w) => w.file);
  return written.includes("full.bin") || dataFiles(d).every((f) => written.includes(f));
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
    (driver, identity) => {
      requireEspBoard(driver, identity);
      // A local app file is refused before anything is asked.
      if (typeof r.app !== "string") refuseUnverified(identity, r.app);
    },
  );
  const nrf54 = isNrf54(d);
  // The nRF54L15 has one flat image like the ESP (full.bin = app and data), but no partition table.
  const flat = isEsp(d) || nrf54;
  const nrf = isNrf(d);
  if (!flat && !nrf) {
    throw new OpError("E_UNSUPPORTED", `Restoring on ${d.board.chip} is not available yet.`);
  }
  if (nrf54 && id.deviceId === null) {
    throw new OpError(
      "E_NO_DEVICE_ID",
      "The nRF54L15's debug access is locked, so a backup cannot be restored onto it. Use Recover (a full chip erase) instead.",
    );
  }
  if (isEsp(d) && r.mode === "data-only" && id.firmware !== "embermesh") {
    throw new OpError(
      "E_FOREIGN_TABLE",
      "This device does not have the EmberMesh layout, so data cannot be restored alone. Use a full restore.",
    );
  }
  if (flat && typeof r.app !== "string" && r.mode === "full") {
    throw new OpError("E_BAD_REQUEST", "A full restore already includes the app.");
  }
  if (flat && r.mode === "full" && r.app === "keep") {
    throw new OpError("E_BAD_REQUEST", "A full restore replaces the app; it cannot keep it.");
  }
  if (flat && r.mode === "data-only" && r.app === "backup") {
    throw new OpError("E_BAD_REQUEST", "A data-only restore has no app in it.");
  }
  if (nrf && r.mode === "full") {
    throw new OpError(
      "E_BAD_REQUEST",
      "An nRF52840 restore writes the data, then the app you choose; there is no full image.",
    );
  }

  const parsed = await openBackup(d, r.archive, r.passphrase, ctx);
  try {
    // nRF52 learns its id from maint, so before the safety backup it may not be known yet.
    const known = deviceIdOf(d, id);
    if (known !== null) await confirmDevice(parsed, known, r.cloneIdentity, ctx);

    const writes: { file: BackupFileName; data: Uint8Array }[] = [];
    const have = d.board.backupFiles.map((f) => f.name);
    if (flat && r.mode === "full") {
      const full = parsed.files.get("full.bin");
      if (full === undefined) {
        throw new OpError(
          "E_BAD_BACKUP",
          "This backup has no full.bin, so it cannot restore everything.",
        );
      }
      await checkEspLabel(d, full, "backup");
      writes.push({ file: "full.bin", data: full });
    } else {
      for (const f of DATA_ORDER) {
        const data = parsed.files.get(f);
        if (data !== undefined && have.includes(f)) writes.push({ file: f, data });
      }
      if (writes.length === 0) {
        throw new OpError("E_BAD_BACKUP", "This backup has no data files to restore.");
      }
    }
    await ask(ctx, {
      title: "Restore now?",
      body: `This replaces ${writes.map((w) => w.file).join(", ")} on the device. A backup of what is there now is taken first and kept in this tab.`,
    });

    const run = new Run("restore", d.board, ctx);
    await run.exec(async () => {
      run.step("safety backup", false);
      const safety = await takeBackup(d, id, s, ctx);
      // The image to install afterwards is checked (and refused) before anything is written. The
      // safety backup is this device's, so it also serves as the session backup a local file needs.
      let image: InstallImage | null;
      try {
        if (known === null) await confirmDevice(parsed, safety.deviceId, r.cloneIdentity, ctx);
        const app = r.app;
        image = nrf
          ? await nrfApp(d, app, parsed, id, ctx)
          : typeof app === "string"
            ? null
            : nrf54
              ? await prepareNrf54Image(d, app, null, true, ctx)
              : await prepareEspImage(d, app, null, null, safety, id.espTable, true, ctx);
      } catch (e) {
        if (nrf) await leaveNrf(d, ctx);
        throw e;
      }
      run.step("write", true);
      // Until all of it is written, what the node holds is not its data (nRF52 only: the other
      // boards have no operation that would take it for that).
      const wasPartial = hasPartialData(safety.deviceId);
      if (nrf) setPartialData(safety.deviceId, true);
      try {
        // No separate re-read after: every driver's writeData verifies what it wrote (nRF52: the
        // device's SHA-256 of each whole region; ESP: SHA-256 of the read-back; nRF54: each
        // written sector read back), so a second full read would only double the time.
        await d.writeData(writes, ctx);
        if (nrf) setPartialData(safety.deviceId, wasPartial && !wholeData(d, writes));
      } catch (e) {
        // nRF52: before the first sector is written the data is as it was, so the app goes back.
        // After a partial write the node stays in maint: the restore can be finished from there
        // (the device error's advice and the journal's resume prompt say so).
        if (nrf && !d.wroteData) {
          setPartialData(safety.deviceId, wasPartial);
          await putBackAfter(d, e, "Nothing in the data was changed.", ctx, false);
        }
        throw e;
      }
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
