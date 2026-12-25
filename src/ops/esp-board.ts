// The ESP32-S3 board gate of the operations: a node (or an image) that belongs to another board is
// refused before anything is written, with the rules of `cargo xtask` (flash_with, board_gate and
// check_label in xtask/src/backup/esp32s3/mod.rs). The driver's identify reads what the node says;
// with an em-web that lacks the checks (espChecks null) there is nothing to judge, and policy.ts
// does not list the boards that need them.
import {
  APP_HEAD_LEN,
  bootedApp,
  espBackupReason,
  tableOwners,
  type EspNode,
} from "../drivers/esp-board";
import { APP_DESC_OFFSET, parseAppDesc, parsePartitions } from "../drivers/esp-appdesc";
import type { DeviceDriver, Identity, RunCtx } from "../drivers/types";
import { boardLabel } from "../drivers/util";
import type { BackupFileName, EspAppBoard } from "../wasm/types";
import { OpError, bytesEqual, isEsp, tableOf, type Ask } from "./common";
import { opsDeps } from "./deps";
import type { SessionBackup } from "./types";

const TABLE_ADDR = 0x8000;
const TABLE_LEN = 0x1000;
const SECTOR = 0x1000;

function names(boards: readonly string[]): string {
  return boards.map(boardLabel).join(" or ");
}

/** What identify read, or null when em-web has no checks. Missing though it has them: refused. */
function nodeOf(d: DeviceDriver, id: Identity): EspNode | null {
  if (!isEsp(d) || opsDeps().em.espChecks === null) return null;
  if (id.espNode == null) {
    throw new OpError(
      "E_ESP_UNCHECKED",
      "The node was not checked against the board you chose, so nothing was done. Reload the page and try again.",
    );
  }
  return id.espNode;
}

/** The part of a driver that judging a file needs: no node is read for it. */
type OfBoard = Pick<DeviceDriver, "board">;

function refuseMarked(
  d: OfBoard,
  app: EspAppBoard,
  what: string,
  next: (made: string) => string,
): void {
  if (app.kind !== "marked" || app.board === d.board.name) return;
  const made = boardLabel(app.board);
  throw new OpError(
    "E_ESP_OTHER_BOARD",
    `${what} made for the ${made}, not the ${boardLabel(d.board.name)}. ${next(made)}`,
  );
}

/** What is judged, for the wording: the node itself, or a backup file to write whole. */
type Subject = "node" | "backup";

/** The refusals for what a node runs that hold for every operation on it but Recover. */
function refuseOtherBoard(
  d: DeviceDriver,
  app: EspAppBoard,
  layoutOf: readonly string[],
  of: Subject = "node",
): void {
  if (of === "node") {
    refuseMarked(
      d,
      app,
      "This node runs an EmberMesh image",
      (made) =>
        `Nothing was changed. Choose the ${made} instead. If this is not one and the wrong image was put on it, use Recover with this node's own backup.`,
    );
  } else {
    refuseMarked(d, app, "The firmware in this backup is", () => "Nothing was changed.");
  }
  if (layoutOf.length === 0 || app.kind === "marked") return;
  const name = boardLabel(d.board.name);
  throw new OpError(
    "E_ESP_OTHER_TABLE",
    of === "node"
      ? `This node has the EmberMesh flash layout of the ${names(layoutOf)}, not of the ${name}: it runs an image for another board. Nothing was changed. Choose the board you really have.`
      : `This backup has the EmberMesh flash layout of the ${names(layoutOf)}, not of the ${name}. Nothing was changed. ${RECOVER_WAY}`,
  );
}

const RECOVER_WAY = "If it is this node's own backup and the last way back, use Recover.";

/**
 * The gate for an install. Returns whether the node needs a session backup whatever the image, the
 * data choice and "This is a new node" say: its image does not show that it is this board.
 */
export function espFlashGate(d: DeviceDriver, id: Identity): boolean {
  const n = nodeOf(d, id);
  if (n === null || n.layout === "none") return false;
  if (n.implausible) {
    throw new OpError(
      "E_ESP_TABLE",
      "The node's partition table points outside its flash, so the page cannot read which board its firmware is for. Nothing was changed. Use Recover with this node's own backup.",
    );
  }
  refuseOtherBoard(d, n.app, n.layoutOf);
  if (n.gate === "E_ESP_OTHER_BOARD") {
    throw new OpError(
      "E_ESP_OTHER_BOARD",
      `This node runs an image for another board, not the ${boardLabel(d.board.name)}. Nothing was changed. Choose the board you really have.`,
    );
  }
  return n.gate === "needs-backup";
}

/** `espFlashGate` asked for a backup: it must be there (requireCurrentEspBackup judges it). */
export function requireEspBackup(id: Identity, b: SessionBackup | null): void {
  if (b !== null) return;
  throw new OpError(
    "E_NO_BACKUP",
    `${espBackupReason(id) ?? ""} Back up this device first, even if it is new. If Back up refuses it, its message says what to do.`.trim(),
  );
}

