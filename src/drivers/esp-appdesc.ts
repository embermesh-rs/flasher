// The running ESP32-S3 app's image descriptor (esp_app_desc_t), read from flash, no reset.
//
// Layout facts (ESP-IDF):
// - Partition table at 0x8000: 32-byte entries, magic 0xAA 0x50, type, subtype, offset u32,
//   size u32, label[16], flags u32. App type 0: subtype 0x00 factory, 0x10 + n ota_n. Data
//   type 1 subtype 0x00 is otadata.
// - otadata: two 4 KiB sectors, each starting with esp_ota_select_entry_t { ota_seq u32,
//   seq_label[20], ota_state u32, crc u32 }, crc = esp_rom_crc32_le(UINT32_MAX, &ota_seq, 4).
//   The bootloader boots ota_((max valid seq - 1) % ota_count), by subtype: in a table with gaps
//   that slot may not exist. With no valid entry, factory if there is one, else ota_0. States 3 (INVALID) and 4 (ABORTED) are skipped.
// - App image: 24-byte header (magic 0xE9), first segment header (8 bytes), and the segment's
//   data starts with esp_app_desc_t at image offset 0x20: magic 0xABCD5432, secure_version,
//   reserv1[2], version[32] (+0x10), project_name[32] (+0x30), time[16] (+0x50), date[16] (+0x60).
//
// EmberMesh images up to 1.19.0.1 carry esp-bootloader-esp-idf's defaults (the cargo package:
// version "0.1.0", project "fw-esp"; fw-esp/src/lib.rs `esp_app_desc!()`), which is not the
// EmberMesh version. Only a version in EmberMesh's display form (four numbers, version.rs) is
// reported, so those images show "version not reported" until the firmware fills it in.
import { cleanText, parseVersionText } from "./node-version";
import type { NodeVersion } from "./types";

export interface Partition {
  type: number;
  subtype: number;
  offset: number;
  size: number;
  label: string;
}

export const OTADATA_ENTRY = 32;
export const APP_DESC_OFFSET = 0x20;
export const APP_DESC_LEN = 0x70;
export const APP_DESC_MAGIC = 0xabcd5432;

/** The entries of a partition table (stops at the first entry without the 0xAA50 magic). */
export function parsePartitions(table: Uint8Array): Partition[] {
  const out: Partition[] = [];
  const v = new DataView(table.buffer, table.byteOffset, table.byteLength);
  for (let at = 0; at + 32 <= table.length; at += 32) {
    if (table[at] !== 0xaa || table[at + 1] !== 0x50) break;
    out.push({
      type: table[at + 2] ?? 0,
      subtype: table[at + 3] ?? 0,
      offset: v.getUint32(at + 4, true),
      size: v.getUint32(at + 8, true),
      label: cString(table.subarray(at + 12, at + 28)),
    });
  }
  return out;
}

function cString(b: Uint8Array): string {
  const end = b.indexOf(0);
  let s = "";
  for (const c of end === -1 ? b : b.subarray(0, end)) s += String.fromCharCode(c);
  return s;
}

let crcTable: Uint32Array | null = null;

/** esp_rom_crc32_le(UINT32_MAX, buf): the reflected CRC-32 with a zero start register. */
export function espOtaCrc(buf: Uint8Array): number {
  if (crcTable === null) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0;
  for (const b of buf) c = (crcTable[(c ^ b) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** The OTA sequence number of a valid otadata entry, or null. */
export function otaSeq(entry: Uint8Array): number | null {
  if (entry.length < OTADATA_ENTRY) return null;
  const v = new DataView(entry.buffer, entry.byteOffset, entry.byteLength);
  const seq = v.getUint32(0, true);
  const state = v.getUint32(24, true);
  const crc = v.getUint32(28, true);
  if (seq === 0xffffffff) return null;
  if (state === 3 || state === 4) return null;
  return espOtaCrc(entry.subarray(0, 4)) === crc ? seq : null;
}

/** The otadata partition, or null. */
export function otadataPartition(parts: readonly Partition[]): Partition | null {
  return parts.find((p) => p.type === 1 && p.subtype === 0) ?? null;
}

/**
 * The app partition the bootloader starts, given the two otadata entries (null: none read). Null
 * when the table has no app, or not the slot the bootloader picks (a table with gaps): it then
 * tries the other slots, so which app runs is not known.
 */
export function bootPartition(
  parts: readonly Partition[],
  entries: readonly Uint8Array[] | null,
): Partition | null {
  const ota = parts.filter((p) => p.type === 0 && p.subtype >= 0x10 && p.subtype < 0x20);
  const slot = (n: number): Partition | null => ota.find((p) => p.subtype === 0x10 + n) ?? null;
  const factory = parts.find((p) => p.type === 0 && p.subtype === 0) ?? null;
  const seqs = (entries ?? []).map(otaSeq).filter((s): s is number => s !== null);
  if (seqs.length > 0 && ota.length > 0) {
    // Unsigned, as the bootloader counts: a sequence number of 0 wraps.
    return slot(((Math.max(...seqs) - 1) >>> 0) % ota.length);
  }
  return factory ?? slot(0);
}

export interface AppDesc {
  version: string;
  project: string;
  time: string;
  date: string;
}

/** esp_app_desc_t from the first APP_DESC_LEN bytes at image offset 0x20; null without its magic. */
export function parseAppDesc(b: Uint8Array): AppDesc | null {
  if (b.length < APP_DESC_LEN) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (v.getUint32(0, true) !== APP_DESC_MAGIC) return null;
  return {
    version: cString(b.subarray(0x10, 0x30)),
    project: cString(b.subarray(0x30, 0x50)),
    time: cString(b.subarray(0x50, 0x60)),
    date: cString(b.subarray(0x60, 0x70)),
  };
}

/** A word in the project name, and the `get role` name it stands for (the first match counts). */
const ROLE_WORDS: readonly (readonly [string, string])[] = [
  ["room-server", "room_server"],
  ["room_server", "room_server"],
  ["companion", "companion"],
  ["repeater", "repeater"],
  ["sensor", "sensor"],
  ["observer", "observer"],
  ["kiss", "kiss"],
];

/**
 * What a descriptor says in EmberMesh's terms: a version only in EmberMesh's display form
 * (`1.19.0.1`, optionally `EmberMesh v1.19.0.1`), the role when the project name holds one.
 * Null for anything else (the cargo defaults `0.1.0` / `fw-esp`, another firmware's version).
 */
export function descVersion(d: AppDesc): NodeVersion | null {
  const parsed = parseVersionText(d.version);
  if (parsed?.version == null) return null;
  if (!/^\d+\.\d+\.\d+\.\d+/.test(parsed.version)) return null;
  const project = cleanText(d.project)?.toLowerCase() ?? "";
  const ours = parsed.product === "EmberMesh" || project.includes("embermesh");
  const role = ROLE_WORDS.find(([word]) => project.includes(word))?.[1] ?? null;
  const date = cleanText(d.date);
  return {
    product: ours ? "EmberMesh" : null,
    version: parsed.version,
    build: parsed.build ?? date,
    role,
  };
}
