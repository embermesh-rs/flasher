// DFU package handling for the legacy (adafruit-nrfutil) serial DFU.
//
// The init packet layout and the CRC16 follow adafruit-nrfutil (BSD-3-Clause,
// github.com/adafruit/Adafruit_nRF52_nrfutil), `nrfutil dfu genpkg` for an application image.
// A package holds exactly one image: an application, or a bootloader (the OTAFIX updater, packed
// by embermesh-flasher xtask/src/otafix.rs with manifest key "bootloader").
import { unzipSync } from "fflate";
import { DeviceError } from "../types";

/** nRF52 application images are below the bootloader; 0xD0000 is the project's upper bound. */
export const MAX_APP_END = 0xd0000;
/** Largest .bin accepted (an nRF52840 has 1 MiB of flash). */
export const MAX_BIN_BYTES = 0x10_0000;
const MAX_ZIP_ENTRIES = 16;
const MAX_MANIFEST_BYTES = 16 * 1024;
const MAX_SD_REQ = 16;

export const NRF52_DEVICE_TYPE = 0x0052;
/**
 * The init packet device revision the Adafruit bootloader requires before it takes a SoftDevice
 * or bootloader image on an nRF52840 ("unlock" value): ADAFRUIT_DEV_REV in src/dfu_init.c of
 * Adafruit_nRF52_Bootloader and its OTAFIX fork (github.com/oltaco/Adafruit_nRF52_Bootloader_OTAFIX),
 * checked when `image_type & (DFU_UPDATE_SD | DFU_UPDATE_BL)`.
 */
export const NRF52840_UNLOCK_REV = 52840;
export const UF2_FAMILY_NRF52840 = 0xada52840;

const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffff_ffff;

function bad(message: string, cause?: unknown): DeviceError {
  return new DeviceError(
    "DFU_PACKAGE",
    "untouched",
    message,
    cause === undefined ? undefined : { cause },
  );
}

/** CRC16-CCITT as adafruit-nrfutil calc_crc16 (init 0xFFFF by default). */
export function crc16(data: Uint8Array, init = 0xffff): number {
  let crc = init;
  for (const byte of data) {
    crc = ((crc >> 8) & 0x00ff) | ((crc << 8) & 0xff00);
    crc ^= byte;
    crc ^= (crc & 0x00ff) >> 4;
    crc ^= (crc << 8) << 4;
    crc ^= ((crc & 0x00ff) << 4) << 1;
  }
  return crc & 0xffff;
}

/** The one image kind a package may hold. */
export type DfuImageKind = "application" | "bootloader";

export interface DfuManifest {
  dfuVersion: number;
  /** Which manifest key held the image. */
  kind: DfuImageKind;
  image: {
    binFile: string;
    datFile: string;
    initPacket: {
      applicationVersion: number;
      deviceRevision: number;
      deviceType: number;
      firmwareCrc16: number;
      softdeviceReq: number[];
    };
  };
}

export interface DfuZip {
  bin: Uint8Array;
  dat: Uint8Array;
  kind: DfuImageKind;
  manifest: DfuManifest;
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function onlyKeys(o: Record<string, unknown>, keys: readonly string[], what: string): void {
  for (const k of Object.keys(o)) {
    if (!keys.includes(k)) throw bad(`manifest.json: unexpected field "${k}" in ${what}.`);
  }
}

function uint(o: Record<string, unknown>, key: string, max: number, what: string): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > max) {
    throw bad(`manifest.json: ${what}.${key} must be an integer in 0..${String(max)}.`);
  }
  return v;
}

function fileName(o: Record<string, unknown>, kind: DfuImageKind, key: string): string {
  const v = o[key];
  if (typeof v !== "string" || !/^[A-Za-z0-9._-]{1,100}$/.test(v) || v.startsWith(".")) {
    throw bad(`manifest.json: ${kind}.${key} is not a plain file name.`);
  }
  return v;
}

/**
 * Strictly parse a legacy DFU manifest.json: exactly one image, under "application" or
 * "bootloader" (nrfutil's other kinds, softdevice and softdevice_bootloader, are refused).
 */
