// Erase: take a safety backup (kept in the session), then blank the chosen data files.
// nRF52: the erase runs through maint, and reset puts the app back afterwards; after a Stop or a
// failure once maint runs, the app is put back too, unless the data is only partly erased.
import { PLAIN_BACKUP_WARNING } from "../backup/archive";
import type { DeviceDriver, RunCtx } from "../drivers/types";
import { messageOf } from "../drivers/util";
import type { BackupFileName } from "../wasm/types";
import {
  OpError,
  Run,
  ask,
  begin,
  boardFileNames,
  isNrf,
  leaveNrf,
  restartAfter,
  saveBackup,
  takeBackup,
} from "./common";
import { putBackAfter } from "./flash";
import { clearForFinish } from "./session";
import type { EraseRequest, SaveFile, Session } from "./types";

/**
 * Optional: a way to also save the safety backup, once the user agrees. With `save`, the copy is
 * sealed with `passphrase`; a null (or absent) passphrase saves it in plaintext, after the same
 * warning a plaintext backup gets.
 */
export type EraseRequestWithSave = EraseRequest & {
  passphrase?: string | null;
  save?: SaveFile;
};

const ERASABLE: readonly BackupFileName[] = ["lfs.bin", "bond.bin", "ext.bin"];

export async function erase(
  d: DeviceDriver,
  r: EraseRequestWithSave,
  s: Session,
  ctx: RunCtx,
): Promise<void> {
  if (r.files.length === 0) throw new OpError("E_BAD_REQUEST", "Choose what to erase.");
  const have = boardFileNames(d);
  for (const f of r.files) {
    if (!ERASABLE.includes(f) || !have.includes(f)) {
      throw new OpError("E_BAD_REQUEST", `${f} cannot be erased on ${d.board.name}.`);
    }
  }
  const id = await begin(
    d,
    "Erase data",
    `This erases ${r.files.join(", ")} on the ${d.board.name} you connected. A backup is taken first.`,
    ctx,
  );
  const passphrase = r.passphrase ?? null;
  if (r.save !== undefined && passphrase === null) {
    await ask(ctx, {
      title: "Save without a passphrase?",
      body: `${PLAIN_BACKUP_WARNING}\n\nThe file is named PLAINTEXT. Keep it somewhere private.`,
    });
  }
  const nrf = isNrf(d);
  const run = new Run("erase", d.board, ctx);
  await run.exec(async () => {
    run.step("safety backup", false);
    const b = await takeBackup(d, id, s, ctx);
    try {
      if (r.save !== undefined) {
        let wanted = false;
        try {
          wanted = await ctx.ui.confirm({
            title: "Save the safety backup?",
            body: `A copy of this device is held in this tab only. Save ${passphrase === null ? "a plaintext" : "an encrypted"} copy now?`,
          });
        } catch (e) {
          ctx.log("warn", `Could not ask about saving the backup: ${messageOf(e)}`);
        }
        if (wanted) await saveBackup(b, passphrase, r.save, id.source, ctx);
      }
      await ask(ctx, {
        title: "Erase now?",
        body: r.files.some((f) => f !== "bond.bin")
          ? "This permanently erases the node's identity, keys and contacts. Only a backup can bring them back, and the backup held in this tab is lost when you close it."
          : "This permanently erases the node's Bluetooth bonds, so paired phones must pair again. Only a backup can bring them back, and the backup held in this tab is lost when you close it.",
        typed: "ERASE",
      });
    } catch (e) {
      // nRF52: maint holds the app area after the backup; put the app back before reporting.
      if (nrf) await leaveNrf(d, ctx);
      throw e;
    }
    run.step("erase", true);
    // From the first sector on, what is gone was erased on purpose: no stopped update puts it back
    // unasked, also when this run stops half-way.
    clearForFinish(s, b.board, b.deviceId);
    try {
      await d.eraseData(r.files, ctx);
    } catch (e) {
      if (!nrf) throw e;
      await putBackAfter(
        d,
        e,
        "Its data was not touched.",
        ctx,
        "erase",
        "The backup in this tab holds what was there: keep the tab open. If you reload the page or connect again first, Erase does not put the app back: use Install after it.",
      );
    }
    run.step("reset", false);
    await restartAfter(d, "Erased", ctx);
  });
}
