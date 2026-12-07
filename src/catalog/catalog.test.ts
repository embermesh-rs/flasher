import { beforeAll, describe, expect, it } from "vitest";
import { loadEm } from "../../test/load-em";
import { boards as emBoards } from "../wasm/em";
import { buildBoards, internalRegions, withRelease } from "./boards";
import { BOARD_UI } from "./boards-ui";
import { CHIPS_WITH_DRIVER, HIDDEN_BOARDS, listedBoards, rolesFor } from "./policy";
import type { ManifestFile } from "./types";

beforeAll(loadEm);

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
  it("has display data for exactly the boards em-web has", () => {
    expect(Object.keys(BOARD_UI).sort()).toEqual(
      emBoards()
        .map((b) => b.name)
        .sort(),
    );
  });
  it("agrees with em-web on each board's chip", () => {
    for (const b of emBoards()) expect(BOARD_UI[b.name]?.chip).toBe(b.chip);
  });
  it("has serial filters for every listed board", () => {
    for (const b of listedBoards(emBoards())) {
      expect(BOARD_UI[b.name]?.usb.app.length, b.name).toBeGreaterThan(0);
      expect(BOARD_UI[b.name]?.usb.bootloader.length, b.name).toBeGreaterThan(0);
    }
  });
});

describe("policy", () => {
  it("hides rak3112 and boards whose chip has no driver", () => {
    const names = listedBoards(emBoards()).map((b) => b.name);
    expect(names).not.toContain("rak3112");
    expect(names).not.toContain("xiao-nrf54l15");
    expect(names).not.toContain("ablabs-xiao-nrf54l15-lr2021");
    expect(names.sort()).toEqual(
      ["heltec-t1", "lilygo-techo", "rak3401-1w", "xiao-esp32s3", "xiao-nrf52840"].sort(),
    );
    expect(HIDDEN_BOARDS).toEqual(["rak3112"]);
    expect(CHIPS_WITH_DRIVER).not.toContain("nRF54L15");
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
    expect(ui).toHaveLength(5);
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
