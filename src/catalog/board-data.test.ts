import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { ESP_BOARD, ESP_PAGE, NO_RESET_HINTS, NRF_BOARD, NRF_PAGE } from "../../test/board-pages";
import { standInChecks, standInTableKind } from "../../test/esp-boards";
import { loadEm } from "../../test/load-em";
import { Esp32s3 } from "../drivers/esp32s3";
import { Nrf52 } from "../drivers/nrf52/driver";
import {
  HINTS,
  bluetoothDfuText,
  doublePressText,
  drivePromptText,
  driveText,
  leaveBootloaderText,
  nrfBoardHints,
  restartText,
  waitingInBootloaderText,
} from "../drivers/nrf52/hints";
import { writeDisabledText } from "../drivers/nrf52/maint";
import {
  portedSharedWarning,
  sharedBootloaderWarning,
  unknownBootloaderText,
} from "../drivers/nrf52/shared-bootloader";
import { boardLabel } from "../drivers/util";
import { BOARD_USB, boardUsb } from "../transport/usb-ids";
import { journalNotice } from "../ui/errors";
import { searchBoards } from "../ui/search";
import * as em from "../wasm/em";
import type { BoardInfo, BootInfo } from "../wasm/types";
import { boardData, setBoardData } from "./board-data";
import { buildBoards } from "./boards";
import { BOARD_UI, boardUi } from "./boards-ui";
import { otafixEnabled, otafixFor } from "./policy";

beforeAll(loadEm);

const ZED = NRF_BOARD.name;
const ESP = ESP_BOARD.name;
const INFO: BootInfo = { version: "1", model: "M", boardId: "B", softdevice: null };

let warn: MockInstance<typeof console.warn>;
beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  em.loadBoardData();
});

/** What the site lists of these boards, with em-web saying this of them. */
function listed(boards: readonly BoardInfo[]): string[] {
  setBoardData(boards);
  return buildBoards(boards, true).map((b) => b.id);
}

/** A board whose page is not what the types say. */
function withPage(page: unknown, b: BoardInfo = NRF_BOARD): BoardInfo {
  return Object.assign({ ...b }, { page });
}

