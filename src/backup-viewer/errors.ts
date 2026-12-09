// What the user reads when opening a backup fails. No code, no passphrase, no file content.
import { PayloadError } from "./payload";

function code(e: unknown): string | null {
  return e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : null;
}

export function describeOpenError(e: unknown): string {
  if (e instanceof PayloadError) return e.message;
  switch (code(e)) {
    case "E_AGE_BAD_PASSPHRASE":
      return "Wrong passphrase. Check the eight words and try again. The file was not changed.";
    case "E_AGE_FORMAT":
      return "This is not an EmberMesh backup file. Pick the .AGE file the T-Deck wrote.";
    case "E_AGE_CORRUPT":
      return "The backup file is damaged or incomplete, so it cannot be opened. Copy it from the SD card again.";
    case "E_AGE_WORK_FACTOR":
      return "This file asks for more memory than this page opens, so it was not tried.";
    case "E_NO_MEMORY":
      return "This browser ran out of memory opening the file. Close other tabs and try again.";
    default:
      return "The backup could not be opened.";
  }
}
