import { existsSync, readdirSync } from "node:fs";
import { open } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  APP_DESC_LEN,
  APP_DESC_OFFSET,
  bootPartition,
  descVersion,
  espOtaCrc,
  otaSeq,
  otadataPartition,
  parseAppDesc,
  parsePartitions,
  type Partition,
} from "../../src/drivers/esp-appdesc";
import { appDesc, emberTable, otaEntry } from "./esp-fixtures";

const parts = parsePartitions(emberTable());
const label = (p: Partition | null): string | null => p?.label ?? null;

describe("partition table", () => {
  it("reads every entry and stops at the end marker", () => {
    expect(parts.map((p) => p.label)).toEqual([
      "nvs",
      "otadata",
      "phy_init",
      "ota_0",
      "ota_1",
      "bonds",
      "lfs",
    ]);
    expect(parts[3]).toEqual({
      type: 0,
      subtype: 0x10,
      offset: 0x10000,
      size: 0x1c6000,
      label: "ota_0",
    });
    expect(parsePartitions(new Uint8Array(0x1000).fill(0xff))).toEqual([]);
    expect(parsePartitions(new Uint8Array(0))).toEqual([]);
    expect(otadataPartition(parts)?.offset).toBe(0xd000);
  });
});

describe("otadata", () => {
  it("checks the CRC the way the ROM does (seq 1 from a real RAK3112's otadata)", () => {
    // private-docs/backups/esp32s3-3CDC756F93E4-20261130/full-a.bin at 0xe000: seq 1, crc 0x4743989a.
    expect(espOtaCrc(Uint8Array.from([1, 0, 0, 0]))).toBe(0x4743989a);
    expect(otaSeq(otaEntry(1, 0xffffffff, 0x4743989a))).toBe(1);
    expect(otaSeq(otaEntry(1, 0xffffffff, 0x4743989b))).toBeNull();
    expect(otaSeq(new Uint8Array(32).fill(0xff))).toBeNull();
    expect(otaSeq(otaEntry(2, 3))).toBeNull(); // INVALID
    expect(otaSeq(otaEntry(2, 4))).toBeNull(); // ABORTED
    expect(otaSeq(otaEntry(2, 2))).toBe(2); // VALID
    expect(otaSeq(new Uint8Array(8))).toBeNull();
  });

  it("picks the slot the bootloader boots", () => {
    const blank = new Uint8Array(32).fill(0xff);
    expect(label(bootPartition(parts, null))).toBe("ota_0");
    expect(label(bootPartition(parts, [blank, blank]))).toBe("ota_0");
    expect(label(bootPartition(parts, [otaEntry(1), blank]))).toBe("ota_0");
    expect(label(bootPartition(parts, [otaEntry(1), otaEntry(2)]))).toBe("ota_1");
    expect(label(bootPartition(parts, [otaEntry(3), otaEntry(2)]))).toBe("ota_0");
    // The bootloader takes a sequence number of 0 too: 0 - 1 wraps, so of two slots the second.
    expect(label(bootPartition(parts, [otaEntry(0), blank]))).toBe("ota_1");
    // A bad CRC on the newer entry: the older one counts.
    expect(label(bootPartition(parts, [otaEntry(1), otaEntry(2, 0xffffffff, 0)]))).toBe("ota_0");
    // A factory app is booted when otadata is empty.
    const withFactory = [
      ...parts,
      { type: 0, subtype: 0, offset: 0x400000, size: 0x1000, label: "factory" },
    ];
    expect(label(bootPartition(withFactory, [blank, blank]))).toBe("factory");
    expect(bootPartition([], null)).toBeNull();
  });

  it("knows no slot when the one the bootloader picks is not in the table", () => {
    const slot = (n: number) => ({
      type: 0,
      subtype: 0x10 + n,
      offset: 0x10000 * (n + 1),
      size: 0x10000,
      label: `ota_${String(n)}`,
    });
    const gap = [slot(2), slot(0)];
    // (seq - 1) % 2 slots, by subtype: ota_0 or ota_1, never ota_2.
    expect(label(bootPartition(gap, [otaEntry(1)]))).toBe("ota_0");
    expect(bootPartition(gap, [otaEntry(2)])).toBeNull();
    expect(label(bootPartition(gap, [otaEntry(3)]))).toBe("ota_0");
    expect(label(bootPartition(gap, null))).toBe("ota_0");
    expect(bootPartition([slot(1)], null)).toBeNull();
  });
});

