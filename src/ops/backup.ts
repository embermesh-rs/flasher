// Backup: read every file twice, keep it in the session, seal it and hand it to the user.
// nRF52: maint runs in place of the app for the reads (and gives the device id); the bond store
// is cross-checked against CURRENT.UF2; the app goes back last, from the app.bin on the drive.
import { PLAINTEXT_WARNING } from "../backup/archive";
import type { DeviceDriver, RunCtx } from "../drivers/types";
import { Run, ask, begin, isNrf, leaveNrf, saveBackup, takeBackup } from "./common";
import type { BackupRequest, Session, SessionBackup } from "./types";

export async function backup(
  d: DeviceDriver,
  r: BackupRequest,
  s: Session,
  ctx: RunCtx,
): Promise<SessionBackup> {
  const id = await begin(
    d,
    "Back up this device",
    "The device is only read. Keep it connected until the backup finishes.",
    ctx,
  );
  if (r.passphrase === null) {
    await ask(ctx, {
      title: "Save without a passphrase?",
      body: `${PLAINTEXT_WARNING}\n\nThe file is named PLAINTEXT. Keep it somewhere private.`,
    });
  }
  const run = new Run("backup", d.board.name, ctx);
  const nrf = isNrf(d);
  return run.exec(async () => {
    run.step("read", false);
    const b = await (async () => {
      try {
        const taken = await takeBackup(d, id, s, ctx);
        run.step("save", false);
        await saveBackup(taken, r.passphrase, r.save, id.source, ctx);
        return taken;
      } catch (e) {
        // maint may hold the app area: put the app back before reporting.
        if (nrf) await leaveNrf(d, ctx);
        throw e;
      }
    })();
    if (nrf) {
      // Not a stop point: a Stop here would leave the node in the maint tool.
      run.step("put app back", false);
      run.wrote = true;
      await d.reset(ctx);
    }
    return b;
  });
}
