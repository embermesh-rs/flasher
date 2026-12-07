// The pure parts of the OTAFIX update and the UF2 window of the bond cross-check.
import { describe, expect, it, vi } from "vitest";
import { otafixAccepts, otafixFor } from "../../src/catalog/policy";
import type { ManifestFile, OtafixBootloader } from "../../src/catalog/types";
import { validateManifest } from "../../src/catalog/manifest";
import { uf2Window } from "../../src/drivers/nrf52/dfupkg";
import {
  compareVersions,
  otafixRefusal,
  softdeviceAppBase,
  versionNumbers,
} from "../../src/ops/otafix";
import { currentUf2 } from "../drivers/nrf52/fake-nrf";
import { cfg } from "./keys-mock";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

const PIN: OtafixBootloader = {
  name: "OTAFIX",
  version: "0.9.2-OTAFIX2.3-BP1.4",
  boardId: "RAK4631-R",
  replacesBoardIds: ["WisBlock-RAK4631-Board"],
  softdevice: "S140 6.1.1",
  upstreamUrl: "https://example.invalid/u.uf2",
  upstreamSha256: "a".repeat(64),
};
const RAK = { name: "rak3401-1w", app: { addr: 0x26000 } };

describe("versions", () => {
  it("reads the numbers of the first version token", () => {
    expect(versionNumbers("UF2 Bootloader 0.9.2-OTAFIX2.3-BP1.4")).toEqual([0, 9, 2, 2, 3, 1, 4]);
    expect(versionNumbers("UF2 Bootloader 0.6.1")).toEqual([0, 6, 1]);
    expect(versionNumbers("UF2 Bootloader")).toBeNull();
  });
  it("orders numerically, a prefix being lower", () => {
    expect(compareVersions("UF2 Bootloader 0.6.1", PIN.version)).toBe(-1);
    expect(compareVersions("UF2 Bootloader 0.9.2", PIN.version)).toBe(-1);
    expect(compareVersions("UF2 Bootloader 0.9.10", "0.9.2")).toBe(1);
    expect(compareVersions(`UF2 Bootloader ${PIN.version}`, PIN.version)).toBe(0);
    expect(compareVersions("UF2 Bootloader 0.9.2-OTAFIX2.4", PIN.version)).toBe(1);
    expect(compareVersions("none", PIN.version)).toBeNull();
  });
  it("maps a SoftDevice to its app base", () => {
    expect(softdeviceAppBase("S140 6.1.1")).toBe(0x26000);
    expect(softdeviceAppBase("S140 7.3.0")).toBe(0x27000);
    expect(softdeviceAppBase("S132 6.1.1")).toBeNull();
  });
});

describe("otafixRefusal", () => {
  const info = (version: string, boardId: string) => ({ version, model: "m", boardId });
  it("accepts an older bootloader with the package's or a replaced stock Board-ID", () => {
    expect(
      otafixRefusal(RAK, info("UF2 Bootloader 0.6.1", "WisBlock-RAK4631-Board"), PIN),
    ).toBeNull();
    expect(otafixRefusal(RAK, info("UF2 Bootloader 0.9.2-OTAFIX2.1", "RAK4631-R"), PIN)).toBeNull();
  });
  it("refuses another Board-ID, equal or newer versions, and a SoftDevice mismatch", () => {
    expect(otafixRefusal(RAK, info("UF2 Bootloader 0.6.1", "Other"), PIN)).toContain("Board-ID");
    expect(otafixRefusal(RAK, info(`UF2 Bootloader ${PIN.version}`, "RAK4631-R"), PIN)).toContain(
      "already",
    );
    expect(otafixRefusal(RAK, info("UF2 Bootloader 1.0.0", "RAK4631-R"), PIN)).toContain("newer");
    expect(
      otafixRefusal(RAK, info("UF2 Bootloader 0.6.1", "RAK4631-R"), {
        ...PIN,
        softdevice: "S140 7.3.0",
      }),
    ).toContain("SoftDevice");
  });
  it("accepts an unreadable version only from a known stock Board-ID", () => {
    expect(otafixRefusal(RAK, info("UF2 Bootloader", "WisBlock-RAK4631-Board"), PIN)).toBeNull();
    expect(otafixRefusal(RAK, info("UF2 Bootloader", "RAK4631-R"), PIN)).toContain(
      "cannot be compared",
    );
  });
});

describe("otafixFor", () => {
  const entry = (boardId: string, replaces: string[]): ManifestFile => ({
    path: `tools/xiao_${boardId}.zip`,
    size: 1,
    sha256: "0".repeat(64),
    kind: "otafix-dfu",
    board: "xiao-nrf52840",
    role: null,
    bootloader: { ...PIN, boardId, replacesBoardIds: replaces },
  });
  const plain = entry("XIAO-OTAFIX", ["Seeed_XIAO_nRF52840"]);
  const sense = entry("XIAO-Sense-OTAFIX", ["Seeed_XIAO_nRF52840_Sense"]);
  it("picks the package for the drive's Board-ID", () => {
    const files = [plain, sense];
    expect(otafixFor(files, "xiao-nrf52840")).toBe(plain);
    expect(otafixFor(files, "xiao-nrf52840", "Seeed_XIAO_nRF52840_Sense")).toBe(sense);
    expect(otafixFor(files, "xiao-nrf52840", "XIAO-OTAFIX")).toBe(plain);
    expect(otafixFor(files, "xiao-nrf52840", "Other")).toBeNull();
    expect(otafixAccepts({ ...plain, bootloader: undefined }, "XIAO-OTAFIX")).toBe(false);
  });
});

describe("uf2Window", () => {
  const data = Uint8Array.from({ length: 4096 }, (_, i) => i & 0xff);
  const uf2 = currentUf2(data, 0x10000);
  it("cuts a window out of the blocks that cover it", () => {
    expect(uf2Window(uf2, 0x10100, 0x300)).toEqual(data.subarray(0x100, 0x400));
  });
  it("gives null for a window not fully covered, or a file that is not UF2 blocks", () => {
    expect(uf2Window(uf2, 0x10f00, 0x200)).toBeNull();
    expect(uf2Window(uf2.subarray(0, 100), 0x10000, 16)).toBeNull();
    expect(uf2Window(uf2, 0x10000, 0)).toBeNull();
  });
});

describe("manifest otafix-dfu entries", () => {
  const base = {
    format: 1,
    tag: "v1.0.0",
    version: "1.0.0",
    prerelease: false,
    commit: "c".repeat(40),
    created: "2026-12-07T10:00:00Z",
    otaKey: cfg.ota,
  };
  const file = (bootloader: unknown) => ({
    path: "tools/rak_update-otafix.zip",
    size: 1,
    sha256: "0".repeat(64),
    kind: "otafix-dfu",
    board: "rak3401-1w",
    role: null,
    dfu: { sdReq: [182] },
    bootloader,
  });
  it("keeps replacesBoardIds and dfu.sdReq", () => {
    const m = validateManifest({ ...base, files: [file(PIN)] }, "v1.0.0");
    expect(m.files[0]?.bootloader?.replacesBoardIds).toEqual(["WisBlock-RAK4631-Board"]);
    expect(m.files[0]?.dfu?.sdReq).toEqual([182]);
  });
  it("rejects replacesBoardIds that is not a list of strings", () => {
    expect(() =>
      validateManifest({ ...base, files: [file({ ...PIN, replacesBoardIds: [1] })] }, "v1.0.0"),
    ).toThrow("replacesBoardIds");
  });
});
