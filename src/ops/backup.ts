// Backup: read every file twice, keep it in the session, seal it and hand it to the user.
// nRF54L15: the core is halted for the reads and restarted after.
// nRF52: maint runs in place of the app for the reads (and gives the device id); the bond store
// is cross-checked against CURRENT.UF2; the app goes back last, from the app.bin on the drive.
import { PLAIN_BACKUP_WARNING } from "../backup/archive";
import type { DeviceDriver, RunCtx } from "../drivers/types";
import { messageOf } from "../drivers/util";
import {
  Run,
  ask,
  begin,
  cleanupCtx,
  isEsp,
  isNrf,
  isNrf54,
  leaveNrf,
  saveBackup,
  takeBackup,
} from "./common";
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
      body: `${PLAIN_BACKUP_WARNING}\n\nThe file is named PLAINTEXT. Keep it somewhere private.`,
    });
  }
  const run = new Run("backup", d.board, ctx);
  const nrf = isNrf(d);
  return run.exec(async () => {
    run.step("read", false);
    // takeBackup puts the app back itself when the read fails; only the save is covered here.
    const b = await takeBackup(d, id, s, ctx);
    try {
      run.step("save", false);
      await saveBackup(b, r.passphrase, r.save, id.source, ctx);
    } catch (e) {
      // maint may hold the app area: put the app back before reporting.
      if (nrf) await leaveNrf(d, ctx);
      throw e;
    }
    if (nrf) {
      // Not a stop point (a Stop here would leave the node in the maint tool): a context of its
      // own. The backup is done and saved, so a put-back that fails is reported, not raised.
      run.step("put app back", false);
      run.wrote = true;
      try {
        await d.reset(cleanupCtx(ctx));
      } catch (e) {
        // After "Send no app", or an app that was cut off, the node has left the tool.
        const where =
          d.leftWithoutApp === "bootloader" || (isNrf(d) && d.mode === "bootloader")
            ? "waits in its bootloader"
            : "is still in the maint tool";
        ctx.log(
          "warn",
          `The backup is saved, but the app could not be put back: ${messageOf(e)} The node ${where}; reconnect it and install firmware (or restore this backup) to finish.`,
        );
      }
    }
    if (isNrf54(d)) {
      // The reads halted the core; let the node run again. The backup is done and saved, so a
      // reset that fails is reported, not raised.
      run.step("reset", false);
      try {
        await d.reset(ctx);
      } catch (e) {
        ctx.log(
          "warn",
          `The backup is saved, but the node could not be restarted: ${messageOf(e)}`,
        );
      }
    }
    // Left in its loader, so that its data stays as backed up.
    if (isEsp(d) && d.board.usb !== "uart-bridge") {
      ctx.log(
        "info",
        "The node waits and does not run its firmware. Disconnect to start it. If it stays off, press RST.",
      );
    }
    return b;
  });
}
