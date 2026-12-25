// Recover: erase the whole chip and write a full backup back.
// ESP32-S3: the backup's device (MAC) must equal the device's. nRF54L15: the chip may be locked
// (APPROTECT), so its FICR id is unreadable until ERASEALL has run; then the id is read again and
// compared with the backup's before anything is written.
import type { DeviceDriver, RunCtx } from "../drivers/types";
import { OpError, Run, ask, begin, isEsp, isNrf54, restartAfter } from "./common";
import { recoverAsk } from "./esp-board";
import { openBackup } from "./unproven";
import type { RecoverRequest, Session } from "./types";

export async function recover(
  d: DeviceDriver,
  r: RecoverRequest,
  _s: Session,
  ctx: RunCtx,
): Promise<void> {
  const nrf54 = isNrf54(d);
  if (!(isEsp(d) || nrf54) || d.eraseChip === undefined || !d.caps.eraseChip) {
    throw new OpError(
      "E_UNSUPPORTED",
      `Recover is for ESP32-S3 and nRF54L15 nodes. On ${d.board.chip}, use Restore from the bootloader.`,
    );
  }
  const id = await begin(
    d,
    "Recover this device",
    "This erases the whole chip and writes your backup back.",
    ctx,
    // Any firmware is accepted here: this is the way back from a wrong image, and the backup must
    // be this chip's own (as `cargo xtask recover`). identify still checks the chip itself.
    () => undefined,
  );
  const parsed = await openBackup(d, r.archive, r.passphrase, ctx);
  try {
    // A locked nRF54L15 gives no id yet: the check follows the chip erase.
    const later = nrf54 && id.deviceId === null;
    if (
      parsed.meta.device === null ||
      (!later && parsed.meta.device.toUpperCase() !== id.deviceId?.toUpperCase())
    ) {
      throw new OpError(
        "E_DEVICE_MISMATCH",
        `This backup is from device ${parsed.meta.device ?? "unknown"}, but this is ${id.deviceId ?? "unknown"}. Recover only restores a device's own backup.`,
      );
    }
    const full = parsed.files.get("full.bin");
    const spec = d.board.backupFiles.find((f) => f.name === "full.bin");
    if (full === undefined || spec === undefined || full.length !== spec.size) {
      throw new OpError("E_BAD_BACKUP", "This backup has no complete full.bin.");
    }
    const doubt = await recoverAsk(d, full);
    if (doubt !== null) await ask(ctx, doubt);
    await ask(ctx, {
      title: "Erase the whole chip?",
      body: `Everything on the chip is erased, then the backup is written. What is on the device now is not saved first.${
        later
          ? " The chip is locked, so its identity cannot be read until it is erased; the backup is written only if it then proves to be this chip's own."
          : ""
      } Type RECOVER to continue.`,
      typed: "RECOVER",
    });
    const writes = [{ file: "full.bin" as const, data: full }];
    const run = new Run("recover", d.board, ctx);
    await run.exec(async () => {
      run.step("erase chip", true);
      await d.eraseChip?.(ctx);
      if (later) {
        run.step("check identity", false);
        const after = await d.identify(ctx);
        if (after.deviceId === null) {
          throw new OpError(
            "E_NO_DEVICE_ID",
            "The chip was erased but is still locked and gives no device id, so the backup was not written. Unplug the board, plug it back in and run Recover again.",
          );
        }
        if (after.deviceId.toUpperCase() !== parsed.meta.device?.toUpperCase()) {
          throw new OpError(
            "E_DEVICE_MISMATCH",
            `This backup is from device ${parsed.meta.device ?? "unknown"}, but the chip you erased is ${after.deviceId}. The chip is now blank and nothing was written. Recover only restores a device's own backup; use Restore with the clone option, or flash firmware, if you mean to reuse this chip.`,
          );
        }
      }
      // The chip was just erased: no need to read it before writing. No separate full re-read
      // after: writeData reads back what it wrote and compares (ESP: SHA-256 of the read-back,
      // nRF54: each written sector), and the sectors it skips are erased, as the image has them.
      run.step("write", true);
      await d.writeData(writes, ctx, { skipPreRead: true });
      run.step("reset", false);
      await restartAfter(d, "Recovered", ctx);
    });
  } finally {
    for (const f of parsed.files.values()) f.fill(0);
  }
}
