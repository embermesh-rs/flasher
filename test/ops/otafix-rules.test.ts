// The OTAFIX update rules (em-web's otafixCheck/otafixAfterCheck through ops/otafix-rules) and
// the manifest's otafix entries.
import { describe, expect, it, vi } from "vitest";
import { gdfuFor, gdfuTested, otafixAccepts, otafixFor } from "../../src/catalog/policy";
import { setBoardData } from "../../src/catalog/board-data";
import { readGdfuChecks } from "../../src/wasm/gdfu-checks";
import { NRF_BOARD, NRF_PAGE } from "../board-pages";
import type { ManifestFile, OtafixBootloader } from "../../src/catalog/types";
import { validateManifest } from "../../src/catalog/manifest";
import { otafixNotApplied, otafixVerdict, pinnedJson } from "../../src/ops/otafix-rules";
import { cfg } from "./keys-mock";
import { useOps } from "./setup";
import { setOtafixEnabled } from "../../src/catalog/policy";

// OTAFIX is switched off in the shipped site; these tests cover the flow itself.
setOtafixEnabled(true);

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

useOps();

const PIN: OtafixBootloader = {
  name: "OTAFIX",
  version: "0.9.2-OTAFIX2.3-BP1.4",
  boardId: "RAK4631-R",
  replacesBoardIds: ["WisBlock-RAK4631-Board"],
  softdevice: "S140 6.1.1",
  upstreamUrl: "https://example.invalid/u.uf2",
  upstreamSha256: "a".repeat(64),
};
const RAK = "rak3401-1w";

const info = (version: string, boardId: string): string =>
  `UF2 Bootloader ${version} lib/nrfx (v2.0.0)\nModel: RAK4631\nBoard-ID: ${boardId}\n`;

describe("otafixVerdict (em-web otafixCheck)", () => {
  it("accepts an older bootloader with the package's or a replaced stock Board-ID", () => {
    const v = otafixVerdict(RAK, info("0.6.1", "WisBlock-RAK4631-Board"), PIN);
    expect(v.ok && v.plan.stock).toBe(true);
    expect(v.ok && v.plan.appBase).toBe(0x26000);
    expect(otafixVerdict(RAK, info("0.9.2-OTAFIX2.1", "RAK4631-R"), PIN).ok).toBe(true);
  });
  it("says current for the pinned version or newer, and refuses another Board-ID or SoftDevice", () => {
    const cur = otafixVerdict(RAK, info(PIN.version, "RAK4631-R"), PIN);
    expect(cur).toMatchObject({ ok: false, current: true, code: "E_OTAFIX_NOT_NEWER" });
    expect(otafixVerdict(RAK, info("1.0.0", "RAK4631-R"), PIN)).toMatchObject({ current: true });
    const other = otafixVerdict(RAK, info("0.6.1", "Other"), PIN);
    expect(other).toMatchObject({ ok: false, current: false, code: "E_OTAFIX_BOARD" });
    expect(!other.ok && other.why).toMatch(/^The bootloader reports Board-ID Other.*\.$/);
    expect(
      otafixVerdict(RAK, info("0.6.1", "RAK4631-R"), { ...PIN, softdevice: "S140 7.3.0" }),
    ).toMatchObject({ code: "E_OTAFIX_SD" });
  });
  it("accepts an unreadable version only from a known stock Board-ID", () => {
    const text = (id: string): string => `UF2 Bootloader\nModel: RAK4631\nBoard-ID: ${id}\n`;
    expect(otafixVerdict(RAK, text("WisBlock-RAK4631-Board"), PIN).ok).toBe(true);
    expect(otafixVerdict(RAK, text("RAK4631-R"), PIN).ok).toBe(false);
  });
  it("hands em-web only the pinned fields", () => {
    expect(JSON.parse(pinnedJson(PIN))).toEqual({
      name: PIN.name,
      version: PIN.version,
      boardId: PIN.boardId,
      replacesBoardIds: PIN.replacesBoardIds,
      softdevice: PIN.softdevice,
    });
  });
});

describe("otafixNotApplied (em-web otafixAfterCheck)", () => {
  it("is null once INFO_UF2.TXT shows the pinned version and Board-ID", () => {
    expect(otafixNotApplied(info(PIN.version, PIN.boardId), PIN)).toBeNull();
    expect(otafixNotApplied(info("0.6.1", PIN.boardId), PIN)).toMatch(/not applied/);
    expect(otafixNotApplied(info(PIN.version, "Other"), PIN)).not.toBeNull();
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

describe("manifest gdfu-dfu entries", () => {
  const entry = (patch: Partial<OtafixBootloader>): unknown => ({
    path: "tools/x_915_update-gdfu.zip",
    size: 1,
    sha256: "0".repeat(64),
    kind: "gdfu-dfu",
    board: RAK,
    role: null,
    bootloader: { ...PIN, name: "GDFU", band: "915", ...patch },
  });
  const listed = (patch: Partial<OtafixBootloader>): ReturnType<typeof gdfuFor> =>
    gdfuFor(
      validateManifest(
        {
          format: 1,
          tag: "v1.0.0",
          version: "1.0.0",
          prerelease: false,
          commit: "c".repeat(40),
          created: "2026-12-07T10:00:00Z",
          otaKey: cfg.ota,
          files: [entry(patch)],
        },
        "v1.0.0",
      ).files,
      RAK,
    );

  it("offers a GDFU build under its band, never as OTAFIX", () => {
    expect(listed({})["915"]?.bootloader?.band).toBe("915");
    const file = listed({})["915"];
    expect(file && otafixFor([file], RAK)).toBeNull();
  });

  it("never offers a missing or unknown band, or another name", () => {
    expect(listed({ band: undefined })).toEqual({});
    expect(listed({ band: "920" })).toEqual({});
    expect(listed({ name: "OTAFIX" })).toEqual({});
  });
});

describe("em-web's GDFU exports and pages", () => {
  it("needs both functions, and refuses an answer it does not know", () => {
    expect(readGdfuChecks({})).toBeNull();
    expect(readGdfuChecks({ gdfuCheck: () => null })).toBeNull();
    const rules = readGdfuChecks({ gdfuCheck: () => ({}), gdfuAfterCheck: () => undefined });
    expect(() => rules?.gdfuCheck(RAK, "", "{}", false)).toThrow("does not know");
  });

  it("takes a page without gdfuTested as not tested", () => {
    setBoardData([NRF_BOARD]);
    expect(gdfuTested(NRF_BOARD.name)).toBe(false);
    setBoardData([{ ...NRF_BOARD, page: { ...NRF_PAGE, gdfuTested: true } }]);
    expect(gdfuTested(NRF_BOARD.name)).toBe(true);
    setBoardData([]);
  });
});
