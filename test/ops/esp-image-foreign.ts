// A merged image with someone else's partition table that fills the whole 8 MiB flash, as a
// vendor "full flash" image does: its plan writes 0..flashSize, over bonds and /lfs.
import { createHash } from "node:crypto";
import { FLASH, appImage } from "./esp-image";

function row(type: number, sub: number, off: number, size: number, name: string): Buffer {
  const b = Buffer.alloc(32, 0);
  b.writeUInt16LE(0x50aa, 0);
  b[2] = type;
  b[3] = sub;
  b.writeUInt32LE(off, 4);
  b.writeUInt32LE(size, 8);
  b.write(name, 12, "latin1");
  return b;
}

export function foreignTable(): Uint8Array {
  const rows = Buffer.concat([
    row(1, 2, 0x9000, 0x5000, "nvs"),
    row(1, 0, 0xe000, 0x2000, "otadata"),
    row(0, 0x10, 0x10000, 0x300000, "app0"),
    row(1, 0x82, 0x310000, 0x4f0000, "spiffs"),
  ]);
  const t = Buffer.alloc(0x1000, 0xff);
  rows.copy(t);
  const md = Buffer.alloc(32, 0xff);
  md[0] = 0xeb;
  md[1] = 0xeb;
  createHash("md5").update(rows).digest().copy(md, 16);
  md.copy(t, rows.length);
  return new Uint8Array(t);
}

export function foreignMerged(fill = 0x66): Uint8Array {
  const out = new Uint8Array(FLASH).fill(0xff);
  out.set(appImage(0x11, 0x100, false), 0);
  out.set(foreignTable(), 0x8000);
  out.set(appImage(fill), 0x10000);
  // Vendor data across the rest of the flash (a filesystem image).
  out.fill(0x5a, 0x310000, 0x320000);
  return out;
}
