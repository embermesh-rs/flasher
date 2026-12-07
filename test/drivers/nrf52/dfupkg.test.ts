import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  NRF52840_UNLOCK_REV,
  crc16,
  makeInitPacket,
  parseInitPacket,
  parseManifest,
  readDfuZip,
  uf2ToBin,
} from "../../../src/drivers/nrf52/dfupkg";
import { DeviceError } from "../../../src/drivers/types";
import vectors from "./vectors.json";

const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, "hex"));
const toHex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

function pkgError(fn: () => unknown): DeviceError {
  try {
    fn();
  } catch (e) {
    if (e instanceof DeviceError) return e;
    throw e;
  }
  throw new Error("expected a DeviceError");
}

describe("makeInitPacket", () => {
  const bin = hex(vectors.genpkg.bin);
  it("is byte-identical to `nrfutil dfu genpkg --dev-type 0x0052` (python vectors)", () => {
    expect(vectors.genpkg.cases.length).toBe(4);
    for (const c of vectors.genpkg.cases) {
      const appVersion = c.args.length > 0 ? 0x01020304 : undefined;
      expect(toHex(makeInitPacket({ bin, sdReq: c.sdReq, appVersion }))).toBe(c.dat);
    }
  });
  it("defaults: type 0x0052, rev 0xFFFF, version 0xFFFFFFFF, sd_req 0xFFFE when empty", () => {
    const p = parseInitPacket(makeInitPacket({ bin, sdReq: [] }));
    expect(p).toEqual({
      deviceType: 0x52,
      deviceRev: 0xffff,
      appVersion: 0xffff_ffff,
      sdReq: [0xfffe],
      crc16: crc16(bin),
    });
  });
  it("rejects out-of-range fields and an empty image", () => {
    expect(pkgError(() => makeInitPacket({ bin, sdReq: [0x1_0000] })).code).toBe("DFU_PACKAGE");
    expect(pkgError(() => makeInitPacket({ bin, sdReq: [1], deviceType: -1 })).code).toBe(
      "DFU_PACKAGE",
    );
    expect(pkgError(() => makeInitPacket({ bin, sdReq: [1], appVersion: 2 ** 32 })).code).toBe(
      "DFU_PACKAGE",
    );
    expect(pkgError(() => makeInitPacket({ bin: new Uint8Array(0), sdReq: [1] })).code).toBe(
      "DFU_PACKAGE",
    );
    expect(pkgError(() => makeInitPacket({ bin, sdReq: new Array<number>(17).fill(1) })).code).toBe(
      "DFU_PACKAGE",
    );
  });
  it("parseInitPacket rejects a length that disagrees with the sd_req count", () => {
    const ok = makeInitPacket({ bin, sdReq: [0xb6] });
    expect(pkgError(() => parseInitPacket(ok.subarray(0, 13))).code).toBe("DFU_PACKAGE");
    expect(pkgError(() => parseInitPacket(new Uint8Array(4))).code).toBe("DFU_PACKAGE");
  });
});

describe("real EmberMesh release packages", () => {
  const dir = path.resolve(import.meta.dirname, "../../../../embermesh/fw-nrf/out");
  const zips = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith("-ota.zip")) : [];
  it.skipIf(zips.length === 0)(
    "readDfuZip + makeInitPacket reproduce each .dat byte for byte",
    () => {
      for (const name of zips) {
        const z = readDfuZip(new Uint8Array(readFileSync(path.join(dir, name))));
        const made = makeInitPacket({
          bin: z.bin,
          sdReq: z.manifest.image.initPacket.softdeviceReq,
          deviceType: z.manifest.image.initPacket.deviceType,
          deviceRev: z.manifest.image.initPacket.deviceRevision,
          appVersion: z.manifest.image.initPacket.applicationVersion,
        });
        expect(toHex(made), name).toBe(toHex(z.dat));
        // and with only the documented defaults
        expect(
          toHex(makeInitPacket({ bin: z.bin, sdReq: z.manifest.image.initPacket.softdeviceReq })),
          name,
        ).toBe(toHex(z.dat));
      }
    },
  );
});

