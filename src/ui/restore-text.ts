// What the restore panel may claim about a loaded backup, derived from what parseBackup reported.
import type { RestoreFile } from "./state";

export interface VerifyLine {
  ok: boolean;
  text: string;
}

/**
 * The integrity lines for a loaded backup. An encrypted file proves it is unmodified (AES-GCM tag)
 * and that the passphrase was right. A plain tar proves nothing: its own checksums can be
 * recomputed by whoever edits it, so it never gets a check mark. No file is ever "signature
 * verified"; backups carry no signature.
 */
export function verifyLines(bk: Pick<RestoreFile, "parsed">): VerifyLine[] {
  const parsed = bk.parsed;
  if (parsed === undefined) {
    return [{ ok: false, text: "Not checked yet: this file has not been read and verified" }];
  }
  if (parsed.unencrypted) {
    return [
      {
        ok: false,
        text: parsed.warning ?? "This file is unencrypted and unauthenticated.",
      },
      {
        ok: true,
        text: "File list and SHA-256 sums are consistent with each other (this does not prove the file is untampered)",
      },
    ];
  }
  return [
    {
      ok: true,
      text: "Decrypted with your passphrase; the encryption tag shows the file is unmodified. File list and SHA-256 of every file checked",
    },
  ];
}