export function parseManifest(text: string): DfuManifest {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (e) {
    throw bad("manifest.json is not valid JSON.", e);
  }
  if (!isRecord(root)) throw bad("manifest.json: expected an object.");
  onlyKeys(root, ["manifest"], "the top level");
  const m = root["manifest"];
  if (!isRecord(m)) throw bad('manifest.json: missing "manifest" object.');
  onlyKeys(m, ["application", "bootloader", "dfu_version"], "manifest");
  const dv = m["dfu_version"];
  if (typeof dv !== "number" || !Number.isFinite(dv)) throw bad("manifest.json: bad dfu_version.");
  const kinds = (["application", "bootloader"] as const).filter((k) => k in m);
  const kind = kinds[0];
  if (kinds.length !== 1 || kind === undefined) {
    throw bad(
      "The package must hold exactly one image, an application or a bootloader (nothing else).",
    );
  }
  const app = m[kind];
  if (!isRecord(app)) throw bad(`manifest.json: ${kind} must be an object.`);
  onlyKeys(app, ["bin_file", "dat_file", "init_packet_data"], kind);
  const ip = app["init_packet_data"];
  if (!isRecord(ip)) throw bad("manifest.json: missing init_packet_data.");
  onlyKeys(
    ip,
    ["application_version", "device_revision", "device_type", "firmware_crc16", "softdevice_req"],
    "init_packet_data",
  );
  const sd = ip["softdevice_req"];
  if (!Array.isArray(sd) || sd.length > MAX_SD_REQ) {
    throw bad("manifest.json: softdevice_req must be a short list.");
  }
  const softdeviceReq = sd.map((v: unknown) => {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > UINT16_MAX) {
      throw bad("manifest.json: softdevice_req entries must be 16-bit integers.");
    }
    return v;
  });
  return {
    dfuVersion: dv,
    kind,
    image: {
      binFile: fileName(app, kind, "bin_file"),
      datFile: fileName(app, kind, "dat_file"),
      initPacket: {
        applicationVersion: uint(ip, "application_version", UINT32_MAX, "init_packet_data"),
        deviceRevision: uint(ip, "device_revision", UINT16_MAX, "init_packet_data"),
        deviceType: uint(ip, "device_type", UINT16_MAX, "init_packet_data"),
        firmwareCrc16: uint(ip, "firmware_crc16", UINT16_MAX, "init_packet_data"),
        softdeviceReq,
      },
    },
  };
}

export interface InitPacketFields {
  deviceType: number;
  deviceRev: number;
  appVersion: number;
  sdReq: number[];
  crc16: number;
}

/** Parse a legacy init packet (.dat); throws DFU_PACKAGE if its length or counts disagree. */
export function parseInitPacket(dat: Uint8Array): InitPacketFields {
  if (dat.length < 12 || dat.length > 12 + 2 * MAX_SD_REQ)
    throw bad("The init packet (.dat) has an unexpected size.");
  const v = new DataView(dat.buffer, dat.byteOffset, dat.byteLength);
  const n = v.getUint16(8, true);
  if (dat.length !== 12 + 2 * n)
    throw bad("The init packet (.dat) length does not match its sd_req count.");
  const sdReq: number[] = [];
  for (let i = 0; i < n; i++) sdReq.push(v.getUint16(10 + 2 * i, true));
  return {
    deviceType: v.getUint16(0, true),
    deviceRev: v.getUint16(2, true),
    appVersion: v.getUint32(4, true),
    sdReq,
    crc16: v.getUint16(10 + 2 * n, true),
  };
}

/**
 * Unzip a legacy DFU package (`*-ota.zip`, or an OTAFIX `*_update-otafix-*.zip`). Exactly three
 * entries are allowed: manifest.json and the image's .bin and .dat. The image CRC16 is checked
 * against the manifest and the .dat, and the .dat must say what manifest.json says (device type,
 * revision, version, SoftDevice list). A bootloader image must be whole 32-bit words (the
 * bootloader refuses others) and carry the unlock revision.
 */
