// What the decrypt worker does, apart from the worker plumbing so tests can run it directly:
// decrypt, read the summary, and turn any failure into a plain reply that survives
// postMessage (an Error object loses its `code` there).
import { PayloadError, summarize, type BackupSummary } from "./payload";

export interface OpenRequest {
  /** The .AGE file. The job overwrites it once it has been read. */
  file: Uint8Array;
  /** The normalised passphrase. */
  passphrase: string;
}

export type FailedReply = {
  ok: false;
  kind: "payload" | "other";
  message: string;
  code: string | null;
};
export type OpenReply = { ok: true; jsonl: Uint8Array; summary: BackupSummary } | FailedReply;

function codeOf(e: unknown): string | null {
  return e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : null;
}

/** An error rebuilt from a failed reply: the wasm error `code` is kept for describeOpenError. */
export class OpenFailure extends Error {
  readonly code: string | null;
  constructor(message: string, code: string | null) {
    super(message);
    this.name = "OpenFailure";
    this.code = code;
  }
}

export function errorFromReply(r: FailedReply): Error {
  return r.kind === "payload" ? new PayloadError(r.message) : new OpenFailure(r.message, r.code);
}

/** Decrypt and summarise. The plaintext is wiped if it is not a backup; the file always is. */
export function runOpen(
  req: OpenRequest,
  decrypt: (file: Uint8Array, passphrase: string) => Uint8Array,
): OpenReply {
  try {
    const plain = decrypt(req.file, req.passphrase);
    try {
      return { ok: true, jsonl: plain, summary: summarize(plain) };
    } catch (e) {
      plain.fill(0);
      throw e;
    }
  } catch (e) {
    return {
      ok: false,
      kind: e instanceof PayloadError ? "payload" : "other",
      message: e instanceof Error ? e.message : "The backup could not be opened.",
      code: codeOf(e),
    };
  } finally {
    req.file.fill(0);
  }
}
