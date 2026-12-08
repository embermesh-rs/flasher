// ESP-IDF flash structures for the ESP32-S3 tests, built from the layouts in
// src/drivers/esp-appdesc.ts.
import { APP_DESC_LEN, espOtaCrc } from "../../src/drivers/esp-appdesc";

export function tableEntry(
  type: number,
  subtype: number,
  offset: number,
  size: number,
  label: string,
): Uint8Array {
  const e = new Uint8Array(32);
  const v = new DataView(e.buffer);
  e.set([0xaa, 0x50, type, subtype]);
  v.setUint32(4, offset, true);
  v.setUint32(8, size, true);
  e.set(new TextEncoder().encode(label).subarray(0, 16), 12);
  return e;
}

/** The EmberMesh XIAO ESP32-S3 table (fw-esp/out/xiao_esp32s3_*-merged.bin). */
export function emberTable(): Uint8Array {
  const t = new Uint8Array(0x1000).fill(0xff);
  const rows: [number, number, number, number, string][] = [
    [1, 2, 0x9000, 0x4000, "nvs"],
    [1, 0, 0xd000, 0x2000, "otadata"],
    [1, 1, 0xf000, 0x1000, "phy_init"],
    [0, 0x10, 0x10000, 0x1c6000, "ota_0"],
    [0, 0x11, 0x1e0000, 0x1bc000, "ota_1"],
    [1, 6, 0x39c000, 0x4000, "bonds"],
    [1, 0x83, 0x3a0000, 0x60000, "lfs"],
  ];
  rows.forEach((r, i) => {
    t.set(tableEntry(...r), i * 32);
  });
  return t;
}

/** An esp_ota_select_entry_t with a correct CRC (or the given one). */
export function otaEntry(seq: number, state = 0xffffffff, crc?: number): Uint8Array {
  const e = new Uint8Array(32).fill(0xff);
  const v = new DataView(e.buffer);
  v.setUint32(0, seq, true);
  v.setUint32(24, state, true);
  v.setUint32(28, crc ?? espOtaCrc(e.subarray(0, 4)), true);
  return e;
}

/** esp_app_desc_t as it sits at image offset 0x20. */
export function appDesc(version: string, project: string, date = "2026-12-07"): Uint8Array {
  const d = new Uint8Array(APP_DESC_LEN);
  new DataView(d.buffer).setUint32(0, 0xabcd5432, true);
  const t = new TextEncoder();
  d.set(t.encode(version).subarray(0, 31), 0x10);
  d.set(t.encode(project).subarray(0, 31), 0x30);
  d.set(t.encode("12:00:00"), 0x50);
  d.set(t.encode(date), 0x60);
  return d;
}
