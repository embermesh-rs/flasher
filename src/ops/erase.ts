// Erase: take a safety backup (kept in the session), then blank the chosen data files.
// nRF52: the erase runs through maint, and reset puts the app back afterwards.
import type { DeviceDriver, RunCtx } from "../drivers/types";
import type { BackupFileName } from "../wasm/types";
import {
  OpError,
  Run,
  ask,
  begin,
  boardFileNames,
  isNrf,
  leaveNrf,
  saveBackup,
  takeBackup,
} from "./common";
import type { EraseRequest, Session } from "./types";

/** Optional: a way to also save the safety backup (an encrypted copy, once the user agrees). */
export type EraseRequestWithSave = EraseRequest & {
  passphrase?: string | null;
  save?: (name: string, bytes: Uint8Array) => Promise<void>;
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
  const run = new Run("erase", d.board.name, ctx);
  await run.exec(async () => {
    run.step("safety backup", false);
    const b = await takeBackup(d, id, s, ctx);
    try {
      if (r.save !== undefined && typeof r.passphrase === "string") {
        let wanted = false;
        try {
          wanted = await ctx.ui.confirm({
            title: "Save the safety backup?",
            body: "A copy of this device is held in this tab only. Save an encrypted copy now?",
          });
        } catch (e) {
          ctx.log("warn", `Could not ask about saving the backup: ${String(e)}`);
        }
        if (wanted) await saveBackup(b, r.passphrase, r.save, id.source, ctx);
      }
      await ask(ctx, {
        title: "Erase now?",
        body: `This permanently erases ${r.files.join(", ")} from the device. Only the backup held in this tab can bring it back.`,
        typed: "ERASE",
      });
    } catch (e) {
      // nRF52: maint holds the app area after the backup; put the app back before reporting.
      if (isNrf(d)) await leaveNrf(d, ctx);
      throw e;
    }
    run.step("erase", true);
    await d.eraseData(r.files, ctx);
    run.step("reset", false);
    await d.reset(ctx);
  });
}
