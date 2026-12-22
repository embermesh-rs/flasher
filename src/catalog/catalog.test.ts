import { beforeAll, describe, expect, it } from "vitest";
import { loadEm } from "../../test/load-em";
import { boards as emBoards, espChecks } from "../wasm/em";
import { buildBoards as build, internalRegions, withRelease } from "./boards";
import { BOARD_UI } from "./boards-ui";
import {
  CHIPS_WITH_DRIVER,
  HIDDEN_BOARDS,
  NEEDS_ESP_CHECKS,
  listedBoards as listed,
  rolesFor,
} from "./policy";
import type { BoardInfo } from "../wasm/types";
import type { ManifestFile } from "./types";

beforeAll(loadEm);

// The boards the vendored em-web of v1.19.0.1-rc.6 has and lists, and the ones the release after it
// adds. The tests hold for either: the em-web bump changes only vendor/em-web.
const LISTED = [
  "heltec-t1",
  "heltec-t096",
  "lilygo-techo",
  "lilygo-tdeck",
  "rak3112",
  "rak3401-1w",
  "rak4631",
  "xiao-esp32s3",
  "xiao-nrf52840",
  "xiao-nrf54l15",
];
/** Listed only by an em-web that has the ESP32-S3 board checks. */
const CHECKED = [
  "heltec-v3",
  "heltec-v4",
  "heltec-v4r8",
  "lilygo-tbeam-1w",
  "station-g2",
  "lilygo-tbeam-supreme",
];
const NEXT = [
  "seeed-t1000e",
  "seeed-sensecap-solar",
  "heltec-t114",
  "seeed-wio-tracker-l1",
  "rak-wismesh-tag",
];

const listedBoards = (all: readonly BoardInfo[]) => listed(all, espChecks !== null);
const buildBoards = (all: readonly BoardInfo[]) => build(all, espChecks !== null);
const has = (name: string): boolean => emBoards().some((b) => b.name === name);
const isNext = (): boolean => has("seeed-t1000e");
const expectedListed = (): string[] =>
  [...LISTED, ...(isNext() ? NEXT : []), ...(espChecks === null ? [] : CHECKED.filter(has))].sort();

function entry(board: string, kind: string, role: string | null, path?: string): ManifestFile {
  return {
    path: path ?? `${board}_${role ?? "x"}.${kind}`,
    size: 1,
    sha256: "0".repeat(64),
    kind,
    board,
    role,
  };
}

describe("boards-ui parity with em-web", () => {
  it("has display data for every board em-web has", () => {
    for (const b of emBoards()) {
      expect(Object.keys(BOARD_UI), b.name).toContain(b.name);
    }
  });
  it("has display data for no board outside the known ones", () => {
    const known = [...LISTED, ...NEXT, ...CHECKED, "ablabs-xiao-nrf54l15-lr2021"];
    expect(Object.keys(BOARD_UI).sort()).toEqual(known.sort());
  });
  it("gets all of the next release's boards from em-web, or none", () => {
    expect([0, NEXT.length]).toContain(NEXT.filter(has).length);
  });
  it("gets the boards that need the checks together with the checks, and lists them then", () => {
    expect(NEEDS_ESP_CHECKS).toEqual(CHECKED);
    if (espChecks !== null) expect(CHECKED.filter(has)).toEqual(CHECKED);
    const names = listed(emBoards(), false).map((b) => b.name);
    for (const n of CHECKED) expect(names).not.toContain(n);
    const ui = buildBoards(emBoards());
    for (const n of CHECKED) {
      const b = ui.find((x) => x.id === n);
      expect(b !== undefined, n).toBe(espChecks !== null);
      if (b !== undefined) expect(b.status, n).toBe(n === "lilygo-tbeam-1w" ? "ok" : "untested");
    }
  });
  it("agrees with em-web on each board's chip", () => {
    for (const b of emBoards()) {
      expect(BOARD_UI[b.name]?.chip, b.name).toBe(b.chip);
    }
  });
  it("has serial filters for every listed board that talks over Web Serial", () => {
    // nRF54L15 boards use WebUSB; their probe filter lives in the driver.
    for (const b of listedBoards(emBoards()).filter((x) => x.chip !== "nRF54L15")) {
      expect(BOARD_UI[b.name]?.usb.app.length, b.name).toBeGreaterThan(0);
      expect(BOARD_UI[b.name]?.usb.bootloader.length, b.name).toBeGreaterThan(0);
    }
  });
});

