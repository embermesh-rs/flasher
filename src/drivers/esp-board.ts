// Which board an ESP32-S3 node runs an image for: whose partition table it has and what the app the
// bootloader starts says about its board. The reads and rules of `cargo xtask` (xtask/src/backup/
// esp32s3/mod.rs: other_boards_of_table, active_app, node_app); em-web judges the bytes. Shared by
// the driver (reading the chip) and the operations (reading a full.bin).
import type { BoardInfo, EspAppBoard, EspBoardGate, EspChecks, TableKind } from "../wasm/types";
import type { Identity } from "./types";
import { boardLabel } from "./util";
import {
  APP_DESC_LEN,
  APP_DESC_OFFSET,
  OTADATA_ENTRY,
  bootPartition,
  otadataPartition,
  parsePartitions,
  type Partition,
} from "./esp-appdesc";

/** What espAppBoard needs of an app: through the descriptor's project name. */
export const APP_HEAD_LEN = 0x70;
/** What is read: through the whole descriptor, so the version comes from the same read. */
const APP_READ_LEN = APP_DESC_OFFSET + APP_DESC_LEN;
const OTADATA_SECTOR = 0x1000;

export interface BootedApp {
  /** The partition the bootloader starts; null when the table has none, or not the slot it picks. */
  part: Partition | null;
  /** The first bytes of the app; empty when there is none or it cannot be read. */
  head: Uint8Array;
  /** The table points outside the flash, so the app (or which one boots) is not known. */
  implausible: boolean;
}

/** The start of the app the bootloader boots. A read that fails throws. */
export async function bootedApp(
  table: Uint8Array,
  flashSize: number,
  read: (addr: number, len: number) => Promise<Uint8Array>,
): Promise<BootedApp> {
  const parts = parsePartitions(table);
  const inFlash = (addr: number, len: number): boolean => addr + len <= flashSize;
  const od = otadataPartition(parts);
  let implausible = false;
  let entries: Uint8Array[] | null = null;
  if (od !== null) {
    if (inFlash(od.offset, od.size)) {
      entries = [];
      for (const at of [0, OTADATA_SECTOR]) {
        if (at + OTADATA_ENTRY <= od.size) entries.push(await read(od.offset + at, OTADATA_ENTRY));
      }
    } else implausible = true;
  }
  const part = bootPartition(parts, entries);
  const none = new Uint8Array(0);
  if (part === null) return { part, head: none, implausible };
  if (!inFlash(part.offset, APP_HEAD_LEN)) return { part, head: none, implausible: true };
  const len = Math.min(APP_READ_LEN, flashSize - part.offset);
  return { part, head: await read(part.offset, len), implausible };
}

/** What a node of ours says about its board (Identity.espNode). */
export interface EspNode {
  /** Whose partition table: this board's, another ESP32-S3 board's, or not an EmberMesh one. */
  layout: "ours" | "other" | "none";
  /** `layout` "other": the boards that have this table. */
  layoutOf: string[];
  /** What the booted app's descriptor says; "none" where it was not read (`layout` "none"). */
  app: EspAppBoard;
  /** em-web's gate for installing on it an image for the chosen board. */
  gate: EspBoardGate;
  /** The table points outside the flash, so `app` is not known. */
  implausible: boolean;
}

/** Whether nothing on the node says that it is another board than the chosen one. */
export function isChosenBoard(n: EspNode | null): boolean {
  return n?.layout !== "other" && n?.gate !== "E_ESP_OTHER_BOARD";
}

/** A node on the chip's own USB that was left in its loader. */
export const NODE_WAITS =
  "Waiting, not running its firmware. Disconnect starts it again. If you close this page, press RST.";
/** The same, where Disconnect does not start it (isChosenBoard is false). */
export const NODE_WAITS_OTHER =
  "Waiting, not running its firmware, because that looks made for another board. Press RST to start it.";

/**
 * Why an install on this node needs a backup whatever else is chosen: nothing on it says it is
 * the chosen board. Null when that is not so.
 */
export function espBackupReason(id: Pick<Identity, "board" | "espNode">): string | null {
  const n = id.espNode;
  if (n?.gate !== "needs-backup") return null;
  const name = boardLabel(id.board);
  return n.app.kind === "none"
    ? `This node has EmberMesh's flash layout but no app in the slot it starts, so nothing on it says it is a ${name}.`
    : `The app on this node does not say it is for the ${name}, and an image for the wrong board can drive its pins wrongly.`;
}

/** The em-web functions these rules use. */
export interface EspBoardEm {
  boards(): BoardInfo[];
  espTableKind(board: string, table: Uint8Array): TableKind;
}

/**
 * Whose table it is: the board's own, or the other ESP32-S3 boards that have it. A node's can only
 * be a board's of its flash size; for a file (`anySize`) every board counts.
 */
export function tableOwners(
  board: BoardInfo,
  table: Uint8Array,
  em: EspBoardEm,
  anySize = false,
): Pick<EspNode, "layout" | "layoutOf"> {
  const has = (b: BoardInfo): boolean => em.espTableKind(b.name, table).kind === "ours";
  if (has(board)) return { layout: "ours", layoutOf: [] };
  const layoutOf = em
    .boards()
    .filter(
      (b) =>
        b.name !== board.name &&
        b.chip === "ESP32-S3" &&
        (anySize || b.flashSize === board.flashSize) &&
        has(b),
    )
    .map((b) => b.name);
  return { layout: layoutOf.length > 0 ? "other" : "none", layoutOf };
}

/** Read and judge the node for `board`. A failed read, or an em-web answer it cannot take, throws. */
export async function readEspNode(
  board: BoardInfo,
  table: Uint8Array,
  em: EspBoardEm,
  checks: EspChecks,
  read: (addr: number, len: number) => Promise<Uint8Array>,
): Promise<{ node: EspNode; head: Uint8Array | null }> {
  const owners = tableOwners(board, table, em);
  if (owners.layout === "none") {
    // Other firmware, or blank: nothing on it says which board it is.
    const node: EspNode = {
      ...owners,
      app: { kind: "none" },
      gate: "pass",
      implausible: false,
    };
    return { node, head: null };
  }
  const booted = await bootedApp(table, board.flashSize, read);
  const node: EspNode = {
    ...owners,
    app: checks.espAppBoard(booted.head),
    gate: checks.espBoardGate(board.name, booted.head),
    implausible: booted.implausible,
  };
  return { node, head: booted.head };
}