export function readDfuZip(bytes: Uint8Array): DfuZip {
  let files: Record<string, Uint8Array>;
  let count = 0;
  try {
    files = unzipSync(bytes, {
      filter: (f) => {
        count++;
        if (count > MAX_ZIP_ENTRIES) throw new Error("too many entries");
        if (f.originalSize > MAX_BIN_BYTES) throw new Error(`entry ${f.name} too large`);
        return true;
      },
    });
  } catch (e) {
    throw bad("The DFU package is not a readable zip file.", e);
  }
  const names = Object.keys(files);
  const manifestBytes = files["manifest.json"];
  if (manifestBytes === undefined) throw bad("The DFU package has no manifest.json.");
  if (manifestBytes.length > MAX_MANIFEST_BYTES) throw bad("manifest.json is too large.");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes);
  } catch (e) {
    throw bad("manifest.json is not UTF-8.", e);
  }
  const manifest = parseManifest(text);
  const { binFile, datFile, initPacket } = manifest.image;
  if (binFile === datFile || binFile === "manifest.json" || datFile === "manifest.json") {
    throw bad("manifest.json names the same file twice.");
  }
  if (names.length !== 3 || !names.includes(binFile) || !names.includes(datFile)) {
    throw bad("The DFU package must hold exactly manifest.json, one .bin and one .dat.");
  }
  const bin = files[binFile];
  const dat = files[datFile];
  if (bin === undefined || dat === undefined) throw bad("The DFU package is missing its image.");
  if (bin.length === 0 || bin.length > MAX_BIN_BYTES)
    throw bad("The image has an unreasonable size.");
  const crc = crc16(bin);
  if (crc !== initPacket.firmwareCrc16)
    throw bad("The image does not match the CRC16 in manifest.json.");
  const fields = parseInitPacket(dat);
  if (fields.crc16 !== crc) throw bad("The image does not match the CRC16 in its init packet.");
  if (
    fields.deviceType !== initPacket.deviceType ||
    fields.deviceRev !== initPacket.deviceRevision ||
    fields.appVersion !== initPacket.applicationVersion ||
    !sameList(fields.sdReq, initPacket.softdeviceReq)
  ) {
    throw bad("The init packet (.dat) differs from what manifest.json says.");
  }
  if (manifest.kind === "bootloader") {
    if (bin.length % 4 !== 0) throw bad("The bootloader image is not whole 32-bit words.");
    if (fields.deviceRev !== NRF52840_UNLOCK_REV) {
      throw bad(
        `The bootloader package's device revision is ${String(fields.deviceRev)}, not the nRF52840 unlock value ${String(NRF52840_UNLOCK_REV)}.`,
      );
    }
  }
  return { bin, dat, kind: manifest.kind, manifest };
}

function sameList(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((x, i) => b[i] === x);
}

export interface InitPacketInput {
  bin: Uint8Array;
  /** SoftDevice ids the image requires (e.g. [0xB6]); empty means "any" (0xFFFE), as nrfutil. */
  sdReq: readonly number[];
  deviceType?: number;
  deviceRev?: number;
  appVersion?: number;
}

/**
 * The legacy, unsigned init packet exactly as `nrfutil dfu genpkg --application` writes it:
 * device_type u16, device_rev u16, app_version u32, sd_req count u16, sd_req u16 each, CRC16 u16
 * of the image; all little-endian. Defaults: type 0x0052, rev 0xFFFF, version 0xFFFFFFFF.
 */
export function makeInitPacket(i: InitPacketInput): Uint8Array {
  const deviceType = i.deviceType ?? NRF52_DEVICE_TYPE;
  const deviceRev = i.deviceRev ?? UINT16_MAX;
  const appVersion = i.appVersion ?? UINT32_MAX;
  const inRange = (v: number, max: number): boolean => Number.isInteger(v) && v >= 0 && v <= max;
  if (
    !inRange(deviceType, UINT16_MAX) ||
    !inRange(deviceRev, UINT16_MAX) ||
    !inRange(appVersion, UINT32_MAX)
  ) {
    throw bad("Init packet device type, revision or version is out of range.");
  }
  if (i.bin.length === 0 || i.bin.length > MAX_BIN_BYTES)
    throw bad("The application image has an unreasonable size.");
  const sd = i.sdReq.length === 0 ? [0xfffe] : [...i.sdReq];
  if (sd.length > MAX_SD_REQ || sd.some((s) => !inRange(s, UINT16_MAX))) {
    throw bad("The SoftDevice requirement list is invalid.");
  }
  const out = new Uint8Array(12 + 2 * sd.length);
  const v = new DataView(out.buffer);
  v.setUint16(0, deviceType, true);
  v.setUint16(2, deviceRev, true);
  v.setUint32(4, appVersion, true);
  v.setUint16(8, sd.length, true);
  sd.forEach((s, k) => {
    v.setUint16(10 + 2 * k, s, true);
  });
  v.setUint16(10 + 2 * sd.length, crc16(i.bin), true);
  return out;
}

