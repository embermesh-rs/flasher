// The ESP32-S3 boards that need em-web's board checks, for tests under either em-web version: the
// layouts the next em-web reports, their flash contents, and a stand-in for its three checks (the
// vendored one may not have them). test/ops/esp-board.test.ts compares the stand-in with em-web.
import { createHash } from "node:crypto";
import type {
  BoardInfo,
  BoardReleaseStatus,
  EspAppBoard,
  EspChecks,
  EspPsramCheck,
  TableKind,
} from "../src/wasm/types";
import { appImage } from "./ops/esp-image";
import { appDesc, tableEntry } from "./drivers/esp-fixtures";

const MB = 1 << 20;

function info(
  name: string,
  alias: string,
  flashSize: number,
  embeddedPsram: number | null,
  marked = true,
  bridge = false,
  status: BoardReleaseStatus = "untested",
): BoardInfo {
  const bonds = flashSize - 0x64000;
  const lfs = flashSize - 0x60000;
  return {
    name,
    alias,
    chip: "ESP32-S3",
    flashSize,
    app: { addr: 0, len: flashSize },
    data: [
      { addr: bonds, len: 0x4000 },
      { addr: lfs, len: 0x60000 },
    ],
    ext: null,
    backupFiles: [
      { name: "lfs.bin", space: "esp-flash", addr: lfs, size: 0x60000 },
      { name: "bond.bin", space: "esp-flash", addr: bonds, size: 0x4000 },
      { name: "full.bin", space: "esp-flash", addr: 0, size: flashSize },
    ],
    status,
    usb: bridge ? "uart-bridge" : "usb-serial-jtag",
    usbIds: [bridge ? { vid: 0x10c4, pid: 0xea60 } : { vid: 0x303a, pid: 0x1001 }],
    embeddedPsram,
    appMarker: marked ? `embermesh-${alias}-` : null,
  };
}

export const V3 = info("heltec-v3", "hv3", 8 * MB, 0, true, true);
export const SUPREME = info("lilygo-tbeam-supreme", "tbeams3", 8 * MB, 0);
export const V4 = info("heltec-v4", "hv4", 16 * MB, 2 * MB);
export const V4R8 = info("heltec-v4r8", "hv4r8", 16 * MB, 8 * MB);
export const TBEAM1W = info("lilygo-tbeam-1w", "tbeam1w", 16 * MB, 8 * MB, true, false, "released");
export const G2 = info("station-g2", "g2", 16 * MB, 8 * MB);
export const TDECK = info("lilygo-tdeck", "tdeck", 16 * MB, 8 * MB);
export const RAK3112 = info("rak3112", "rak3112", 16 * MB, null, false);
/** The six boards the site lists only with the checks. */
export const CHECKED = [V3, V4, V4R8, TBEAM1W, G2, SUPREME];
export const ESP_BOARDS = [...CHECKED, TDECK, RAK3112];

/** The board as an em-web without the checks reports it. */
export function asOldEm(b: BoardInfo): BoardInfo {
  const old = { ...b };
  delete old.usb;
  delete old.usbIds;
  delete old.embeddedPsram;
  delete old.appMarker;
  return old;
}

/** fw-esp/partitions: heltec_v3.csv (8 MB) and rak3112.csv (16 MB), with the MD5 row. */
export function tableFor(flashSize: number): Uint8Array {
  const half = flashSize / 2;
  const rows = [
    tableEntry(1, 2, 0x9000, 0x4000, "nvs"),
    tableEntry(1, 0, 0xd000, 0x2000, "otadata"),
    tableEntry(1, 1, 0xf000, 0x1000, "phy_init"),
    tableEntry(0, 0x10, 0x10000, half - 0x3a000, "ota_0"),
    tableEntry(0, 0x11, half - 0x20000, half - 0x44000, "ota_1"),
    tableEntry(1, 0x06, flashSize - 0x64000, 0x4000, "bonds"),
    tableEntry(1, 0x83, flashSize - 0x60000, 0x60000, "lfs"),
  ];
  const t = new Uint8Array(0x1000).fill(0xff);
  const md5 = createHash("md5");
  rows.forEach((r, i) => {
    t.set(r, i * 32);
    md5.update(r);
  });
  t.set([0xeb, 0xeb], rows.length * 32);
  t.set(md5.digest(), rows.length * 32 + 16);
  return t;
}

