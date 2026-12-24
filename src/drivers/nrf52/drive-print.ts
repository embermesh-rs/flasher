// What ties the bootloader drive to the port: the length and SHA-256 of the node's data windows as
// CURRENT.UF2 shows them. The maintenance tool on the port must report the same (driver.ts
// `#checkDrive`), for nothing runs on the node between the two reads. Never the bytes themselves.
import type { BackupFileName } from "../../wasm/types";
import { sha256Hex } from "../util";

/** The start of one data window, as far as the drive shows it. */
export interface PrintPart {
  /** Whole 4 KiB sectors, from the start of the window. */
  len: number;
  sha256: string;
  /** All of it is erased flash, as on any other blank node. */
  erased: boolean;
}

export type DrivePrint = ReadonlyMap<BackupFileName, PrintPart>;

/** Whether it can tell two nodes apart: erased data is the same on every blank node. */
export function showsData(print: DrivePrint): boolean {
  return [...print.values()].some((x) => !x.erased);
}

const SECTOR = 4096;
const BLOCK = 512;
const NOT_MAIN_FLASH = 0x1;
const MAX_PAYLOAD = 476;

/**
 * Read from the blocks that are really there: how far a bootloader's CURRENT.UF2 reaches is up to
 * the bootloader. A window whose first sector is not whole in the file is left out.
 */
export async function drivePrint(
  uf2: Uint8Array,
  windows: readonly { name: BackupFileName; addr: number; size: number }[],
): Promise<DrivePrint> {
  const v = new DataView(uf2.buffer, uf2.byteOffset, uf2.byteLength);
  const out = new Map<BackupFileName, PrintPart>();
  for (const w of windows) {
    const data = new Uint8Array(w.size);
    const there = new Uint8Array(w.size);
    try {
      for (let at = 0; at + BLOCK <= uf2.length; at += BLOCK) {
        if (
          v.getUint32(at, true) !== 0x0a32_4655 ||
          v.getUint32(at + 4, true) !== 0x9e5d_5157 ||
          v.getUint32(at + 508, true) !== 0x0ab1_6f30 ||
          (v.getUint32(at + 8, true) & NOT_MAIN_FLASH) !== 0
        ) {
          continue;
        }
        const addr = v.getUint32(at + 12, true);
        const end = addr + Math.min(v.getUint32(at + 16, true), MAX_PAYLOAD);
        const from = Math.max(addr, w.addr);
        const to = Math.min(end, w.addr + w.size);
        if (from >= to) continue;
        const payload = at + 32 - addr;
        data.set(uf2.subarray(payload + from, payload + to), from - w.addr);
        there.fill(1, from - w.addr, to - w.addr);
      }
      const gap = there.indexOf(0);
      const len = Math.floor((gap < 0 ? w.size : gap) / SECTOR) * SECTOR;
      if (len === 0) continue;
      const shown = data.subarray(0, len);
      out.set(w.name, {
        len,
        sha256: await sha256Hex(shown),
        erased: shown.every((x) => x === 0xff),
      });
    } finally {
      data.fill(0);
    }
  }
  return out;
}