/**
 * Whether the backup still has all that is in a data window: every 4 KiB sector on the node is the
 * backup's, or erased (nothing there to lose, as a stopped "Start fresh" leaves it).
 */
function savedOrErased(have: Uint8Array, saved: Uint8Array): boolean {
  if (have.length !== saved.length) return false;
  for (let at = 0; at < have.length; at += SECTOR) {
    const now = have.subarray(at, at + SECTOR);
    if (!bytesEqual(now, saved.subarray(at, at + SECTOR)) && !now.every((x) => x === 0xff)) {
      return false;
    }
  }
  return true;
}

/**
 * The session backup an install relies on must hold what is on the node now, as `cargo xtask`
 * demands (check_current in xtask/src/backup/esp32s3/mod.rs): the same partition table and, with
 * `data`, the bond store and /lfs (savedOrErased). A node that ran since the backup may have
 * written its data.
 *
 * An install of ours that stopped is not such a change, so it can be run again with the same
 * backup: this board's own table is taken in place of the backup's when the data passes, unless
 * `strictTable` (the node does not say which board it is).
 */
export async function requireCurrentEspBackup(
  d: DeviceDriver,
  id: Identity,
  b: SessionBackup,
  data: boolean,
  strictTable: boolean,
  ctx: RunCtx,
): Promise<void> {
  const old = (what: string): OpError =>
    new OpError(
      "E_NO_BACKUP",
      `The backup in this tab is older than what is on the node: ${what}. Nothing was changed. Back up this device again, then install right after.`,
    );
  const now = id.espTable;
  const then = tableOf(b);
  const sameTable = now !== undefined && then !== undefined && bytesEqual(now, then);
  // "embermesh": the node's table is this board's own.
  if (!sameTable && (strictTable || then === undefined || id.firmware !== "embermesh")) {
    throw old("its partition table is another one now");
  }
  if (!data && sameTable) return;
  const names: BackupFileName[] = ["bond.bin", "lfs.bin"];
  const got = await d.read(names, ctx);
  try {
    for (const name of names) {
      const have = got.get(name);
      const saved = b.files.get(name);
      if (have === undefined || saved === undefined || !savedOrErased(have, saved)) {
        throw old(
          `its ${name === "bond.bin" ? "Bluetooth pairings" : "stored data"} changed since. That is normal when the node ran in between (it starts again when you disconnect it), because it saves data while it runs`,
        );
      }
    }
  } finally {
    for (const f of got.values()) f.fill(0);
  }
  // The reads are over: what comes next waits for the user.
  ctx.endStep?.();
}

function unmarkedError(d: DeviceDriver, of: Subject = "node"): OpError {
  const name = boardLabel(d.board.name);
  return new OpError(
    "E_ESP_UNMARKED",
    of === "node"
      ? `The app on this node does not say it is for the ${name}, as EmberMesh's images for that board do. Nothing was changed. If this really is a ${name}, an install or restore that was interrupted can leave it like this: use Recover with this node's own backup, the only way in from this page. If it is another board, choose the one you have. Do not choose a board you do not have to get past this: its firmware can drive the pins wrongly.`
      : `The EmberMesh firmware in this backup does not say it is for the ${name}, so it may be another board's. Nothing was changed. You can restore its data only. ${RECOVER_WAY}`,
  );
}

/** Every T-Deck image holds this, also those from before the board marker; a RAK3112's does not. */
const TDECK_NAME = new TextEncoder().encode("LilyGo T-Deck");

function holds(b: Uint8Array, want: Uint8Array): boolean {
  const first = want[0];
  if (first === undefined) return true;
  for (let at = b.indexOf(first); at !== -1; at = b.indexOf(first, at + 1)) {
    if (want.every((x, i) => b[at + i] === x)) return true;
  }
  return false;
}

/** A T-Deck app from before the marker, told by the board's name in it. */
function namedTdeck(d: OfBoard, app: Uint8Array): boolean {
  return d.board.name === "lilygo-tdeck" && holds(app, TDECK_NAME);
}

/**
 * Backup, erase and restore: a node that runs another board's image is not read, erased or
 * restored as this one. Judged at identify, before anything is asked; `checkEspLabel` judges the
 * bytes read. An unmarked T-Deck can only be told by the whole app, so it is left to that.
 */
export function requireEspBoard(d: DeviceDriver, id: Identity): void {
  const n = nodeOf(d, id);
  if (n === null || n.layout === "none") return;
  refuseOtherBoard(d, n.app, n.layoutOf);
  if (n.app.kind === "unmarked" && d.board.appMarker != null && d.board.name !== "lilygo-tdeck") {
    throw unmarkedError(d);
  }
}

async function appOf(full: Uint8Array): ReturnType<typeof bootedApp> {
  return bootedApp(full.subarray(TABLE_ADDR, TABLE_ADDR + TABLE_LEN), full.length, (addr, len) =>
    Promise.resolve(full.subarray(addr, addr + len)),
  );
}