// --- readDfuZip ---------------------------------------------------------------------------

const BIN = Uint8Array.from({ length: 300 }, (_, i) => (i * 5) & 0xff);
function manifestJson(
  over: Record<string, unknown> = {},
  app: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    manifest: {
      application: {
        bin_file: "a.bin",
        dat_file: "a.dat",
        init_packet_data: {
          application_version: 0xffff_ffff,
          device_revision: 0xffff,
          device_type: 0x52,
          firmware_crc16: crc16(BIN),
          softdevice_req: [0xb6],
        },
        ...app,
      },
      dfu_version: 0.5,
      ...over,
    },
  });
}
function buildZip(files: Record<string, Uint8Array | string>): Uint8Array {
  const out: Record<string, Uint8Array> = {};
  for (const [k, v] of Object.entries(files)) out[k] = typeof v === "string" ? strToU8(v) : v;
  return zipSync(out);
}
const GOOD = (): Record<string, Uint8Array | string> => ({
  "manifest.json": manifestJson(),
  "a.bin": BIN,
  "a.dat": makeInitPacket({ bin: BIN, sdReq: [0xb6] }),
});

describe("readDfuZip", () => {
  it("reads a good package", () => {
    const z = readDfuZip(buildZip(GOOD()));
    expect(z.bin).toEqual(BIN);
    expect(z.kind).toBe("application");
    expect(z.manifest.image.initPacket.softdeviceReq).toEqual([0xb6]);
    expect(z.manifest.image.binFile).toBe("a.bin");
  });
  it("rejects a .dat whose SoftDevice list or revision differs from manifest.json", () => {
    const sd = { ...GOOD(), "a.dat": makeInitPacket({ bin: BIN, sdReq: [0x123] }) };
    expect(pkgError(() => readDfuZip(buildZip(sd))).message).toContain("differs");
    const rev = { ...GOOD(), "a.dat": makeInitPacket({ bin: BIN, sdReq: [0xb6], deviceRev: 1 }) };
    expect(pkgError(() => readDfuZip(buildZip(rev))).code).toBe("DFU_PACKAGE");
  });
  it.each([
    ["not a zip", () => new Uint8Array([1, 2, 3, 4])],
    ["empty input", () => new Uint8Array(0)],
    ["no manifest", () => buildZip({ "a.bin": BIN, "a.dat": new Uint8Array(14) })],
    ["an extra file", () => buildZip({ ...GOOD(), "extra.bin": BIN })],
    ["a missing .dat", () => buildZip({ "manifest.json": manifestJson(), "a.bin": BIN })],
    ["a missing .bin", () => buildZip({ ...GOOD(), "a.bin": undefined as never })],
    [
      "a CRC that disagrees with the manifest",
      () => buildZip({ ...GOOD(), "a.bin": Uint8Array.of(...BIN, 1) }),
    ],
    [
      "a .dat CRC that disagrees",
      () =>
        buildZip({
          ...GOOD(),
          "a.dat": makeInitPacket({ bin: Uint8Array.of(1, 2), sdReq: [0xb6] }),
        }),
    ],
    ["a malformed .dat", () => buildZip({ ...GOOD(), "a.dat": new Uint8Array(5) })],
    ["an empty .bin", () => buildZip({ ...GOOD(), "a.bin": new Uint8Array(0) })],
    ["oversize entries", () => buildZip({ ...GOOD(), "a.bin": new Uint8Array(0x10_0001) })],
    ["invalid JSON", () => buildZip({ ...GOOD(), "manifest.json": "{nope" })],
    [
      "a non-UTF-8 manifest",
      () => buildZip({ ...GOOD(), "manifest.json": Uint8Array.of(0xff, 0xfe) }),
    ],
    [
      "a bootloader image beside the app",
      () => buildZip({ ...GOOD(), "manifest.json": manifestJson({ bootloader: {} }) }),
    ],
    [
      "a softdevice-only package",
      () =>
        buildZip({
          ...GOOD(),
          "manifest.json": JSON.stringify({ manifest: { softdevice: {}, dfu_version: 0.5 } }),
        }),
    ],
    [
      "an unexpected application field",
      () => buildZip({ ...GOOD(), "manifest.json": manifestJson({}, { extra: 1 }) }),
    ],
    [
      "a path in bin_file",
      () => buildZip({ ...GOOD(), "manifest.json": manifestJson({}, { bin_file: "../a.bin" }) }),
    ],
    [
      "the same file as bin and dat",
      () => buildZip({ ...GOOD(), "manifest.json": manifestJson({}, { dat_file: "a.bin" }) }),
    ],
  ])("rejects %s", (_n, make) => {
    expect(pkgError(() => readDfuZip(make())).code).toBe("DFU_PACKAGE");
  });
  it("rejects too many entries", () => {
    const files = GOOD();
    for (let i = 0; i < 20; i++) files[`f${String(i)}`] = "x";
    expect(pkgError(() => readDfuZip(buildZip(files))).code).toBe("DFU_PACKAGE");
  });
});