describe("a board only em-web knows", () => {
  it("is listed with its name, maker, status, notes and search words", () => {
    setBoardData([NRF_BOARD, ESP_BOARD]);
    const ui = buildBoards([NRF_BOARD, ESP_BOARD], true);
    expect(ui.map((b) => [b.id, b.name, b.maker, b.status])).toEqual([
      [ZED, "Invented Zed Node", "Invented", "untested"],
      [ESP, "Invented Esp Node", "Invented", "untested"],
    ]);
    expect(ui[0]?.notes).toEqual([]);
    expect(ui[1]?.notes).toEqual([ESP_PAGE.check, ESP_PAGE.antenna, ESP_PAGE.connect]);
    expect(ui[1]?.screen).toBe(ESP_PAGE.screen);
    expect(searchBoards(ui, "zn1").map((b) => b.id)).toEqual([ZED]);
    expect(boardLabel(ZED)).toBe("Invented Zed Node");
    expect(boardUi(ESP)?.downloadMode).toBe("hold the invented button");
    expect(warn).not.toHaveBeenCalled();
  });

  it("needs the ESP32-S3 checks like any other board", () => {
    setBoardData([ESP_BOARD]);
    expect(buildBoards([ESP_BOARD], false)).toEqual([]);
  });

  it("gets its USB ids, a null product id as a vendor-only filter", () => {
    setBoardData([NRF_BOARD]);
    expect(boardUsb(ZED)).toEqual({
      app: [
        { usbVendorId: 0x2fe3, usbProductId: 0x0004 },
        { usbVendorId: 0x2fe3, usbProductId: 0x0006 },
      ],
      bootloader: [
        { usbVendorId: 0x1234, usbProductId: 0x0001 },
        { usbVendorId: 0x1234, usbProductId: 0x0002 },
        { usbVendorId: 0x239a },
      ],
      serialOnly: [{ usbVendorId: 0x1234, usbProductId: 0x0002 }],
      maint: [{ usbVendorId: 0x2fe3, usbProductId: 0x0008 }],
    });
  });

  it("has a driver that takes it", () => {
    setBoardData([NRF_BOARD, ESP_BOARD]);
    const none = () => Promise.reject(new Error("no tool"));
    expect(new Nrf52(NRF_BOARD, em, { maint: none }).board.name).toBe(ZED);
    const esp = { boards: () => [ESP_BOARD], espTableKind: standInTableKind([ESP_BOARD]) };
    expect(new Esp32s3(ESP_BOARD, { ...esp, espChecks: standInChecks }).board.name).toBe(ESP);
  });

  it("is spoken of in its own words, with no reset button to press", () => {
    setBoardData([NRF_BOARD]);
    expect(doublePressText(ZED)).toBe(NO_RESET_HINTS.enter);
    expect(restartText(ZED)).toBe(NO_RESET_HINTS.restart);
    expect(driveText(ZED)).toBe("a drive named ZEDBOOT or ZEDSTOCK");
    expect(bluetoothDfuText(ZED)).toContain("(it advertises as ZED_DFU)");
    expect(drivePromptText(ZED).body).toContain("7 seconds (this is a guess); a drive named");
    expect(leaveBootloaderText(ZED)).toContain("force a restart: hold the Zed's button for 3");
    // maint.ts puts the restart phrase inside parentheses.
    expect(writeDisabledText(100, restartText(ZED))).toContain(
      "Power-cycle the board (hold the Zed's button for 3 seconds) so it starts",
    );
    const notice = journalNotice({ op: "flash", board: ZED, step: "install" }).body;
    expect(notice).toContain(
      "put it in its bootloader: hold the Zed's button for 7 seconds (this is a guess). Then use Restore",
    );
    const unknown = unknownBootloaderText(ZED, "Odd-Id");
    expect(unknown).toContain("a board of this model: Invented Zed Node.");
    expect(unknown).toContain("no reset button: hold the Zed's button for 3 seconds.");
    expect(unknown.endsWith(`\n\n${NO_RESET_HINTS.unknownIdNote ?? ""}`)).toBe(true);
    const texts = [drivePromptText(ZED), leaveBootloaderText(ZED), waitingInBootloaderText(ZED)];
    for (const t of [...texts, notice, unknown]) {
      expect(JSON.stringify(t)).not.toMatch(/double-press|press (the )?reset/i);
    }
  });

  it("drops enter and restart for a board that has a reset button", () => {
    const hints = { ...NO_RESET_HINTS, reset: "the Zed's reset button" };
    setBoardData([withPage({ ...NRF_PAGE, hints })]);
    expect(restartText(ZED)).toBeNull();
    expect(doublePressText(ZED)).toContain("Double-press the Zed's reset button");
  });

  it("is offered the OTAFIX update only when em-web says it passed the bench", () => {
    const f = { path: "u.zip", size: 1, sha256: "", kind: "otafix-dfu", board: ZED, role: null };
    setBoardData([NRF_BOARD]);
    expect(otafixFor([f], ZED)).toBe(f);
    // em-web's word also counts against the fallback list.
    setBoardData([
      withPage({ ...NRF_PAGE, otafixTested: false }),
      withPage({ ...NRF_PAGE, otafixTested: false }, { ...NRF_BOARD, name: "heltec-t1" }),
    ]);
    expect(otafixFor([f], ZED)).toBeNull();
    expect(otafixEnabled("heltec-t1")).toBe(false);
  });
});

