// pickDrive for the bench: reads INFO_UF2.TXT and CURRENT.UF2 from the UF2 bootloader drive of
// the one board with this USB serial. The drive is found by its /dev/disk/by-id name (which holds
// the serial), checked to be FAT with lsblk, and mounted read-only with udisksctl when nothing has
// mounted it yet. Nothing is written to it. Size caps are those of src/transport/fsa.ts.
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const DISK_DIR = "/dev/disk/by-id";
const MAX_INFO_BYTES = 64 * 1024;
const MAX_CURRENT_UF2_BYTES = 4 * 1024 * 1024;
const TOOL_MS = 30_000;

async function lsblk(col, dev) {
  const { stdout } = await run("lsblk", ["-rno", col, dev], { timeout: TOOL_MS });
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
}

/** lsblk -r escapes spaces and other bytes as \xNN. */
function unescape(s) {
  return s.replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(Number.parseInt(h, 16)));
}

/** The whole-disk by-id entry of the board's drive (no -partN), or null while it is absent. */
async function driveEntry(serial) {
  let names;
  try {
    names = await readdir(DISK_DIR);
  } catch {
    return null;
  }
  const hits = names.filter(
    (n) => n.startsWith("usb-") && n.includes(`_${serial}-`) && !/-part\d+$/.test(n),
  );
  if (hits.length > 1) throw new Error(`more than one drive claims serial ${serial}: ${hits.join(", ")}`);
  return hits[0] ? join(DISK_DIR, hits[0]) : null;
}

/** A regular file of the drive, no symlink followed, refused (not cut) above `cap`. */
async function readCapped(path, cap) {
  const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error(`${path} is not a regular file`);
    const buf = Buffer.alloc(cap + 1);
    let n = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, null);
      if (bytesRead === 0) break;
      n += bytesRead;
      if (n > cap) throw new Error(`${path} is larger than ${cap} bytes`);
    }
    return new Uint8Array(buf.buffer, buf.byteOffset, n).slice();
  } finally {
    await fh.close();
  }
}

/** The flash span the UF2 blocks cover, for the log: "blocks N, 0xLO..0xHI". */
function uf2Span(uf2) {
  const v = new DataView(uf2.buffer, uf2.byteOffset, uf2.byteLength);
  let lo = Infinity;
  let hi = 0;
  let n = 0;
  const kinds = new Set();
  for (let at = 0; at + 512 <= uf2.length; at += 512) {
    const addr = v.getUint32(at + 12, true);
    const len = v.getUint32(at + 16, true);
    lo = Math.min(lo, addr);
    hi = Math.max(hi, addr + len);
    n++;
    // Header facts only (flags, payload size, family), never payload bytes.
    kinds.add(
      `flags=0x${v.getUint32(at + 8, true).toString(16)} len=${len} fam=0x${v.getUint32(at + 28, true).toString(16)}`,
    );
  }
  return n === 0
    ? "no blocks"
    : `${n} blocks, 0x${lo.toString(16)}..0x${hi.toString(16)}, headers {${[...kinds].join("; ")}}`;
}

/**
 * @param {string} serial the board's USB serial
 * @param {(line: string) => void} log
 * @param {number} waitMs how long to wait for the drive to appear
 */
export async function readBootDrive(serial, log, waitMs = 30_000) {
  const deadline = Date.now() + waitMs;
  let entry = null;
  while ((entry = await driveEntry(serial)) === null) {
    if (Date.now() > deadline) throw new Error(`no UF2 drive with serial ${serial} appeared`);
    await new Promise((r) => setTimeout(r, 200));
  }
  const dev = await realpath(entry);
  const fs = await lsblk("FSTYPE", dev);
  if (!(fs.length > 0 && fs.every((f) => f === "vfat"))) {
    throw new Error(`${entry} is not a FAT volume (${fs.join(",") || "none"}); not reading it`);
  }
  let mount = (await lsblk("MOUNTPOINT", dev))[0];
  if (mount === undefined) {
    await run("udisksctl", ["mount", "--no-user-interaction", "-o", "ro", "-b", dev], {
      timeout: TOOL_MS,
    });
    mount = (await lsblk("MOUNTPOINT", dev))[0];
    if (mount === undefined) throw new Error(`${entry} is not mounted after udisksctl mount`);
    log(`drive: mounted ${entry} read-only at ${unescape(mount)}`);
  }
  const dir = unescape(mount);
  const t = Date.now();
  const info = await readCapped(join(dir, "INFO_UF2.TXT"), MAX_INFO_BYTES);
  const currentUf2 = await readCapped(join(dir, "CURRENT.UF2"), MAX_CURRENT_UF2_BYTES);
  log(
    `drive: ${entry} -> INFO_UF2.TXT ${info.length} B, CURRENT.UF2 ${currentUf2.length} B (${Date.now() - t} ms), ${uf2Span(currentUf2)}`,
  );
  return { infoUf2: new TextDecoder("utf-8", { fatal: true }).decode(info), currentUf2 };
}
