import { beforeAll, describe, expect, it } from "vitest";
import { loadEm } from "../../test/load-em";
import { boards as emBoards, espChecks } from "../wasm/em";
import { buildBoards as build, internalRegions, toUiBoard, withRelease } from "./boards";
import { nrfBoardHints } from "../drivers/nrf52/hints";
import { boardData } from "./board-data";
import { BOARD_UI, boardUi } from "./boards-ui";
import {
  CHIPS_WITH_DRIVER,
  HIDDEN_BOARDS,
  listedBoards as listed,
  espUncheckable,
  rolesFor,
} from "./policy";
import { ROLE_NAMES, roleName } from "../ui/state";
import type { BoardInfo } from "../wasm/types";
import type { ManifestFile } from "./types";

beforeAll(loadEm);

const buildBoards = (all: readonly BoardInfo[]) => build(all, espChecks !== null);
/** One of em-web's boards as the page shows it, whatever its status. */
function shown(name: string) {
  const b = emBoards().find((x) => x.name === name);
  return b === undefined ? null : toUiBoard(b);
}
const names = (xs: readonly { name: string }[]): string[] => xs.map((b) => b.name);

// An em-web that knows more boards, or changed a board's status or texts, must pass unchanged. No
// em-web may drop these, though: they have been released for long.
const LONG_STANDING = ["heltec-t1", "lilygo-techo", "rak3401-1w", "xiao-esp32s3", "xiao-nrf52840"];

/** The rule: released or untested, a chip with a driver, and an ESP32-S3 that can be checked. */
function shouldList(b: BoardInfo): boolean {
  const released = b.status === "released" || b.status === "untested";
  return released && !espUncheckable(b, espChecks !== null) && CHIPS_WITH_DRIVER.includes(b.chip);
}
/** An em-web without pages knows boards the site has no data for: those stay out. */
const hasData = (b: BoardInfo): boolean => boardData(b.name).kind === "page" || b.name in BOARD_UI;
const expectedListed = (): string[] =>
  names(emBoards().filter((b) => shouldList(b) && hasData(b))).sort();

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

describe("em-web's boards", () => {
  it("each have a well-formed page, or none of them has one", () => {
    const kinds = new Set(emBoards().map((b) => boardData(b.name).kind));
    expect(kinds.size).toBe(1);
    expect(kinds).not.toContain("malformed");
  });
  it("are listed with a title, a maker, ports and hints", () => {
    for (const b of buildBoards(emBoards())) {
      const ui = boardUi(b.id);
      expect(b.name, b.id).not.toBe("");
      expect(b.maker, b.id).not.toBe("");
      expect(ui?.chip, b.id).toBe(b.chip);
      // nRF54L15 boards use WebUSB; their probe filter lives in the driver.
      if (b.chip !== "nRF54L15") {
        expect(ui?.usb.app.length, b.id).toBeGreaterThan(0);
        expect(ui?.usb.bootloader.length, b.id).toBeGreaterThan(0);
      }
      if (b.chip === "nRF52840") {
        expect(ui?.usb.maint.length, b.id).toBeGreaterThan(0);
        const h = nrfBoardHints(b.id);
        expect(h.reset ?? h.enter, b.id).toBeTruthy();
        expect(h.reset ?? h.restart, b.id).toBeTruthy();
      }
    }
  });
  it("that are a new ESP32-S3 are listed only with the checks and an app marker", () => {
    const before = ["xiao-esp32s3", "rak3112", "lilygo-tdeck"];
    const need = emBoards().filter((b) => b.chip === "ESP32-S3" && !before.includes(b.name));
    const without = names(listed(emBoards(), false));
    const ids = buildBoards(emBoards()).map((b) => b.id);
    for (const b of need) {
      expect(without).not.toContain(b.name);
      if (b.appMarker == null || espChecks === null) expect(ids).not.toContain(b.name);
    }
  });
});