describe("the note about a screen that is not supported", () => {
  const DARK =
    "EmberMesh does not support this board's screen yet, so it stays dark. That is not a fault.";
  const STALE =
    "EmberMesh does not support this board's screen yet. It stays dark, or keeps an old picture until the board is fully powered off. That is not a fault.";
  const FALLBACK: [string, string][] = [
    ["heltec-v3", DARK],
    ["heltec-v4", DARK],
    ["heltec-v4r8", DARK],
    ["heltec-t114", DARK],
    ["lilygo-tbeam-1w", STALE],
    ["lilygo-tbeam-supreme", STALE],
    ["station-g2", STALE],
    ["seeed-wio-tracker-l1", STALE],
  ];
  const named = (name: string, page: unknown = NRF_PAGE): BoardInfo =>
    withPage(page, { ...NRF_BOARD, name });

  it.each(FALLBACK)("(%s) is the site's own with a page that has no field", (name, note) => {
    setBoardData([named(name)]);
    const [board] = buildBoards([named(name)], true);
    expect(board?.screen).toBe(note);
    expect(board?.notes).toEqual([]);
  });

  it.each(FALLBACK)("(%s) is the site's own with an em-web without pages", (name, note) => {
    const old = { ...NRF_BOARD, name };
    delete old.page;
    setBoardData([old]);
    expect(boardUi(name)?.screen).toBe(note);
  });

  it("is em-web's when the page has one", () => {
    setBoardData([named("heltec-v3", { ...NRF_PAGE, screen: "Other words." })]);
    expect(boardUi("heltec-v3")?.screen).toBe("Other words.");
  });

  it("is gone when em-web says null", () => {
    const b = named("heltec-v3", { ...NRF_PAGE, screen: null });
    setBoardData([b]);
    expect(buildBoards([b], true)[0]).not.toHaveProperty("screen");
  });

  it("is not there for a supported screen, or none", () => {
    for (const name of ["heltec-t1", ZED]) {
      setBoardData([named(name)]);
      expect(boardUi(name), name).not.toHaveProperty("screen");
    }
    const old = { ...NRF_BOARD, name: "heltec-t1" };
    delete old.page;
    setBoardData([old]);
    expect(boardUi("heltec-t1")).not.toHaveProperty("screen");
  });
});

describe("a malformed page", () => {
  const ports = NRF_PAGE.ports;
  const { app } = ports;
  const hints = NO_RESET_HINTS;
  const BAD: [string, unknown][] = [
    ["null", null],
    ["a list", []],
    ["no title", { ...NRF_PAGE, title: undefined }],
    ["an empty title", { ...NRF_PAGE, title: " " }],
    ["a note that is a number", { ...NRF_PAGE, check: 3 }],
    ["a missing note", { ...NRF_PAGE, antenna: undefined }],
    ["a screen note that is a number", { ...NRF_PAGE, screen: 3 }],
    ["a screen note that is false", { ...NRF_PAGE, screen: false }],
    ["an empty screen note", { ...NRF_PAGE, screen: "" }],
    ["otafixTested as text", { ...NRF_PAGE, otafixTested: "yes" }],
    ["no ports", { ...NRF_PAGE, ports: undefined }],
    ["no app port", { ...NRF_PAGE, ports: { ...ports, app: [] } }],
    ["no maint port", { ...NRF_PAGE, ports: { ...ports, maint: [] } }],
    ["a serial-only id not in bootloader", { ...NRF_PAGE, ports: { ...ports, serialOnly: app } }],
    [
      "only serial-only ids in bootloader",
      { ...NRF_PAGE, ports: { ...ports, serialOnly: ports.bootloader } },
    ],
    ["a USB id out of range", { ...NRF_PAGE, ports: { ...ports, app: [{ vid: 70000, pid: 1 }] } }],
    ["a USB id without a pid", { ...NRF_PAGE, ports: { ...ports, app: [{ vid: 1 }] } }],
    ["no hints", { ...NRF_PAGE, hints: null }],
    ["no reset and no way in", { ...NRF_PAGE, hints: { ...hints, enter: null } }],
    ["no reset and no restart", { ...NRF_PAGE, hints: { ...hints, restart: null } }],
  ];
  it.each(BAD)("(%s) hides that board only", (_what, page) => {
    expect(listed([withPage(page), ESP_BOARD])).toEqual([ESP]);
    expect(boardData(ZED).kind).toBe("malformed");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(`${ZED} is not listed`);
    // Nothing of it is used, and nothing throws.
    expect(boardUsb(ZED)).toBeNull();
    expect(boardLabel(ZED)).toBe(ZED);
    expect(otafixEnabled(ZED)).toBe(false);
    expect(nrfBoardHints(ZED)).toEqual(nrfBoardHints("no-such-board"));
  });

  it("does not fall back to the frozen tables", () => {
    expect(listed([withPage({}, { ...NRF_BOARD, name: "heltec-t1" })])).toEqual([]);
    expect(boardUsb("heltec-t1")).toBeNull();
  });

  it("is also a missing one, once em-web has pages", () => {
    const old: BoardInfo = { ...NRF_BOARD, name: "heltec-t1" };
    delete old.page;
    expect(listed([old, ESP_BOARD])).toEqual([ESP]);
    expect(boardData("heltec-t1")).toEqual({ kind: "malformed", why: "no page" });
    expect(boardUsb("heltec-t1")).toBeNull();
    expect(otafixEnabled("heltec-t1")).toBe(false);
    // The export alone says that this em-web has pages.
    setBoardData([old], { sharedBootloaderWarning: () => null });
    expect(boardData("heltec-t1").kind).toBe("malformed");
  });

  it("on an ESP32-S3: hints, or no port", () => {
    const { ports: p } = ESP_PAGE;
    expect(listed([withPage({ ...ESP_PAGE, hints }, ESP_BOARD), NRF_BOARD])).toEqual([ZED]);
    const noPort = { ...ESP_PAGE, ports: { ...p, bootloader: [] } };
    expect(listed([withPage(noPort, ESP_BOARD), NRF_BOARD])).toEqual([ZED]);
  });
});

