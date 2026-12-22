import { describe, expect, it } from "vitest";
import type { BoardInfo, BoardReleaseStatus, Chip } from "../wasm/types";
import { searchBoards } from "../ui/search";
import { buildBoards, toUiBoard } from "./boards";
import { CHECKED, RAK3112, TDECK, V3, V4, asOldEm } from "../../test/esp-boards";
import { boardUi } from "./boards-ui";
import { HIDDEN_BOARDS, NEEDS_ESP_CHECKS, listedBoards, needsEspChecks } from "./policy";

function info(name: string, chip: Chip, status?: BoardReleaseStatus): BoardInfo {
  return {
    name,
    alias: name,
    chip,
    flashSize: 0x100000,
    app: { addr: 0x26000, len: 0x80000 },
    data: [{ addr: 0xf0000, len: 0x8000 }],
    ext: null,
    backupFiles: [{ name: "bond.bin", space: "flash", addr: 0xf0000, size: 0x8000 }],
    ...(status === undefined ? {} : { status }),
  };
}
const byList = (a: string, b: string): number =>
  CHECKED.findIndex((x) => x.name === a) - CHECKED.findIndex((x) => x.name === b);
const names = (xs: BoardInfo[]): string[] => xs.map((b) => b.name);

describe("listedBoards without status (an older em-web)", () => {
  it("keeps the HIDDEN_BOARDS behaviour exactly", () => {
    const all = [
      info("xiao-nrf52840", "nRF52840"),
      ...HIDDEN_BOARDS.map((n) => info(n, "nRF52840")),
      info("some-new-board", "nRF52840"),
    ];
    expect(names(listedBoards(all))).toEqual(["xiao-nrf52840", "some-new-board"]);
  });
  it("still drops a chip without a driver", () => {
    const odd = { ...info("x", "nRF52840"), chip: "RP2040" } as unknown as BoardInfo;
    expect(listedBoards([odd])).toEqual([]);
  });
});

describe("listedBoards with status", () => {
  it("lists released and untested boards, and hides every other status", () => {
    const all = [
      info("a", "nRF52840", "released"),
      info("b", "nRF52840", "untested"),
      info("c", "nRF52840", "unreleased"),
      info("d", "nRF52840", "bogus" as BoardReleaseStatus),
    ];
    expect(names(listedBoards(all))).toEqual(["a", "b"]);
  });
  it("does not consult HIDDEN_BOARDS: a hidden name listed by em-web is listed", () => {
    expect(names(listedBoards([info("rak4631", "nRF52840", "untested")]))).toEqual(["rak4631"]);
    expect(listedBoards([info("xiao-nrf52840", "nRF52840", "unreleased")])).toEqual([]);
  });
  it("still requires a driver for the chip", () => {
    const odd = { ...info("x", "nRF52840", "released"), chip: "RP2040" } as unknown as BoardInfo;
    expect(listedBoards([odd])).toEqual([]);
  });
});

describe("UI status", () => {
  it("maps an untested board to the untested status and the rest to ok", () => {
    expect(toUiBoard(info("rak4631", "nRF52840", "untested"))?.status).toBe("untested");
    expect(toUiBoard(info("rak4631", "nRF52840", "released"))?.status).toBe("ok");
    expect(toUiBoard(info("rak4631", "nRF52840"))?.status).toBe("ok");
  });
  it("builds the listed boards with their status", () => {
    const ui = buildBoards([
      info("heltec-t096", "nRF52840", "untested"),
      info("xiao-nrf52840", "nRF52840", "released"),
      info("rak3112", "ESP32-S3", "unreleased"),
    ]);
    expect(ui.map((b) => [b.id, b.status])).toEqual([
      ["heltec-t096", "untested"],
      ["xiao-nrf52840", "ok"],
    ]);
  });
});

describe("boards that need the ESP32-S3 checks", () => {
  it("are listed with the checks, each with its status, and never without", () => {
    expect(names(listedBoards(CHECKED, true))).toEqual([...NEEDS_ESP_CHECKS].sort(byList));
    for (const b of buildBoards(CHECKED, true)) {
      expect(b.status, b.id).toBe(b.id === "lilygo-tbeam-1w" ? "ok" : "untested");
    }
    expect(listedBoards(CHECKED, false)).toEqual([]);
    expect(listedBoards(CHECKED)).toEqual([]);
  });
  it("are known by name when em-web reports nothing about them", () => {
    for (const status of ["released", "untested", undefined] as const) {
      const all = NEEDS_ESP_CHECKS.map((n) => info(n, "ESP32-S3", status));
      expect(listedBoards(all), String(status)).toEqual([]);
      expect(buildBoards(all)).toEqual([]);
    }
  });
  it("are any ESP32-S3 board with a marker, a known PSRAM (0 too) or a UART bridge", () => {
    const b = info("some-new-board", "ESP32-S3", "untested");
    expect(needsEspChecks(b)).toBe(false);
    expect(needsEspChecks({ ...b, appMarker: null, embeddedPsram: null })).toBe(false);
    for (const more of [
      { appMarker: "embermesh-x-" },
      { embeddedPsram: 0 },
      { usb: "uart-bridge" },
    ] as const) {
      expect(listedBoards([{ ...b, ...more }]), JSON.stringify(more)).toEqual([]);
      expect(listedBoards([{ ...b, ...more }], true)).toHaveLength(1);
    }
    expect(needsEspChecks(info("heltec-t1", "nRF52840"))).toBe(false);
  });
  it("the boards offered before stay listed with an em-web without the new fields", () => {
    expect(names(listedBoards([asOldEm(TDECK), asOldEm(RAK3112)]))).toEqual([
      "lilygo-tdeck",
      "rak3112",
    ]);
  });
  it("carry their notes, search words and link", () => {
    const ui = buildBoards(CHECKED, true);
    const of = (n: string) => ui.find((b) => b.id === n);
    expect(of("heltec-v3")?.via).toContain("CP2102");
    expect(of("heltec-v3")?.slowLink).toBe(true);
    expect(of("heltec-v3")?.notes?.join(" ")).toMatch(/Supreme.*CP210x driver/s);
    expect(of("heltec-v4")?.notes?.join(" ")).toMatch(/V4-R8.*antenna/s);
    expect(of("station-g2")?.notes?.join(" ")).toContain("27 dBm");
    expect(of("lilygo-tbeam-supreme")?.notes?.join(" ")).toContain("LR1121");
    for (const n of [V3, V4]) expect(boardUi(n.name)?.antenna === undefined).toBe(n === V3);
    const find = (q: string) => searchBoards(ui, q).map((b) => b.id);
    expect(find("v4r8")).toEqual(["heltec-v4r8"]);
    expect(find("tbeam")).toEqual(["lilygo-tbeam-1w", "lilygo-tbeam-supreme"]);
    expect(find("g2")).toEqual(["station-g2"]);
    for (const b of ui) expect(b.notes?.join(" "), b.id).not.toContain("\u2014");
  });
});
