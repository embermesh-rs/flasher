// A small reader for one member of a tar archive (ustar, as `tar --sort=name` writes it).
// It reads untrusted bytes, so every offset is checked against the buffer and the walk is capped.

const BLOCK = 512;
const MAX_ENTRIES = 256;

/** The archive is malformed, or cut short. */
export class UstarError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UstarError";
  }
}

function field(tar: Uint8Array, start: number, end: number): string {
  const raw = tar.subarray(start, end);
  const nul = raw.indexOf(0);
  return new TextDecoder("utf-8", { fatal: false }).decode(nul < 0 ? raw : raw.subarray(0, nul));
}

/** An octal size field: digits, then spaces or NULs. Nothing else (no base-256, no sign). */
function octalSize(tar: Uint8Array, at: number): number {
  const text = field(tar, at, at + 12).replace(/[ ]+$/, "");
  if (!/^[0-7]{1,11}$/.test(text)) throw new UstarError("tar: bad size field");
  return Number.parseInt(text, 8);
}

/**
 * The bytes of the regular file called `name` (the full path, prefix joined to name), or null when
 * the archive has no such member. Links, directories and extension headers are skipped, never
 * followed. Throws `UstarError` on a bad size, a truncated member, or more than 256 entries.
 */
export function readUstarMember(tar: Uint8Array, name: string): Uint8Array<ArrayBuffer> | null {
  let off = 0;
  for (let entries = 0; ; entries++) {
    // End of archive: a zero block, or the data simply stops on a block boundary.
    if (off + BLOCK > tar.length) {
      if (off === tar.length) return null;
      throw new UstarError("tar: truncated header");
    }
    const header = tar.subarray(off, off + BLOCK);
    if (header.every((b) => b === 0)) return null;
    if (entries >= MAX_ENTRIES) throw new UstarError("tar: too many entries");

    const size = octalSize(header, 124);
    const dataStart = off + BLOCK;
    const next = dataStart + Math.ceil(size / BLOCK) * BLOCK;
    if (dataStart + size > tar.length) throw new UstarError("tar: member is cut short");
    const type = header[156] ?? 0;
    if (type === 0x30 || type === 0) {
      const base = field(header, 0, 100);
      const isUstar = field(header, 257, 262) === "ustar";
      const prefix = isUstar ? field(header, 345, 500) : "";
      const full = prefix === "" ? base : `${prefix}/${base}`;
      if (full === name) return new Uint8Array(tar.subarray(dataStart, dataStart + size)); // a copy, plain Uint8Array
    }
    off = next;
  }
}