describe("parseManifest", () => {
  it("rejects wrong types and ranges", () => {
    for (const bad of [
      "[]",
      "null",
      "{}",
      JSON.stringify({ manifest: { application: {}, dfu_version: 0.5 } }),
      manifestJson({ dfu_version: "0.5" }),
      manifestJson({}, { init_packet_data: { device_type: 1 } }),
    ]) {
      expect(pkgError(() => parseManifest(bad)).code).toBe("DFU_PACKAGE");
    }
    const tooBig = JSON.parse(manifestJson()) as {
      manifest: { application: { init_packet_data: Record<string, unknown> } };
    };
    tooBig.manifest.application.init_packet_data["device_type"] = 0x1_0000;
    expect(pkgError(() => parseManifest(JSON.stringify(tooBig))).code).toBe("DFU_PACKAGE");
    tooBig.manifest.application.init_packet_data["device_type"] = 0x52;
    tooBig.manifest.application.init_packet_data["softdevice_req"] = ["182"];
    expect(pkgError(() => parseManifest(JSON.stringify(tooBig))).code).toBe("DFU_PACKAGE");
  });
});

// --- uf2ToBin -----------------------------------------------------------------------------

interface BlockOpts {
  addr: number;
  data: Uint8Array;
  no: number;
  of: number;
  family?: number;
  flags?: number;
  magic1?: number;
}
function uf2Block(o: BlockOpts): Uint8Array {
  const b = new Uint8Array(512);
  const v = new DataView(b.buffer);
  v.setUint32(0, 0x0a32_4655, true);
  v.setUint32(4, o.magic1 ?? 0x9e5d_5157, true);
  v.setUint32(8, o.flags ?? 0x2000, true);
  v.setUint32(12, o.addr, true);
  v.setUint32(16, o.data.length, true);
  v.setUint32(20, o.no, true);
  v.setUint32(24, o.of, true);
  v.setUint32(28, o.family ?? 0xada5_2840, true);
  b.set(o.data, 32);
  v.setUint32(508, 0x0ab1_6f30, true);
  return b;
}
function uf2(
  blocks: { addr: number; data: Uint8Array }[],
  over: Partial<BlockOpts> = {},
): Uint8Array {
  return Buffer.concat(blocks.map((b, i) => uf2Block({ ...b, no: i, of: blocks.length, ...over })));
}
const D = (n: number, v: number): Uint8Array => new Uint8Array(n).fill(v);
const BASE = 0x26000;

