// Picking a firmware file of the user's own. Call from a click handler: the picker opens
// synchronously, inside the user's gesture.
import { displayName, FsaError, MAX_OPEN_BYTES } from "../transport/fsa";

/** The biggest file accepted: a merged ESP32-S3 image is at most 16 MB. */
export const MAX_LOCAL_BYTES = 32 * 1024 * 1024;

export function pickLocalFirmware(): Promise<{ name: string; bytes: Uint8Array }> {
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".bin,.hex,.uf2,.zip,.elf,application/octet-stream";
    input.addEventListener("change", () => {
      const f = input.files?.[0];
      if (f === undefined) {
        reject(new FsaError("E_CANCELLED", "Selection cancelled."));
        return;
      }
      readDroppedFirmware(f).then(resolve, (e: unknown) => {
        reject(e instanceof Error ? e : new Error("The file could not be read."));
      });
    });
    input.addEventListener("cancel", () => {
      reject(new FsaError("E_CANCELLED", "Selection cancelled."));
    });
    input.click();
  });
}

/** A firmware file of the user's own, chosen or dropped: both have the same size cap. */
export async function readDroppedFirmware(f: File): Promise<{ name: string; bytes: Uint8Array }> {
  if (f.size > MAX_LOCAL_BYTES) {
    throw new FsaError("E_FILE_TOO_BIG", `${displayName(f.name)} is too large to be firmware.`);
  }
  return { name: displayName(f.name), bytes: new Uint8Array(await f.arrayBuffer()) };
}

/** A backup file dropped on the page: same size cap as the file picker. */
export async function readDropped(f: File): Promise<{ name: string; bytes: Uint8Array }> {
  if (f.size > MAX_OPEN_BYTES) {
    throw new FsaError("E_FILE_TOO_BIG", `${displayName(f.name)} is too large to be a backup.`);
  }
  return { name: displayName(f.name), bytes: new Uint8Array(await f.arrayBuffer()) };
}
