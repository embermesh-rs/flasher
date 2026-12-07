// Builders for ESP32-S3 images that em-web accepts: a partition table, an app image, a merged file.
import { createHash } from "node:crypto";

export const FLASH = 0x80_0000; // xiao-esp32s3 is 8 MiB
export const BOARD = "xiao-esp32s3";
export const OTA0 = { addr: 0x10000, len: 0x1c6000 };
export const BONDS = { addr: 0x39c000, len: 0x4000 };
export const LFS = { addr: 0x3a0000, len: 0x60000 };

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

/** EmberMesh's xiao_esp32s3.csv as a 0x1000 table with its MD5 row. */
export function oursTable(): Uint8Array {
  const rows = Buffer.concat([
    row(1, 2, 0x9000, 0x4000, "nvs"),
    row(1, 0, 0xd000, 0x2000, "otadata"),
    row(1, 1, 0xf000, 0x1000, "phy_init"),
    row(0, 0x10, 0x10000, 0x1c6000, "ota_0"),
    row(0, 0x11, 0x1e0000, 0x1bc000, "ota_1"),
    row(1, 0x06, BONDS.addr, BONDS.len, "bonds"),
    row(1, 0x83, LFS.addr, LFS.len, "lfs"),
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

/** A one-segment app image with the app descriptor magic and a valid checksum. */
export function appImage(fill: number, dataLen = 0x400, desc = true): Uint8Array {
  const header = Buffer.alloc(24, 0);
  header[0] = 0xe9;
  header[1] = 1;
  header[3] = 0x3f; // 8 MiB flash size nibble
  header.writeUInt16LE(9, 12);
  const seg = Buffer.alloc(8 + dataLen, fill);
  seg.writeUInt32LE(0x4200_0000, 0);
  seg.writeUInt32LE(dataLen, 4);
  seg.writeUInt32LE(desc ? 0xabcd_5432 : 0x1234_5678, 8);
  let sum = 0xef;
  for (let i = 8; i < seg.length; i++) sum ^= seg[i] ?? 0;
  const pos = 24 + seg.length;
  const at = pos + 15 - (pos % 16);
  const tail = Buffer.alloc(at + 1 - pos, 0);
  tail[tail.length - 1] = sum;
  return new Uint8Array(Buffer.concat([header, seg, tail]));
}

/** A merged image: bootloader marker at 0, the table at 0x8000, the app at 0x10000. */
export function mergedImage(app: Uint8Array, boot = 0x11): Uint8Array {
  const out = new Uint8Array(0x10000 + app.length + 0x100).fill(0xff);
  const bl = appImage(boot, 0x100, false);
  out.set(bl, 0);
  out.set(oursTable(), 0x8000);
  out.set(app, 0x10000);
  return out;
}