describe("uf2ToBin", () => {
  it("flattens contiguous blocks", () => {
    const out = uf2ToBin(
      uf2([
        { addr: BASE, data: D(256, 1) },
        { addr: BASE + 256, data: D(256, 2) },
      ]),
      BASE,
    );
    expect(out.length).toBe(512);
    expect(out[0]).toBe(1);
    expect(out[511]).toBe(2);
  });
  it("accepts blocks in any order and fills gaps with 0xFF", () => {
    const out = uf2ToBin(
      uf2([
        { addr: BASE + 512, data: D(256, 3) },
        { addr: BASE, data: D(256, 1) },
      ]),
      BASE,
    );
    expect(out.length).toBe(768);
    expect(out[300]).toBe(0xff);
    expect(out[600]).toBe(3);
  });
  it("accepts a single 1-byte block at the base", () => {
    expect(uf2ToBin(uf2([{ addr: BASE, data: D(1, 9) }]), BASE)).toEqual(Uint8Array.of(9));
  });
  it.each([
    ["empty file", () => new Uint8Array(0)],
    ["a length not a multiple of 512", () => new Uint8Array(500)],
    ["bad magic", () => uf2([{ addr: BASE, data: D(256, 1) }], { magic1: 1 })],
    ["a wrong family", () => uf2([{ addr: BASE, data: D(256, 1) }], { family: 0xe48b_ff56 })],
    ["no family flag", () => uf2([{ addr: BASE, data: D(256, 1) }], { flags: 0 })],
    ["the not-main-flash flag", () => uf2([{ addr: BASE, data: D(256, 1) }], { flags: 0x2001 })],
    ["a base other than the board's", () => uf2([{ addr: BASE + 0x1000, data: D(256, 1) }])],
    [
      "an address below the base",
      () =>
        uf2([
          { addr: 0x1000, data: D(256, 1) },
          { addr: BASE, data: D(256, 1) },
        ]),
    ],
    [
      "an address past the limit",
      () =>
        uf2([
          { addr: BASE, data: D(256, 1) },
          { addr: 0xd0000 - 100, data: D(256, 1) },
        ]),
    ],
    [
      "a duplicate address",
      () =>
        uf2([
          { addr: BASE, data: D(256, 1) },
          { addr: BASE, data: D(256, 2) },
        ]),
    ],
    [
      "overlapping blocks",
      () =>
        uf2([
          { addr: BASE, data: D(256, 1) },
          { addr: BASE + 100, data: D(256, 2) },
        ]),
    ],
    ["a zero-length payload", () => uf2([{ addr: BASE, data: new Uint8Array(0) }])],
  ])("rejects %s", (_n, make) => {
    expect(pkgError(() => uf2ToBin(make(), BASE)).code).toBe("DFU_PACKAGE");
  });
  it("rejects misnumbered blocks and an oversize payload", () => {
    const f = uf2([
      { addr: BASE, data: D(256, 1) },
      { addr: BASE + 256, data: D(256, 1) },
    ]);
    new DataView(f.buffer, f.byteOffset).setUint32(512 + 20, 5, true);
    expect(pkgError(() => uf2ToBin(f, BASE)).code).toBe("DFU_PACKAGE");
    const g = uf2([{ addr: BASE, data: D(256, 1) }]);
    new DataView(g.buffer, g.byteOffset).setUint32(16, 477, true);
    expect(pkgError(() => uf2ToBin(g, BASE)).code).toBe("DFU_PACKAGE");
  });
  it("rejects more blocks than the bound", () => {
    expect(pkgError(() => uf2ToBin(new Uint8Array(512 * 4097), BASE)).code).toBe("DFU_PACKAGE");
  });
  it("honours a custom family and limit", () => {
    const f = uf2([{ addr: BASE, data: D(256, 1) }], { family: 0x1234 });
    expect(uf2ToBin(f, BASE, { family: 0x1234 }).length).toBe(256);
    expect(
      pkgError(() => uf2ToBin(uf2([{ addr: BASE, data: D(256, 1) }]), BASE, { maxEnd: BASE + 100 }))
        .code,
    ).toBe("DFU_PACKAGE");
  });
});

