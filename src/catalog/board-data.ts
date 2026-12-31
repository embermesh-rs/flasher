// What em-web says about each board for the site to show and to connect it: names, USB ids, drive
// and button hints, notes (`BoardInfo.page`, embermesh em-web/src/board_page.rs). The one lookup
// behind boardUi, boardUsb, nrfBoardHints, otafixEnabled and sharedBootloaderWarning, so a new board
// needs no change here. `initEm()` fills it. Before that, and with an em-web without pages, every
// lookup answers "none" and those callers use their frozen fallback tables. An em-web with pages
// never gets a board from those tables: one it has no page for counts as malformed.
//
// The pages are checked here, at the wasm boundary. A malformed one hides its own board only.
// This module imports types only: everything else may import it without a cycle.
import type {
  BoardInfo,
  BoardPage,
  BoardPorts,
  BootInfo,
  BootloaderHints,
  Chip,
  UsbFilter,
} from "../wasm/types";

/** "none": em-web has no pages. "malformed": the board's page is missing or not as agreed. */
export type BoardData =
  | { kind: "none" }
  | { kind: "malformed"; why: string }
  | { kind: "page"; chip: Chip; page: BoardPage };

export type SharedWarning = (board: string, info: BootInfo) => string | null;

const NONE: BoardData = { kind: "none" };

let loaded: ReadonlyMap<string, BoardData> = new Map();
let shared: SharedWarning | null = null;

class Malformed extends Error {}

type Fields = Record<string, unknown>;

function fields(v: unknown, what: string): Fields {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new Malformed(`${what} is not an object`);
  }
  return Object.fromEntries(Object.entries(v));
}

function text(o: Fields, key: string): string {
  const v = o[key];
  if (typeof v !== "string") throw new Malformed(`${key} is not text`);
  return v;
}

function filled(o: Fields, key: string): string {
  const v = text(o, key);
  if (v.trim() === "") throw new Malformed(`${key} is empty`);
  return v;
}

function filledOrNull(o: Fields, key: string): string | null {
  return o[key] === null ? null : filled(o, key);
}

function isUsbNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xffff;
}

function filters(o: Fields, key: string): UsbFilter[] {
  const v = o[key];
  if (!Array.isArray(v)) throw new Malformed(`ports.${key} is not a list`);
  return v.map((x: unknown) => {
    const { vid, pid } = fields(x, `ports.${key}`);
    if (!isUsbNumber(vid) || !(pid === null || isUsbNumber(pid))) {
      throw new Malformed(`ports.${key} has a bad USB id`);
    }
    return { vid, pid };
  });
}

/** The ports, with every list the chip's driver cannot do without. */
function readPorts(v: unknown, chip: Chip): BoardPorts {
  const o = fields(v, "ports");
  const ports: BoardPorts = {
    app: filters(o, "app"),
    bootloader: filters(o, "bootloader"),
    serialOnly: filters(o, "serialOnly"),
    maint: filters(o, "maint"),
  };
  // An empty filter list would match every port. The nRF54L15 has a WebUSB probe instead.
  const needed =
    chip === "nRF52840"
      ? (["app", "bootloader", "maint"] as const)
      : chip === "ESP32-S3"
        ? (["app", "bootloader"] as const)
        : [];
  for (const k of needed) if (ports[k].length === 0) throw new Malformed(`ports.${k} is empty`);
  const among = (list: UsbFilter[], x: UsbFilter): boolean =>
    list.some((f) => f.vid === x.vid && f.pid === x.pid);
  if (!ports.serialOnly.every((x) => among(ports.bootloader, x))) {
    throw new Malformed("ports.serialOnly has an id that ports.bootloader does not");
  }
  if (needed.length > 0 && ports.bootloader.every((x) => among(ports.serialOnly, x))) {
    throw new Malformed("ports.bootloader has only serial-only ids");
  }
  return ports;
}

