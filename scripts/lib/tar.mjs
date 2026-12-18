// A minimal ustar writer for tests, fixtures and the bench: regular files only, names up to 100
// bytes (or split into prefix and name with `prefix`). Node only (uses Buffer and zlib).
import { gzipSync } from "node:zlib";

/**
 * @typedef {{ name: string, data: Uint8Array, prefix?: string, type?: string }} TarEntry
 */

/**
 * @param {readonly TarEntry[]} entries
 * @returns {Buffer} the tar archive, ended by two zero blocks
 */
export function makeTar(entries) {
  /** @type {Buffer[]} */
  const parts = [];
  for (const e of entries) {
    const h = Buffer.alloc(512);
    h.write(e.name, 0, 100, "utf8");
    h.write("0000644\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(e.data.length.toString(8).padStart(11, "0") + "\0", 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148);
    h.write(e.type ?? "0", 156);
    h.write("ustar\0" + "00", 257);
    if (e.prefix !== undefined) h.write(e.prefix, 345, 155, "utf8");
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    parts.push(h, Buffer.from(e.data), Buffer.alloc((512 - (e.data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

/**
 * @param {Record<string, Uint8Array>} files name to bytes
 * @returns {Buffer} a gzipped tar of them
 */
export function tarGzOf(files) {
  return gzipSync(makeTar(Object.entries(files).map(([name, data]) => ({ name, data }))));
}