describe("app descriptor", () => {
  it("parses the fields and requires the magic", () => {
    expect(parseAppDesc(appDesc("1.19.0.1", "embermesh-repeater"))).toEqual({
      version: "1.19.0.1",
      project: "embermesh-repeater",
      time: "12:00:00",
      date: "2026-12-07",
    });
    expect(parseAppDesc(new Uint8Array(APP_DESC_LEN).fill(0xff))).toBeNull();
    expect(parseAppDesc(new Uint8Array(4))).toBeNull();
  });

  it("reports only EmberMesh's four-part version form", () => {
    const parse = (v: string, p: string) => {
      const d = parseAppDesc(appDesc(v, p));
      return d === null ? null : descVersion(d);
    };
    expect(parse("1.19.0.1", "embermesh-room_server")).toEqual({
      product: "EmberMesh",
      version: "1.19.0.1",
      build: "2026-12-07",
      role: "room_server",
    });
    // The images of the releases spell it with a hyphen, as the manifest does.
    expect(parse("1.19.0.1", "embermesh-room-server")?.role).toBe("room_server");
    expect(parse("1.19.0.1", "embermesh-g2-room-server-uplink")?.role).toBe("room_server");
    expect(parse("EmberMesh v1.19.0.1", "fw-esp")?.product).toBe("EmberMesh");
    expect(parse("1.19.0.1", "fw-esp")?.product).toBeNull();
    // The cargo defaults of today's images, and other firmware: not reported.
    expect(parse("0.1.0", "fw-esp")).toBeNull();
    expect(parse("esp-idf: v4.4.7", "arduino-lib-builder")).toBeNull();
    expect(parse("v1.18.0", "meshcore")).toBeNull();
  });
});

// ---- the real images ---------------------------------------------------------------------------

const OUT = fileURLToPath(new URL("../../../embermesh/fw-esp/out/", import.meta.url));
const merged = existsSync(OUT) ? readdirSync(OUT).filter((f) => f.endsWith("-merged.bin")) : [];

async function readAt(file: string, at: number, len: number): Promise<Uint8Array> {
  const fh = await open(file, "r");
  try {
    const b = new Uint8Array(len);
    await fh.read(b, 0, len, at);
    return b;
  } finally {
    await fh.close();
  }
}

describe.skipIf(merged.length === 0)("fw-esp/out merged images", () => {
  it("finds the descriptor of every image, which carries the version or the cargo defaults", async () => {
    for (const f of merged) {
      const file = OUT + f;
      const p = parsePartitions(await readAt(file, 0x8000, 0x1000));
      const od = otadataPartition(p);
      expect(od, f).not.toBeNull();
      if (od === null) continue;
      const entries = [
        await readAt(file, od.offset, 32),
        await readAt(file, od.offset + 0x1000, 32),
      ];
      const app = bootPartition(p, entries);
      expect(app?.label, f).toBe("ota_0");
      if (app === null) continue;
      const desc = parseAppDesc(await readAt(file, app.offset + APP_DESC_OFFSET, APP_DESC_LEN));
      expect(desc, f).not.toBeNull();
      if (desc === null) continue;
      // Images from before the descriptor was filled in have cargo's defaults; newer ones say
      // which board and role they are, and the firmware version.
      if (desc.project === "fw-esp") {
        expect(desc.version).toMatch(/^\d+\.\d+\.\d+$/);
        expect(descVersion(desc), f).toBeNull();
      } else {
        expect(desc.project, f).toMatch(/^embermesh-/);
        expect(descVersion(desc)?.version, f).toMatch(/^\d+\.\d+\.\d+\.\d+/);
      }
    }
  });
});