describe("an ESP32-S3 whose app ports are not its usbIds", () => {
  const jtag = { vid: 0x303a, pid: 0x1001 };
  const other = { vid: 0x10c4, pid: 0xea60 };
  const app = (ids: unknown): unknown => ({ ...ESP_PAGE, ports: { ...ESP_PAGE.ports, app: ids } });
  const without: BoardInfo = { ...ESP_BOARD };
  delete without.usbIds;
  const BAD: [string, BoardInfo][] = [
    ["another id", withPage(app([other]), ESP_BOARD)],
    ["one id more", withPage(app([jtag, other]), ESP_BOARD)],
    ["one id less", { ...ESP_BOARD, usbIds: [jtag, other] }],
    ["any product of the vendor", withPage(app([{ vid: jtag.vid, pid: null }]), ESP_BOARD)],
    ["no usbIds", without],
    ["empty usbIds", { ...ESP_BOARD, usbIds: [] }],
  ];
  it.each(BAD)("(%s) is hidden, and only it", (_what, board) => {
    expect(listed([board, NRF_BOARD])).toEqual([ZED]);
    expect(boardData(ESP)).toEqual({
      kind: "malformed",
      why: "ports.app and usbIds are not the same ids",
    });
  });

  it("is not one with the same ids in another order", () => {
    const board = { ...withPage(app([other, jtag, other]), ESP_BOARD), usbIds: [jtag, other] };
    expect(listed([board])).toEqual([ESP]);
  });

  it("is none of the ESP32-S3 boards em-web has", () => {
    em.loadBoardData();
    const esp = em.boards().filter((b) => b.chip === "ESP32-S3");
    expect(esp.length).toBeGreaterThan(0);
    for (const b of esp) expect(boardData(b.name).kind, b.name).not.toBe("malformed");
  });
});