/** xtask's check_label: the whole flash as read for a backup, or as a backup holds it. */
export async function checkEspLabel(
  d: DeviceDriver,
  full: Uint8Array | undefined,
  of: Subject = "node",
): Promise<void> {
  const em = opsDeps().em;
  if (!isEsp(d) || em.espChecks === null) return;
  if (full === undefined || full.length < TABLE_ADDR + TABLE_LEN) {
    throw new OpError("E_ESP_UNCHECKED", "The backup has no partition table to check.");
  }
  const { layout, layoutOf } = tableOwners(
    d.board,
    full.subarray(TABLE_ADDR, TABLE_ADDR + TABLE_LEN),
    em,
  );
  // A node with other firmware is read as asked; a backup marked for another board is not written.
  if (layout === "none" && of === "node") return;
  const { part, head } = await appOf(full);
  const app = em.espChecks.espAppBoard(head);
  refuseOtherBoard(d, app, layoutOf, of);
  if (part === null) {
    // Which app starts is not known (a table with gaps): none may be marked for another board.
    for (const p of parsePartitions(full.subarray(TABLE_ADDR, TABLE_ADDR + TABLE_LEN))) {
      if (p.type !== 0) continue;
      const any = em.espChecks.espAppBoard(full.subarray(p.offset, p.offset + APP_HEAD_LEN));
      refuseOtherBoard(d, any, [], of);
    }
  }
  if (layout === "none" || app.kind !== "unmarked" || d.board.appMarker == null) return;
  const slot = part === null ? head : full.subarray(part.offset, part.offset + part.size);
  if (namedTdeck(d, slot)) return;
  throw unmarkedError(d, of);
}

/**
 * Recover: the last way back, so only a backup marked for another board is refused. One that does
 * not say its board, or has another board's layout, is a question for the user (null: none due).
 */
export async function recoverAsk(d: DeviceDriver, full: Uint8Array): Promise<Ask | null> {
  try {
    await checkEspLabel(d, full, "backup");
    return null;
  } catch (e) {
    if (!(e instanceof OpError)) throw e;
    const name = boardLabel(d.board.name);
    const why =
      e.code === "E_ESP_UNMARKED"
        ? `The EmberMesh firmware in this backup does not say it is for the ${name}.`
        : e.code === "E_ESP_OTHER_TABLE"
          ? `This backup has the EmberMesh flash layout of another board, not of the ${name}, and its firmware does not say which board it is for.`
          : null;
    if (why === null) throw e;
    return {
      title: "Board not confirmed",
      body: `${why} Firmware for the wrong board can drive its pins wrongly. Continue only if this is a ${name} that ran this firmware before.`,
    };
  }
}

/**
 * A local file. Refused: an app in it marked for another board; an EmberMesh app without the
 * mark that all of this board's images have; an EmberMesh flash layout of another board, unless
 * the app it starts is marked for this one. `own`: the app of a file with this board's layout
 * (null for any other file). Returns whether the file says which board it is for (true too when
 * em-web cannot tell).
 */
export async function checkEspFile(
  d: OfBoard,
  bytes: Uint8Array,
  own: Uint8Array | null,
): Promise<boolean> {
  const em = opsDeps().em;
  const checks = em.espChecks;
  if (checks === null) return true;
  const unmarked = (): OpError =>
    new OpError(
      "E_ESP_UNMARKED",
      `This EmberMesh file does not say it is for the ${boardLabel(d.board.name)}, as every image for that board does. It may be for another board, so it was refused.`,
    );
  const judge = (app: Uint8Array): EspAppBoard => {
    const got = checks.espAppBoard(app.subarray(0, APP_HEAD_LEN));
    refuseMarked(d, got, "This file is", () => "Choose a file for the board you have.");
    const project = parseAppDesc(app.subarray(APP_DESC_OFFSET))?.project ?? "";
    if (
      got.kind === "unmarked" &&
      d.board.appMarker != null &&
      project.startsWith("embermesh-") &&
      !namedTdeck(d, app)
    ) {
      throw unmarked();
    }
    return got;
  };
  // An app alone starts the file; a merged file has its apps where its own table says.
  judge(bytes);
  const table = bytes.subarray(TABLE_ADDR, TABLE_ADDR + TABLE_LEN);
  for (const p of parsePartitions(table)) {
    if (p.type === 0) judge(bytes.subarray(p.offset, p.offset + p.size));
  }
  if (table.length === TABLE_LEN) {
    const { layout, layoutOf } = tableOwners(d.board, table, em, true);
    if (layout !== "none") {
      const { part, head } = await appOf(bytes);
      const slot = part === null ? head : bytes.subarray(part.offset, part.offset + part.size);
      const boots = judge(slot);
      if (layout === "other" && boots.kind !== "marked") {
        throw new OpError(
          "E_ESP_OTHER_TABLE",
          `This file has the EmberMesh flash layout of the ${names(layoutOf)}, not of the ${boardLabel(d.board.name)}, and does not say it is for this board. Choose a file for the board you have.`,
        );
      }
      const told = boots.kind === "marked" || namedTdeck(d, slot);
      if (layout === "ours" && !told && d.board.appMarker != null) {
        throw unmarked();
      }
    }
  }
  return own === null || judge(own).kind === "marked" || namedTdeck(d, own);
}
