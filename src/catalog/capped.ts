// Read a response or a stream with a hard cap on the bytes. A Content-Length header can lie and a
// compressed stream can expand, so the count is of the bytes actually read, and the read stops
// (and the source is cancelled) the moment it passes the cap.

/** More bytes arrived than the cap allows. */
export class CapExceededError extends Error {
  constructor(limit: number) {
    super(`more than ${String(limit)} bytes`);
    this.name = "CapExceededError";
  }
}

/** Read all of `stream`; throws `CapExceededError` once more than `limit` bytes were read. */
export async function readCapped(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new CapExceededError(limit);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** The body of a response, read with a cap. An absent body reads as empty. */
export async function readBodyCapped(
  res: Response,
  limit: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const length = Number(res.headers.get("content-length") ?? "0");
  if (length > limit) throw new CapExceededError(limit);
  return res.body === null ? new Uint8Array(0) : readCapped(res.body, limit);
}

/**
 * Gunzip `gz` in memory. The output is capped: a gzip bomb stops at `limit` bytes with a
 * `CapExceededError`; bad gzip data rejects with the stream's own error.
 */
export async function gunzipCapped(
  gz: Uint8Array<ArrayBuffer>,
  limit: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const source = new Blob([gz]).stream().pipeThrough(new DecompressionStream("gzip"));
  return readCapped(source, limit);
}