// --- OTAFIX bootloader packages ----------------------------------------------------------------

/**
 * A package as embermesh-flasher `xtask otafix-pack` (xtask/src/otafix.rs, `dfu_pkg::Kind::
 * Bootloader`) writes it: manifest key "bootloader", device_revision 52840 (the unlock value), the
 * board's one SoftDevice in sd_req, an image of whole words, member names `<stem>.bin/.dat`. The
 * fields are those of the real xiao_nrf52840_update-otafix-0.9.2-OTAFIX2.3-BP1.4.zip (S140 7.3.0,
 * sd_req 0x0123); its 39 KB image is replaced by a short one so the fixture stays small.
 */
const BL = Uint8Array.from({ length: 1024 }, (_, i) => (i * 7 + 3) & 0xff);
function otafixZip(o: { rev?: number; sdReq?: number[]; bin?: Uint8Array } = {}): Uint8Array {
  const bin = o.bin ?? BL;
  const sdReq = o.sdReq ?? [0x0123];
  const rev = o.rev ?? NRF52840_UNLOCK_REV;
  const stem = "xiao_nrf52840_update-otafix-0.9.2-OTAFIX2.3-BP1.4";
  const manifest = JSON.stringify({
    manifest: {
      bootloader: {
        bin_file: `${stem}.bin`,
        dat_file: `${stem}.dat`,
        init_packet_data: {
          application_version: 0xffff_ffff,
          device_revision: rev,
          device_type: 0x52,
          firmware_crc16: crc16(bin),
          softdevice_req: sdReq,
        },
      },
      dfu_version: 0.5,
    },
  });
  return buildZip({
    "manifest.json": manifest,
    [`${stem}.bin`]: bin,
    [`${stem}.dat`]: makeInitPacket({ bin, sdReq, deviceRev: rev }),
  });
}

describe("readDfuZip: OTAFIX bootloader packages", () => {
  it("reads the bootloader image and says so", () => {
    const z = readDfuZip(otafixZip());
    expect(z.kind).toBe("bootloader");
    expect(z.manifest.kind).toBe("bootloader");
    expect(z.bin).toEqual(BL);
    expect(z.manifest.image.initPacket.deviceRevision).toBe(52840);
    expect(z.manifest.image.initPacket.softdeviceReq).toEqual([0x0123]);
    expect(parseInitPacket(z.dat)).toMatchObject({
      deviceType: 0x52,
      deviceRev: 52840,
      appVersion: 0xffff_ffff,
      sdReq: [0x0123],
      crc16: crc16(BL),
    });
  });
  it("parses the .dat of the real xiao package", () => {
    // xiao_nrf52840_update-otafix-0.9.2-OTAFIX2.3-BP1.4.dat: 5200 68ce ffff ffff 0100 2301 48a5
    expect(parseInitPacket(hex("520068ceffffffff0100230148a5"))).toEqual({
      deviceType: 0x52,
      deviceRev: 52840,
      appVersion: 0xffff_ffff,
      sdReq: [0x0123],
      crc16: 42312,
    });
  });
  it("refuses a bootloader without the unlock revision, or not whole words", () => {
    expect(pkgError(() => readDfuZip(otafixZip({ rev: 0xffff }))).message).toContain("unlock");
    expect(pkgError(() => readDfuZip(otafixZip({ bin: BL.subarray(0, 1022) }))).message).toContain(
      "32-bit words",
    );
  });
  it("refuses a package with both an application and a bootloader", () => {
    const both = JSON.parse(manifestJson()) as { manifest: Record<string, unknown> };
    both.manifest["bootloader"] = both.manifest["application"];
    expect(pkgError(() => parseManifest(JSON.stringify(both))).message).toContain("exactly one");
  });
});
