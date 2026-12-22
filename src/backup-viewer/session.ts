// An opened backup. It keeps the decrypted JSON Lines bytes and nothing parsed: every download
// is built from them when asked, and `close()` overwrites them with zeros. (A JavaScript string
// cannot be wiped, so the passphrase and the CSV text only live as long as the garbage
// collector lets them; the bytes are the part this page can really clear.)
import { decryptBackup } from "../wasm/em";
import { channelsCsv, contactsCsv, messagesCsv, summarize, type BackupSummary } from "./payload";
import { normalizePassphrase } from "./passphrase";

export type DecryptFn = (file: Uint8Array, passphrase: string) => Uint8Array;

export type BackupFileKind = "messages.csv" | "contacts.csv" | "channels.csv" | "backup.jsonl";

export class BackupSession {
  readonly summary: BackupSummary;
  #jsonl: Uint8Array | null;

  constructor(jsonl: Uint8Array, summary: BackupSummary) {
    this.#jsonl = jsonl;
    this.summary = summary;
  }

  get closed(): boolean {
    return this.#jsonl === null;
  }

  /** The bytes of a download. `secrets` adds the channel secrets to channels.csv. */
  file(kind: BackupFileKind, opts: { secrets: boolean }): Uint8Array {
    const data = this.#jsonl;
    if (data === null) throw new Error("The backup was closed.");
    switch (kind) {
      case "backup.jsonl":
        return data.slice();
      case "messages.csv":
        return new TextEncoder().encode(messagesCsv(data));
      case "contacts.csv":
        return new TextEncoder().encode(contactsCsv(data));
      case "channels.csv":
        return new TextEncoder().encode(channelsCsv(data, opts.secrets));
    }
  }

  /** Overwrite the plaintext and let go of it. */
  close(): void {
    this.#jsonl?.fill(0);
    this.#jsonl = null;
  }
}

/**
 * Decrypt `file` with the passphrase (normalised first) and read its summary. Throws the
 * wasm's EmError (a wrong passphrase is `E_AGE_BAD_PASSPHRASE`) or a PayloadError. The
 * plaintext is wiped again if it is not a backup. The wasm must be loaded (`initEm`).
 */
export function openBackup(
  file: Uint8Array,
  passphrase: string,
  decrypt: DecryptFn = decryptBackup,
): BackupSession {
  const plain = decrypt(file, normalizePassphrase(passphrase));
  try {
    return new BackupSession(plain, summarize(plain));
  } catch (e) {
    plain.fill(0);
    throw e;
  }
}