describe("policy", () => {
  it("lists the untested boards from em-web's status, hides the unreleased ABLabs carrier", () => {
    const boards = emBoards();
    const names = listedBoards(boards).map((b) => b.name);
    expect(names).not.toContain("ablabs-xiao-nrf54l15-lr2021");
    expect(names.sort()).toEqual(expectedListed());
    const status = (n: string) => boards.find((b) => b.name === n)?.status;
    expect(status("rak3112")).toBe("untested");
    expect(status("rak4631")).toBe(isNext() ? "released" : "untested");
    if (isNext()) {
      expect(status("seeed-t1000e")).toBe("released");
      for (const n of NEXT.slice(1)) expect(status(n), n).toBe("untested");
    }
    expect(status("lilygo-tdeck")).toBe("untested");
    expect(status("ablabs-xiao-nrf54l15-lr2021")).toBe("unreleased");
    // The fallback for an em-web without a status field.
    expect(HIDDEN_BOARDS).toEqual([
      "rak3112",
      "rak4631",
      "lilygo-tdeck",
      "ablabs-xiao-nrf54l15-lr2021",
    ]);
    expect(CHIPS_WITH_DRIVER).toContain("nRF54L15");
  });
  it("offers the nRF54L15 the usual tabs plus Recover, and its flash map from em-web", () => {
    const ui = buildBoards(emBoards()).find((b) => b.id === "xiao-nrf54l15");
    const info = emBoards().find((b) => b.name === "xiao-nrf54l15");
    expect(ui?.tabs).toEqual(["install", "backup", "restore", "erase", "recover"]);
    expect(ui?.via).toBe("WebUSB to the on-board debug probe");
    expect(ui?.regions.find((r) => r.id === "bonds")?.start).toBe(info?.data[0]?.addr);
    expect(ui?.regions.at(-1)?.end).toBe(info?.flashSize);
  });
  it("lists only the roles the manifest has for the board", () => {
    const files = [
      entry("xiao-esp32s3", "esp-ota", "repeater"),
      entry("xiao-esp32s3", "esp-ota", "companion"),
      entry("xiao-esp32s3", "esp-merged", "sensor"), // not the install kind
      entry("xiao-esp32s3", "esp-ota", "dev"), // not a role the UI knows
      entry("xiao-nrf52840", "nrf-dfu", "kiss"),
    ];
    const esp = { name: "xiao-esp32s3", chip: "ESP32-S3" } as const;
    expect(rolesFor(files, esp)).toEqual(["companion", "repeater"]);
    expect(rolesFor([], esp)).toEqual([]);
    expect(rolesFor(files, { name: "heltec-t1", chip: "nRF52840" })).toEqual([]);
    expect(rolesFor(files, { name: "heltec-t096", chip: "nRF52840" })).toEqual([]);
  });
  it("never lists observer unless the manifest does", () => {
    const esp = { name: "xiao-esp32s3", chip: "ESP32-S3" } as const;
    expect(rolesFor([entry("xiao-esp32s3", "esp-ota", "companion")], esp)).not.toContain(
      "observer",
    );
    expect(rolesFor([entry("xiao-esp32s3", "esp-ota", "observer")], esp)).toEqual(["observer"]);
  });
});

describe("boards", () => {
  it("builds the listed boards with no roles before a release is loaded", () => {
    const ui = buildBoards(emBoards());
    expect(ui.map((b) => b.id).sort()).toEqual(expectedListed());
    for (const b of ui) {
      expect(b.roles).toEqual([]);
      expect(b.regions.length).toBeGreaterThan(1);
    }
  });
  it("tiles each internal flash from 0 to its size with no gap or overlap", () => {
    for (const info of emBoards()) {
      const r = internalRegions(info);
      expect(r[0]?.start, info.name).toBe(0);
      expect(r[r.length - 1]?.end, info.name).toBe(info.flashSize);
      r.slice(1).forEach((x, i) => {
        expect(x.start, `${info.name} ${x.id}`).toBe(r[i]?.end);
      });
    }
  });
  it("puts the data windows where em-web says", () => {
    const info = emBoards().find((b) => b.name === "xiao-nrf52840");
    const ui = buildBoards(emBoards()).find((b) => b.id === "xiao-nrf52840");
    const bonds = ui?.regions.find((r) => r.id === "bonds");
    expect(bonds?.start).toBe(info?.data[0]?.addr);
    expect(ui?.regions.find((r) => r.id === "boot")).toBeDefined();
    expect(ui?.ext).toHaveLength(1);
  });
  it("applies a release: roles, default role and image names from the manifest", () => {
    const base = buildBoards(emBoards()).find((b) => b.id === "xiao-esp32s3");
    if (!base) throw new Error("missing board");
    const b = withRelease(base, [
      entry("xiao-esp32s3", "esp-ota", "repeater", "a.ota"),
      entry("xiao-esp32s3", "esp-ota", "kiss", "k.ota"),
    ]);
    expect(b.roles).toEqual(["repeater", "kiss"]);
    expect(b.defaultRole).toBe("repeater");
    expect(b.images).toEqual({ repeater: "a.ota", kiss: "k.ota" });
    expect(b.otafixImage).toBeNull();
  });
});