describe("policy", () => {
  it("lists the released and untested boards, each once, with em-web's status", () => {
    const ui = buildBoards(emBoards());
    const ids = ui.map((b) => b.id);
    expect(ids.slice().sort()).toEqual(expectedListed());
    expect(new Set(ids).size).toBe(ids.length);
    for (const n of LONG_STANDING) expect(names(emBoards())).toContain(n);
    for (const b of emBoards()) {
      const status = ui.find((x) => x.id === b.name)?.status;
      if (b.status === "unreleased") expect(status, b.name).toBeUndefined();
      else if (status !== undefined) {
        expect(status, b.name).toBe(b.status === "untested" ? "untested" : "ok");
      }
    }
    expect(CHIPS_WITH_DRIVER).toContain("nRF54L15");
  });
  it("hides the ABLabs carrier while em-web calls it unreleased", () => {
    const b = emBoards().find((x) => x.name === "ablabs-xiao-nrf54l15-lr2021");
    if (b?.status !== "unreleased") return;
    expect(buildBoards(emBoards()).map((x) => x.id)).not.toContain(b.name);
  });
  it("keeps the fallback for an em-web without a status field", () => {
    expect(HIDDEN_BOARDS).toEqual([
      "rak3112",
      "rak4631",
      "lilygo-tdeck",
      "ablabs-xiao-nrf54l15-lr2021",
    ]);
  });
  it("offers the nRF54L15 the usual tabs plus Recover, and its flash map from em-web", () => {
    const ui = shown("xiao-nrf54l15");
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
  it("offers the room server of a real release, whose manifest spells the role room-server", () => {
    // Entries of the signed v1.19.0.1-rc.7 manifest.
    const files: ManifestFile[] = [
      {
        path: "xiao_nrf52840_room_server.uf2",
        size: 597504,
        sha256: "107a2bb9c9093bf3b7b5941d4f8515948571dc2aaebeee04988cd91f497f9b3b",
        kind: "nrf-uf2",
        board: "xiao-nrf52840",
        role: "room-server",
      },
      {
        path: "xiao_nrf52840_room_server-ota.zip",
        size: 299417,
        sha256: "ef460c8ae916ce4280cb7e77c35b01bacca67cae7f06d8c7f863f584fc351899",
        kind: "nrf-dfu",
        board: "xiao-nrf52840",
        role: "room-server",
        dfu: { sdReq: [291] },
      },
      {
        path: "xiao_esp32s3_room_server.ota",
        size: 865376,
        sha256: "2578bc58f0a724f523e34c9b1687517af768c8d45d74a05b5411613e2f3db308",
        kind: "esp-ota",
        board: "xiao-esp32s3",
        role: "room-server",
      },
    ];
    for (const [board, path] of [
      ["xiao-nrf52840", "xiao_nrf52840_room_server-ota.zip"],
      ["xiao-esp32s3", "xiao_esp32s3_room_server.ota"],
    ] as const) {
      const base = shown(board);
      if (!base) throw new Error("missing board");
      const b = withRelease(base, files);
      expect(b.roles, board).toEqual(["room-server"]);
      expect(b.images, board).toEqual({ "room-server": path });
      expect(b.roles.map((r) => ROLE_NAMES[r])).toEqual(["Room server"]);
    }
  });
  it("names the released roles it does not offer for the board, and only those", () => {
    // The XIAO ESP32-S3 of the signed v1.19.0.1-rc.7 manifest.
    const real = ["companion", "repeater", "room-server", "sensor", "kiss", "observer"];
    const uplink = ["repeater-uplink", "room-server-uplink"];
    const files = [
      ...[...real, ...uplink].map((r) => entry("xiao-esp32s3", "esp-merged", r)),
      ...["companion", "repeater", "room-server", "observer", ...uplink].map((r) =>
        entry("xiao-esp32s3", "esp-ota", r),
      ),
      entry("xiao-nrf52840", "nrf-uf2", "sensor"),
      entry("xiao-nrf52840", "nrf-dfu", "sensor"),
      entry("xiao-nrf52840", "maint-dfu", null),
      entry("xiao-nrf52840", "some-new-kind", "dev"),
    ];
    const at = (name: string) => {
      const base = shown(name);
      if (!base) throw new Error("missing board");
      return withRelease(base, files);
    };
    const esp = at("xiao-esp32s3");
    expect(esp.roles).toEqual(["companion", "repeater", "room-server", "observer"]);
    expect(esp.notOffered).toEqual(["sensor", "kiss", ...uplink]);
    expect(esp.notOffered?.map(roleName)).toEqual([
      "Sensor",
      "KISS modem",
      "Repeater with MQTT uplink",
      "Room server with MQTT uplink",
    ]);
    expect(at("xiao-nrf52840").notOffered).toEqual([]);
    // A role this site has no name for is shown as the manifest spells it.
    expect(roleName("toString")).toBe("toString");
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
    const ui = shown("xiao-nrf52840");
    const bonds = ui?.regions.find((r) => r.id === "bonds");
    expect(bonds?.start).toBe(info?.data[0]?.addr);
    expect(ui?.regions.find((r) => r.id === "boot")).toBeDefined();
    expect(ui?.ext).toHaveLength(1);
  });
  it("applies a release: roles, default role and image names from the manifest", () => {
    const base = shown("xiao-esp32s3");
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

  const downloads = (name: string, files: ManifestFile[]) => {
    const base = shown(name);
    if (!base) throw new Error("missing board");
    return withRelease(base, files).downloads?.map((r) => [r.role, r.files.map((f) => f.path)]);
  };

  it.each([
    [
      "xiao-esp32s3",
      [
        ["esp-merged", "c-merged.bin"],
        ["esp-ota", "c.ota"],
      ],
      ["c.ota", "c-merged.bin"],
    ],
    [
      "xiao-nrf52840",
      [
        ["nrf-dfu", "c-ota.zip"],
        ["nrf-uf2", "c.uf2"],
      ],
      ["c.uf2", "c-ota.zip"],
    ],
    ["xiao-nrf54l15", [["nrf54-hex", "c.hex"]], ["c.hex"]],
  ])("lists every firmware file of a role for %s", (board, files, want) => {
    const list = files.map(([kind = "", path = ""]) => entry(board, kind, "companion", path));
    expect(downloads(board, list)).toEqual([["companion", want]]);
  });

  it("lists roles in the site's order, merged-only and uplink ones too", () => {
    const esp = "xiao-esp32s3";
    expect(
      downloads(esp, [
        entry(esp, "esp-merged", "sensor", "s-merged.bin"),
        entry(esp, "esp-ota", "repeater-uplink", "u.ota"),
        entry(esp, "esp-ota", "repeater", "r.ota"),
      ]),
    ).toEqual([
      ["repeater", ["r.ota"]],
      ["repeater-uplink", ["u.ota"]],
      ["sensor", ["s-merged.bin"]],
    ]);
  });

  it("leaves out other boards and tools", () => {
    const nrf = "xiao-nrf52840";
    expect(
      downloads(nrf, [
        entry("heltec-t1", "nrf-uf2", "companion"),
        entry(nrf, "wipe-uf2", null),
        entry(nrf, "maint-dfu", null),
        entry(nrf, "wipe-dfu", "companion"),
        entry(nrf, "otafix-dfu", null),
      ]),
    ).toEqual([]);
  });

  it("lists roles the site does not know after the known ones, in the manifest's order", () => {
    const nrf = "xiao-nrf52840";
    expect(
      downloads(nrf, [
        entry(nrf, "nrf-uf2", "zz-new", "z.uf2"),
        entry(nrf, "nrf-uf2", "bridge-x", "b.uf2"),
        entry(nrf, "nrf-uf2", "kiss", "k.uf2"),
      ]),
    ).toEqual([
      ["kiss", ["k.uf2"]],
      ["zz-new", ["z.uf2"]],
      ["bridge-x", ["b.uf2"]],
    ]);
  });
});
