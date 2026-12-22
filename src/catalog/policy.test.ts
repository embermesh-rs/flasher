import { describe, expect, it } from "vitest";
import type { BoardInfo, BoardReleaseStatus, Chip } from "../wasm/types";
import { buildBoards, toUiBoard } from "./boards";
import { HIDDEN_BOARDS, WITHHELD_BOARDS, listedBoards } from "./policy";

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

describe("withheld boards", () => {
  it("names the ESP32-S3 boards the flasher cannot check yet", () => {
    expect(WITHHELD_BOARDS).toEqual(["heltec-v3", "heltec-v4", "heltec-v4r8", "lilygo-tbeam-1w"]);
  });
  it("is never listed, whatever status em-web gives", () => {
    for (const status of ["released", "untested", undefined] as const) {
      const all = WITHHELD_BOARDS.map((n) => info(n, "ESP32-S3", status));
      expect(listedBoards(all), String(status)).toEqual([]);
      expect(buildBoards(all)).toEqual([]);
    }
  });
});