function readHints(v: unknown, chip: Chip): BootloaderHints | null {
  if (chip !== "nRF52840") {
    if (v !== null) throw new Malformed("hints are for the nRF52840 only");
    return null;
  }
  const o = fields(v, "hints");
  const hints: BootloaderHints = {
    reset: filledOrNull(o, "reset"),
    enter: filledOrNull(o, "enter"),
    restart: filledOrNull(o, "restart"),
    bleName: filledOrNull(o, "bleName"),
    drive: filledOrNull(o, "drive"),
    stockDrive: filledOrNull(o, "stockDrive"),
    unknownIdNote: filledOrNull(o, "unknownIdNote"),
  };
  // Without them the texts would send the person to a button the board does not have.
  if (hints.reset === null && (hints.enter === null || hints.restart === null)) {
    throw new Malformed("hints have no reset, and no enter and restart in its place");
  }
  return hints;
}

function readPage(v: unknown, chip: Chip): BoardPage {
  const o = fields(v, "page");
  const { otafixTested, screen } = o;
  if (typeof otafixTested !== "boolean") throw new Malformed("otafixTested is not a boolean");
  return {
    title: filled(o, "title"),
    maker: filled(o, "maker"),
    aliases: text(o, "aliases"),
    check: filledOrNull(o, "check"),
    antenna: filledOrNull(o, "antenna"),
    connect: filledOrNull(o, "connect"),
    downloadMode: filledOrNull(o, "downloadMode"),
    // Absent is not null: boards-ui has its own note for an em-web without the field.
    ...(screen === undefined ? {} : { screen: filledOrNull(o, "screen") }),
    ports: readPorts(o["ports"], chip),
    hints: readHints(o["hints"], chip),
    otafixTested,
    // Absent in an em-web from before GDFU: not tested.
    gdfuTested: o["gdfuTested"] === true,
  };
}

/**
 * The ESP32-S3 driver connects by `usbIds`, while the page's app ports say which ports are the
 * board's: the two must be the same ids, or the site would open a port the page does not name.
 */
function checkEspIds(app: readonly UsbFilter[], usbIds: BoardInfo["usbIds"] = []): void {
  const key = (x: { vid: number; pid: number | null }): string =>
    `${String(x.vid)}:${String(x.pid)}`;
  const page = new Set(app.map(key));
  const driver = new Set(usbIds.map(key));
  if (page.size !== driver.size || ![...driver].every((k) => page.has(k))) {
    throw new Malformed("ports.app and usbIds are not the same ids");
  }
}

function read(b: BoardInfo, hasPages: boolean): BoardData {
  const page: unknown = b.page;
  if (page === undefined) return hasPages ? { kind: "malformed", why: "no page" } : NONE;
  try {
    const checked = readPage(page, b.chip);
    if (b.chip === "ESP32-S3") checkEspIds(checked.ports.app, b.usbIds);
    return { kind: "page", chip: b.chip, page: checked };
  } catch (e) {
    if (e instanceof Malformed) return { kind: "malformed", why: e.message };
    throw e;
  }
}

/** em-web's `sharedBootloaderWarning`, its answer checked; null when `mod` does not export it. */
function readShared(mod: object): SharedWarning | null {
  const fn: unknown = Reflect.get(mod, "sharedBootloaderWarning");
  if (typeof fn !== "function") return null;
  return (board, info) => {
    const v: unknown = Reflect.apply(fn, mod, [board, info]);
    if (v === null || v === undefined) return null;
    if (typeof v === "string") return v;
    // Never taken for "nothing to check".
    throw new Error("sharedBootloaderWarning gave an answer this site does not know");
  };
}

/** Take the board data of an em-web: its `boards()` and its module (for the optional export). */
export function setBoardData(boards: readonly BoardInfo[], mod: object = {}): void {
  shared = readShared(mod);
  const hasPages = shared !== null || boards.some((b) => b.page !== undefined);
  loaded = new Map(boards.map((b) => [b.name, read(b, hasPages)]));
}

/** What em-web says about a board, by its name. */
export function boardData(name: string): BoardData {
  return loaded.get(name) ?? NONE;
}

export function emSharedWarning(): SharedWarning | null {
  return shared;
}