const UF2_MAGIC0 = 0x0a324655;
const UF2_MAGIC1 = 0x9e5d5157;
const UF2_MAGIC_END = 0x0ab16f30;
const UF2_FLAG_FAMILY = 0x2000;
const UF2_FLAG_NOT_MAIN = 0x1;
const UF2_BLOCK = 512;
const UF2_MAX_PAYLOAD = 476;
const UF2_MAX_BLOCKS = 4096;

export interface Uf2Options {
  /** Highest allowed end address (exclusive). Default MAX_APP_END. */
  maxEnd?: number;
  /** Accepted family id. Default 0xADA52840. */
  family?: number;
}

/**
 * Flatten a UF2 file into one application binary starting at `appBase`. Every block must carry
 * the family id, lie in [appBase, maxEnd), and the lowest address must be exactly `appBase`
 * (otherwise the image is not an application for this bootloader). Gaps are filled with 0xFF
 * (what nrfutil's hex-to-bin does); overlapping blocks are refused.
 */
export function uf2ToBin(uf2: Uint8Array, appBase: number, o: Uf2Options = {}): Uint8Array {
  const maxEnd = o.maxEnd ?? MAX_APP_END;
  const family = o.family ?? UF2_FAMILY_NRF52840;
  if (uf2.length === 0 || uf2.length % UF2_BLOCK !== 0)
    throw bad("UF2: file size is not a multiple of 512.");
  const n = uf2.length / UF2_BLOCK;
  if (n > UF2_MAX_BLOCKS) throw bad("UF2: too many blocks.");
  const v = new DataView(uf2.buffer, uf2.byteOffset, uf2.byteLength);
  const blocks: { addr: number; at: number; len: number }[] = [];
  const seen = new Set<number>();
  let lo = Infinity;
  let hi = 0;
  for (let b = 0; b < n; b++) {
    const at = b * UF2_BLOCK;
    if (
      v.getUint32(at, true) !== UF2_MAGIC0 ||
      v.getUint32(at + 4, true) !== UF2_MAGIC1 ||
      v.getUint32(at + 508, true) !== UF2_MAGIC_END
    ) {
      throw bad(`UF2: block ${String(b)} has bad magic.`);
    }
    const flags = v.getUint32(at + 8, true);
    if ((flags & UF2_FLAG_NOT_MAIN) !== 0)
      throw bad(`UF2: block ${String(b)} is not for main flash.`);
    if ((flags & UF2_FLAG_FAMILY) === 0 || v.getUint32(at + 28, true) !== family) {
      throw bad(`UF2: block ${String(b)} is not family 0x${family.toString(16).toUpperCase()}.`);
    }
    const addr = v.getUint32(at + 12, true);
    const len = v.getUint32(at + 16, true);
    if (len === 0 || len > UF2_MAX_PAYLOAD)
      throw bad(`UF2: block ${String(b)} has a bad payload size.`);
    if (v.getUint32(at + 20, true) !== b || v.getUint32(at + 24, true) !== n) {
      throw bad(`UF2: block ${String(b)} is misnumbered.`);
    }
    if (addr < appBase || addr + len > maxEnd) {
      throw bad(`UF2: block ${String(b)} is outside the application range.`);
    }
    if (seen.has(addr)) throw bad(`UF2: duplicate block at 0x${addr.toString(16)}.`);
    seen.add(addr);
    blocks.push({ addr, at, len });
    lo = Math.min(lo, addr);
    hi = Math.max(hi, addr + len);
  }
  if (lo !== appBase) {
    throw bad(`UF2: image starts at 0x${lo.toString(16)}, expected 0x${appBase.toString(16)}.`);
  }
  const out = new Uint8Array(hi - appBase).fill(0xff);
  const filled = new Uint8Array(hi - appBase);
  for (const { addr, at, len } of blocks) {
    const off = addr - appBase;
    if (filled.subarray(off, off + len).some((x) => x !== 0)) throw bad("UF2: overlapping blocks.");
    filled.fill(1, off, off + len);
    out.set(uf2.subarray(at + 32, at + 32 + len), off);
  }
  return out;
}
