// Recover (ESP32-S3): erase the whole chip and write a full backup back.
import type { DeviceDriver, RunCtx } from "../drivers/types";
import { OpError, Run, ask, begin, isEsp, verifyWritten } from "./common";
import { openBackup } from "./restore";
import type { RecoverRequest, Session } from "./types";

export async function recover(
  d: DeviceDriver,
  r: RecoverRequest,
  _s: Session,
  ctx: RunCtx,
): Promise<void> {
  if (!isEsp(d) || d.eraseChip === undefined || !d.caps.eraseChip) {
    throw new OpError(
      "E_UNSUPPORTED",
      `Recover is for ESP32-S3 nodes. On ${d.board.chip}, use Restore from the bootloader.`,
    );
  }
  const id = await begin(
    d,
    "Recover this device",
    "This erases the whole chip and writes your backup back.",
    ctx,
  );
  const parsed = await openBackup(d, r.archive, r.passphrase, ctx);
  try {
    if (
      parsed.meta.device === null ||
      parsed.meta.device.toUpperCase() !== id.deviceId?.toUpperCase()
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
    await ask(ctx, {
      title: "Erase the whole chip?",
      body: "Everything on the chip is erased, then the backup is written. What is on the device now is not saved first. Type RECOVER to continue.",
      typed: "RECOVER",
    });
    const writes = [{ file: "full.bin" as const, data: full }];
    const run = new Run("recover", d.board.name, ctx);
    await run.exec(async () => {
      run.step("erase chip", true);
      await d.eraseChip?.(ctx);
      run.step("write", true);
      await d.writeData(writes, ctx);
      run.step("verify", true);
      await verifyWritten(d, writes, ctx);
      run.step("reset", false);
      await d.reset(ctx);
    });
  } finally {
    for (const f of parsed.files.values()) f.fill(0);
  }
}