/** A valid app whose descriptor has this project name; null: an app without a marker. */
export function appFor(project: string | null, fill = 0x22): Uint8Array {
  const a = appImage(fill);
  const desc = appDesc("1.19.0.1", project ?? "fw-esp");
  // Keep the checksum right: it is the XOR of the segment's bytes, in the last byte.
  let x = a[a.length - 1] ?? 0;
  desc.forEach((v, i) => {
    x ^= (a[0x20 + i] ?? 0) ^ v;
  });
  a.set(desc, 0x20);
  a[a.length - 1] = x;
  return a;
}

export const projectOf = (b: BoardInfo): string => `embermesh-${b.alias}-companion`;

/** What a node of this flash size holds: the EmberMesh table and `app` in ota_0. */
export function nodeFlash(flashSize: number, app: Uint8Array | null): Uint8Array {
  const f = new Uint8Array(flashSize).fill(0xff);
  f.set(tableFor(flashSize), 0x8000);
  if (app !== null) f.set(app, 0x10000);
  return f;
}

export function standInTableKind(boards: readonly BoardInfo[]) {
  return (board: string, table: Uint8Array): TableKind => {
    const b = boards.find((x) => x.name === board);
    if (table.every((x) => x === 0xff)) return { kind: "blank" };
    if (b !== undefined && Buffer.from(tableFor(b.flashSize)).equals(table))
      return { kind: "ours" };
    return { kind: "foreign", why: "not this layout" };
  };
}

function appBoard(head: Uint8Array): EspAppBoard {
  if (
    head.length < 0x70 ||
    new DataView(head.buffer, head.byteOffset).getUint32(0x20, true) !== 0xabcd5432
  ) {
    return { kind: "none" };
  }
  const project = Buffer.from(head.subarray(0x50, 0x70)).toString("latin1").replace(/\0.*$/s, "");
  const b = ESP_BOARDS.find((x) => x.appMarker != null && project.startsWith(x.appMarker));
  return b === undefined ? { kind: "unmarked" } : { kind: "marked", alias: b.alias, board: b.name };
}

/** eFuse words 4 and 5 for an in-package PSRAM: none, 8 MB or 2 MB (em-flashrules' decoding). */
export const PSRAM_WORDS = {
  none: [0, 0],
  "8 MB": [1 << 3, 0],
  "2 MB": [2 << 3, 0],
} as const;

/** The checks, with the rules em-web documents. */
export const standInChecks: EspChecks = {
  espAppBoard: appBoard,
  espBoardGate(board, head) {
    const app = appBoard(head);
    if (app.kind === "marked") return app.board === board ? "pass" : "E_ESP_OTHER_BOARD";
    return ESP_BOARDS.find((b) => b.name === board)?.appMarker == null ? "pass" : "needs-backup";
  },
  espPsramCheck(board, word4, word5): EspPsramCheck {
    const b = ESP_BOARDS.find((x) => x.name === board);
    if (b?.embeddedPsram == null) return { kind: "notChecked" };
    const text = (n: number): string =>
      n === 0
        ? "no embedded PSRAM"
        : `${String(n / MB)} MB ${n === 2 * MB ? "quad" : "octal"} PSRAM`;
    const expected = text(b.embeddedPsram);
    if (word5 === undefined) return { kind: "unread", expected };
    const size = [0, 8 * MB, 2 * MB][(word4 >>> 3) & 3] ?? 0;
    if (size === b.embeddedPsram) return { kind: "match", found: text(size) };
    // em-web names the board by the PSRAM alone.
    const like = size === 0 ? [V3, SUPREME] : size === 2 * MB ? [V4] : [V4R8];
    return {
      kind: "contradiction",
      expected,
      found: text(size),
      looksLike: like[0]?.name ?? null,
      alsoLooksLike: like[1]?.name ?? null,
    };
  },
};