describe("finishing a stopped OTAFIX update", () => {
  const entry = {
    path: "u.zip",
    size: 1,
    sha256: "",
    kind: "otafix-dfu",
    board: ZED,
    role: null,
    bootloader: {
      name: "OTAFIX",
      version: "1",
      boardId: "Zed",
      softdevice: "S140",
      upstreamUrl: "https://example.invalid/u.uf2",
      upstreamSha256: "",
    },
  };

  it("finds the updater of a board that is offered no new update", () => {
    setBoardData([withPage({ ...NRF_PAGE, otafixTested: false })]);
    expect(otafixFor([entry], ZED, "Zed")).toBeNull();
    expect(otafixFor([entry], ZED, "Zed", true)).toBe(entry);
    expect(otafixFor([entry], ZED, undefined, true)).toBe(entry);
    // The Board-ID and the board still have to match.
    expect(otafixFor([entry], ZED, "Other", true)).toBeNull();
    expect(otafixFor([entry], "heltec-t1", "Zed", true)).toBeNull();
  });

  it("is the same with the fallback list", () => {
    const old = { ...NRF_BOARD, name: "heltec-t114" };
    delete old.page;
    setBoardData([old]);
    const f = { ...entry, board: old.name };
    expect(otafixFor([f], old.name)).toBeNull();
    expect(otafixFor([f], old.name, "Zed", true)).toBe(f);
  });
});

describe("an em-web without pages", () => {
  const old = (name: string): BoardInfo => {
    const b = { ...NRF_BOARD, name };
    delete b.page;
    return b;
  };
  it("lists the boards of the fallback, and leaves out one it does not have", () => {
    expect(listed([old("heltec-t1"), old("elecrow-thinknode-m3")])).toEqual(["heltec-t1"]);
    expect(String(warn.mock.calls[0]?.[0])).toContain("elecrow-thinknode-m3 is not listed");
    expect(boardUi("heltec-t1")).toBe(BOARD_UI["heltec-t1"]);
    expect(boardUsb("heltec-t1")).toBe(BOARD_USB["heltec-t1"]);
    expect(otafixEnabled("heltec-t1")).toBe(true);
  });

  it("the fallback tables are frozen: a new board comes from em-web", () => {
    const nrf = [
      "heltec-t096",
      "heltec-t1",
      "heltec-t114",
      "lilygo-techo",
      "rak-wismesh-tag",
      "rak3401-1w",
      "rak4631",
      "seeed-sensecap-solar",
      "seeed-t1000e",
      "seeed-wio-tracker-l1",
      "xiao-nrf52840",
    ];
    const esp = [
      "heltec-v3",
      "heltec-v4",
      "heltec-v4r8",
      "lilygo-tbeam-1w",
      "lilygo-tbeam-supreme",
      "lilygo-tdeck",
      "rak3112",
      "station-g2",
      "xiao-esp32s3",
    ];
    const swd = ["ablabs-xiao-nrf54l15-lr2021", "xiao-nrf54l15"];
    expect(Object.keys(HINTS).sort()).toEqual(nrf);
    expect(Object.keys(BOARD_USB).sort()).toEqual([...nrf, ...esp].sort());
    expect(Object.keys(BOARD_UI).sort()).toEqual([...nrf, ...esp, ...swd].sort());
  });
});

describe("em-web's sharedBootloaderWarning", () => {
  it("is used when it is there, for any board", () => {
    const fn = vi.fn((board: string) => (board === ZED ? "Look twice." : undefined));
    setBoardData([NRF_BOARD], { sharedBootloaderWarning: fn });
    expect(sharedBootloaderWarning(ZED, INFO)).toBe("Look twice.");
    expect(fn).toHaveBeenCalledWith(ZED, INFO);
    // Its "nothing to check" stands, also where the port would warn.
    expect(portedSharedWarning("seeed-wio-tracker-l1", INFO)).not.toBeNull();
    expect(sharedBootloaderWarning("seeed-wio-tracker-l1", INFO)).toBeNull();
  });
  it("gives the ported warnings when it is not", () => {
    setBoardData([NRF_BOARD], {});
    expect(sharedBootloaderWarning("seeed-wio-tracker-l1", INFO)).toContain("1W");
    expect(sharedBootloaderWarning(ZED, INFO)).toBeNull();
  });
  it("is never taken for a pass when its answer is not text", () => {
    setBoardData([NRF_BOARD], { sharedBootloaderWarning: () => 1 });
    expect(() => sharedBootloaderWarning(ZED, INFO)).toThrow("does not know");
  });
});
