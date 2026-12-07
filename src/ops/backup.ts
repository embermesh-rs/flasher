// Backup: read every file twice, keep it in the session, seal it and hand it to the user.
import { PLAINTEXT_WARNING } from "../backup/archive";
import type { DeviceDriver, RunCtx } from "../drivers/types";
import { Run, ask, begin, saveBackup, takeBackup } from "./common";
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
  return run.exec(async () => {
    run.step("read", false);
    const b = await takeBackup(d, id, s, ctx);
    run.step("save", false);
    await saveBackup(b, r.passphrase, r.save, id.source, ctx);
    return b;
  });
}
