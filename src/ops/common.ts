// Pieces shared by the operations: refusals, the identify-and-confirm start, session backups,
// the journal, and error reporting after a write began.
import type { BootKind } from "../catalog/types";
import { buildBackup, type ArchiveCodec } from "../backup/archive";
import { DeviceError, type DeviceDriver, type Identity, type RunCtx } from "../drivers/types";
import { noProofText, type AppVerdict } from "../drivers/nrf52/app-proof";
import { doublePressText } from "../drivers/nrf52/hints";
import { unknownBootloaderText } from "../drivers/nrf52/shared-bootloader";
import { messageOf } from "../drivers/util";
import type { BackupFileName, BoardInfo, BootInfo, Region } from "../wasm/types";
import { opsDeps } from "./deps";
import { checkEspLabel, requireEspBoard } from "./esp-board";
import {
  journalClear,
  journalRead,
  journalWrite,
  type JournalEntry,
  clearForFinish,
  makeBackup,
  replacedBy,
  sha256Hex,
  type JournalOp,
} from "./session";
import type { SaveFile, Session, SessionBackup } from "./types";

export type OpErrorCode =
  | "E_CANCELLED"
  | "E_ABORTED"
  | "E_BOARD_MISMATCH"
  | "E_DEVICE_MISMATCH"
  | "E_NO_DEVICE_ID"
  | "E_NO_BACKUP"
  | "E_NOT_ACKNOWLEDGED"
  | "E_BAD_IMAGE"
  | "E_REFUSED"
  | "E_FOREIGN_TABLE"
  | "E_BAD_BACKUP"
  | "E_BAD_REQUEST"
  | "E_UNSTABLE_READ"
  | "E_BOOTLOADER"
  | "E_NOT_BLANK"
  | "E_PLAN_OVERWRITES_DATA"
  | "E_UNSUPPORTED"
  | "E_INTERRUPTED"
  /** ESP32-S3: the node, backup or file is marked for another board (em-flashrules' code). */
  | "E_ESP_OTHER_BOARD"
  /** ESP32-S3: the node has another board's EmberMesh partition table. */
  | "E_ESP_OTHER_TABLE"
  /** ESP32-S3: an EmberMesh image without the marker every image of the chosen board has. */
  | "E_ESP_UNMARKED"
  /** ESP32-S3: the node's partition table points outside its flash. */
  | "E_ESP_TABLE"
  /** ESP32-S3: the board check has nothing to judge, though em-web can judge it. */
  | "E_ESP_UNCHECKED"
  /** The bootloader update stopped at the user's request with the new bootloader in place. */
  | "E_OTAFIX_PAUSED";

/** A refusal made by an operation itself, before or between device writes. */
export class OpError extends Error {
  code: OpErrorCode;
  constructor(code: OpErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OpError";
    this.code = code;
  }
}

/** em-web throws plain `{ code, message }` objects; make an OpError of one. */
export function fromEm(e: unknown, code: OpErrorCode, what: string): OpError {
  if (e instanceof OpError) return e;
  if (typeof e === "object" && e !== null && "code" in e && "message" in e) {
    return new OpError(code, `${what}: ${String(e.message)} (${String(e.code)})`, { cause: e });
  }
  return new OpError(code, what, { cause: e });
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function checkAbort(ctx: RunCtx): void {
  if (ctx.signal.aborted) throw new OpError("E_ABORTED", "Stopped at your request.");
}

export function isEsp(d: DeviceDriver): boolean {
  return d.board.chip === "ESP32-S3";
}

/**
 * What the nRF52840 driver offers beyond `DeviceDriver` (src/drivers/nrf52/driver.ts). Checked
 * by shape so the operations do not load the driver module.
 */
export interface NrfDriver extends DeviceDriver {
  /** The FICR device id, known once maint has run. */
  readonly deviceId: string | null;
  /** What the board runs now: its app, its bootloader or the maint tool. */
  readonly mode?: "unknown" | "app" | "bootloader" | "maint";
  /** What the last identify said (with the device id once maint ran), or null before one. */
  readonly identity: Identity | null;
  /** INFO_UF2.TXT as parsed at identify. */
  readonly bootInfo: BootInfo | null;
  /** Whether a run left the node's data half written or half erased: the driver sends no app then. */
  readonly dataUnfinished: boolean;
  /** INFO_UF2.TXT as text, as read at identify. */
  readonly bootInfoText: string | null;
  /** The device the next maint INFO must report (a different chip is refused there). */
  expectDevice(id: string): void;
  /** Start maint if needed and return the device id its INFO reports. */
  learnDeviceId(ctx: RunCtx): Promise<string>;
  /** An app image (from the app base) as a DFU package for `install` with label "app". */
  packageApp(app: Uint8Array): Promise<{ bin: Uint8Array; dat: Uint8Array }>;
  /** The device's SHA-256 of whole data regions, through maint. */
  regionSha256(files: BackupFileName[], ctx: RunCtx): Promise<Map<BackupFileName, string>>;
  /**
   * Wait for the bootloader port to come back and take it; with `pick`, a longer wait and then
   * the port chooser. False when none came (or the chooser was closed).
   */
  waitBootloader(ctx: RunCtx, o: { pick: boolean; purpose?: string }): Promise<boolean>;
}

/** The nRF54L15 driver (src/drivers/nrf54/driver.ts): identify gives the FICR id, null when locked. */
export function isNrf54(d: DeviceDriver): boolean {
  return d.board.chip === "nRF54L15";
}

export function isNrf(d: DeviceDriver): d is NrfDriver {
  return (
    d.board.chip === "nRF52840" &&
    "deviceId" in d &&
    "bootInfo" in d &&
    "bootInfoText" in d &&
    "dataUnfinished" in d &&
    "expectDevice" in d &&
    typeof d.expectDevice === "function" &&
    "learnDeviceId" in d &&
    typeof d.learnDeviceId === "function" &&
    "packageApp" in d &&
    typeof d.packageApp === "function" &&
    "regionSha256" in d &&
    typeof d.regionSha256 === "function" &&
    "waitBootloader" in d &&
    typeof d.waitBootloader === "function"
  );
}

/**
 * nRF52840: why this node's data is unproven, or null when it is proven. The answer is identify's
 * (nrf52/app-proof.ts `judgeApp`): only a complete app that the page can name is proof. Null for
 * the other chips, whose drivers cannot tell.
 */
export function unproven(
  d: DeviceDriver,
  id: Identity,
): Extract<AppVerdict, { proven: false }> | null {
  if (!isNrf(d)) return null;
  const v = id.app ?? { proven: false, why: "unknown" };
  return v.proven ? null : v;
}

/** nRF52: the node has no app of its own: its app area is erased, or holds a tool or half an app. */
export function hasNoApp(id: Pick<Identity, "firmware" | "app">): boolean {
  return id.firmware === "blank" || holdsNoWholeApp(id);
}

function holdsNoWholeApp(id: Pick<Identity, "firmware" | "app">): boolean {
  if (id.firmware === "maint" || id.firmware === "wipe") return true;
  return id.app?.proven === false && id.app.why === "cut-off";
}

/** The device id: what identify said, else (nRF52) what maint reported since. */
export function deviceIdOf(d: DeviceDriver, id: Identity): string | null {
  return id.deviceId ?? (isNrf(d) ? d.deviceId : null);
}

export function boardFileNames(d: DeviceDriver): BackupFileName[] {
  return d.board.backupFiles.map((f) => f.name);
}

export async function ask(
  ctx: RunCtx,
  r: { title: string; body: string; typed?: string },
): Promise<void> {
  if (!(await ctx.ui.confirm(r))) throw new OpError("E_CANCELLED", "Cancelled.");
}

/**
 * The first confirm of an action, before any write. With a Board-ID the page does not know, it
 * says so and needs a typed word.
 */
export async function askFirst(
  d: DeviceDriver,
  id: Identity,
  ctx: RunCtx,
  r: { title: string; body: string },
): Promise<void> {
  const unknown = id.unknownBootloader;
  if (unknown === undefined) return ask(ctx, r);
  // The driver's mode too: while maint still runs, identify answers with what it read earlier.
  const maint = id.firmware === "maint" || (isNrf(d) && d.mode === "maint");
  await ask(ctx, {
    title: r.title,
    body: `${r.body}\n\n${unknownBootloaderText(d.board.name, unknown, maint)}`,
    typed: "UNKNOWN",
  });
}

/** identify and check the board. No writes, nothing asked beyond identify's own choices. */
export async function identifyBoard(d: DeviceDriver, ctx: RunCtx): Promise<Identity> {
  const id = await d.identify(ctx);
  if (id.board !== d.board.name) {
    throw new OpError(
      "E_BOARD_MISMATCH",
      `The device reports ${id.board}, but ${d.board.name} is selected.`,
    );
  }
  return id;
}

/** The identity's facts, one per line, for a confirm. */
export function factsText(id: Identity, knownId: string | null = null): string {
  return id.facts
    .map((f) => {
      // nRF52: the id is only read once maint starts, but a session backup of this app names it.
      const value =
        knownId !== null && id.deviceId === null && f.label === "Device ID"
          ? `${knownId} (confirmed when the maint tool starts)`
          : f.value;
      return `${f.label}: ${value}`;
    })
    .join("\n");
}

/**
 * identify, check the board, and make the user click through the facts. No writes. `check` judges
 * what identify said before anything is asked; by default an ESP32-S3 that runs another board's
 * image is refused.
 */
export async function begin(
  d: DeviceDriver,
  title: string,
  /** A function: what it says depends on what identify read, and runs after `check`. */
  intro: string | (() => string),
  ctx: RunCtx,
  check: (d: DeviceDriver, id: Identity) => unknown = requireEspBoard,
): Promise<Identity> {
  const id = await identifyBoard(d, ctx);
  check(d, id);
  const text = typeof intro === "string" ? intro : intro();
  await askFirst(d, id, ctx, { title, body: `${text}\n\n${factsText(id)}` });
  checkAbort(ctx);
  return id;
}

/**
 * The session backup of this device. With a device id, the newest backup of the board with that
 * id. On nRF52 before maint has run (no id yet), the newest backup of the board whose app.bin
 * equals the app on the bootloader drive now: only a candidate, since nodes of one board and
 * release have the same app.bin. `confirmBackupDevice` must prove it is this node's before any
 * write it authorises.
 */
export async function sessionBackupFor(
  d: DeviceDriver,
  s: Session,
  id: Identity,
  ctx: RunCtx,
): Promise<SessionBackup | null> {
  const board = d.board.name;
  const known = deviceIdOf(d, id);
  if (known !== null) return s.current(board, known);
  if (!isNrf(d)) return null;
  const now = (await d.read(["app.bin"], ctx)).get("app.bin");
  if (now === undefined) return null;
  // As takeBackup keeps it.
  if (holdsNoWholeApp(id)) now.fill(0xff);
  try {
    for (let i = s.backups.length - 1; i >= 0; i--) {
      const b = s.backups[i];
      if (b?.board !== board) continue;
      const app = b.files.get("app.bin");
      if (app !== undefined && bytesEqual(app, now)) return b;
    }
    return null;
  } finally {
    now.fill(0);
  }
}

/**
 * nRF52: a session backup found by its app.bin (`sessionBackupFor` before maint ran) authorises
 * nothing until maint has reported this node's device id. Starts maint, learns the id and returns
 * this node's backup: `s.current(board, id)`, which must be one of the backups whose app.bin
 * matches (several nodes of one release share it, so the newest match may be another node's).
 * When all matches are of one device, INFO must report that one (`expectDevice`). With no backup
 * of this node the app goes back and the run is refused (E_NO_BACKUP). Returns `candidate` as is
 * when the id was known already (then it was found by it).
 */
export async function confirmBackupDevice(
  d: DeviceDriver,
  id: Identity,
  s: Session,
  candidate: SessionBackup,
  ctx: RunCtx,
): Promise<SessionBackup> {
  if (!isNrf(d) || deviceIdOf(d, id) !== null) return candidate;
  const refuse = (cause?: unknown): OpError =>
    new OpError(
      "E_NO_BACKUP",
      `Back up this device first: the backups in this tab are of other nodes with the same app (their device ids differ). Nothing was written${(d.leftWithoutApp ?? null) === null ? "; the app was put back" : ""}.`,
      cause === undefined ? undefined : { cause },
    );
  const app = candidate.files.get("app.bin");
  const matches = s.backups.filter((b) => {
    const a = b.files.get("app.bin");
    return (
      b.board === candidate.board && app !== undefined && a !== undefined && bytesEqual(a, app)
    );
  });
  const ids = new Set(matches.map((b) => b.deviceId.toUpperCase()));
  if (ids.size === 1) d.expectDevice(candidate.deviceId);
  let got: string;
  try {
    got = await d.learnDeviceId(ctx);
  } catch (e) {
    await leaveNrf(d, ctx);
    if (e instanceof DeviceError && e.code === "DEVICE_CHANGED") throw refuse(e);
    throw e;
  }
  const mine = s.current(candidate.board, got.toUpperCase());
  if (mine === null || !matches.includes(mine)) {
    await leaveNrf(d, ctx);
    throw refuse();
  }
  return mine;
}

/**
 * Put `b` in the session. Older backups of the same board and device are dropped (and zeroed)
 * only when they were saved to a file; an unsaved one may be the only copy of what the node held
 * before an earlier write, so it stays in the tab. An unverified or wiped one replaces no good one
 * (session.ts `replacedBy`).
 */
export function addBackup(s: Session, b: SessionBackup): void {
  const keep: SessionBackup[] = [];
  for (const x of s.backups) {
    if (x === b) continue;
    if (replacedBy(x, b)) {
      for (const f of x.files.values()) f.fill(0);
    } else keep.push(x);
  }
  keep.push(b);
  s.backups.splice(0, s.backups.length, ...keep);
}

/** Data files in write order: identity last. */
export const DATA_ORDER: readonly BackupFileName[] = ["ext.bin", "bond.bin", "lfs.bin"];

/** The refusal for a plan that writes into (or puts at risk) the data while keeping it. */
export function dataRiskError(why: string[]): OpError {
  return new OpError(
    "E_PLAN_OVERWRITES_DATA",
    `This file cannot be installed while keeping the node's identity and contacts:\n${why.join("\n")}\nBack up the node, then choose "Start fresh" to install it.`,
  );
}

export function windowText(w: Region): string {
  return `it writes into the data at 0x${w.addr.toString(16)}..0x${(w.addr + w.len).toString(16)}`;
}

/** A question for the user: a confirm of its own, or one part of a merged one. */
export interface Ask {
  title: string;
  body: string;
}

/** The confirms em-web asks for a local file (checkForeign `confirm`). */
export function planConfirmAsks(
  d: DeviceDriver,
  confirms: readonly string[],
  replaces: string,
): Ask[] {
  return confirms.map((c) => ({
    title: c === "ReplaceBootloader" ? "Replace the bootloader" : "Board not confirmed",
    body:
      c === "ReplaceBootloader"
        ? `This file replaces ${replaces}. Your backup is the way back.`
        : `The file does not say which board it is for. Continue only if it was built for ${d.board.name}.`,
  }));
}

/** The 0x1000 partition table inside a backup's full.bin, when it has one. */
export function tableOf(b: SessionBackup | null): Uint8Array | undefined {
  const full = b?.files.get("full.bin");
  return full !== undefined && full.length >= 0x9000 ? full.subarray(0x8000, 0x9000) : undefined;
}

/**
 * Read every backup file twice and compare. Returns the first read; the second is zeroed.
 * Both are zeroed when they disagree.
 */
export async function readTwice(
  d: DeviceDriver,
  files: BackupFileName[],
  ctx: RunCtx,
): Promise<Map<BackupFileName, Uint8Array>> {
  const first = await d.read(files, ctx);
  checkAbort(ctx);
  let second: Map<BackupFileName, Uint8Array> | null = null;
  try {
    second = await d.read(files, ctx);
    for (const name of files) {
      const a = first.get(name);
      const b = second.get(name);
      if (a === undefined || b === undefined) {
        throw new OpError("E_UNSTABLE_READ", `The device did not return ${name}.`);
      }
      if (!bytesEqual(a, b)) {
        throw new OpError(
          "E_UNSTABLE_READ",
          `${name} read differently the second time. Check the cable and try again.`,
        );
      }
    }
    return first;
  } catch (e) {
    for (const f of first.values()) f.fill(0);
    throw e;
  } finally {
    if (second !== null) for (const f of second.values()) f.fill(0);
  }
}

/** Read the device twice and keep the result in the session (not saved anywhere yet). */
export async function takeBackup(
  d: DeviceDriver,
  id: Identity,
  s: Session,
  ctx: RunCtx,
): Promise<SessionBackup> {
  const nrf = isNrf(d);
  const noId = (): OpError =>
    new OpError(
      "E_NO_DEVICE_ID",
      isNrf54(d)
        ? "The nRF54L15 did not give a device id: its debug access is locked, so it cannot be read or backed up. Recover is the only way in (it erases the chip)."
        : "The device did not give an id, so it cannot be backed up.",
    );
  // nRF52 learns its id from maint, which the read starts; elsewhere identify gives it.
  if (!nrf && id.deviceId === null) throw noId();
  const names = boardFileNames(d).filter((n) => n !== "app.bin" || d.caps.appReadable);
  let files: Map<BackupFileName, Uint8Array>;
  try {
    files = await readTwice(d, names, ctx);
  } catch (e) {
    // nRF52: maint may hold the app area; put the app back before reporting.
    await leaveNrf(d, ctx);
    throw e;
  }
  try {
    const deviceId = deviceIdOf(d, id);
    if (deviceId === null) throw noId();
    await checkEspLabel(d, files.get("full.bin"));
    // A tool or half an app is no app: kept as erased, or a restore would install it as the app.
    if (holdsNoWholeApp(id)) files.get("app.bin")?.fill(0xff);
    const b = makeBackup(d.board.name, deviceId, files);
    const why = unproven(d, id);
    if (why === null) clearForFinish(s, b.board, b.deviceId);
    else {
      b.unverified = why.why;
      ctx.log(
        "warn",
        `This backup is UNVERIFIED: it may hold only a part of the node's data. ${noProofText(why)} Keep any backup file you saved earlier.`,
      );
    }
    addBackup(s, b);
    return b;
  } catch (e) {
    for (const f of files.values()) f.fill(0);
    await leaveNrf(d, ctx);
    throw e;
  }
}

/**
 * The run's context with a signal of its own that is never aborted: for cleanup that must finish
 * after Stop (putting the app back), so it is not cut short by the abort that caused it.
 */
export function cleanupCtx(ctx: RunCtx): RunCtx {
  return {
    signal: new AbortController().signal,
    progress: (p) => {
      ctx.progress(p);
    },
    log: (level, text) => {
      ctx.log(level, text);
    },
    ui: ctx.ui,
  };
}

/**
 * nRF52: after a refusal, a Stop or a failure once maint may have run, put the app back so the
 * node is not left in the maint tool. Runs with a fresh context (a Stop does not stop it), and
 * only once per call site's error. Best effort: true when the app is back, or the driver had none
 * to put back or holds it back (`leftWithoutApp`); false (logged) when it could not be put back.
 * The original error is what the caller reports.
 */
export async function leaveNrf(d: DeviceDriver, ctx: RunCtx): Promise<boolean> {
  if (!isNrf(d)) return true;
  try {
    await d.reset(cleanupCtx(ctx));
    return true;
  } catch (e) {
    ctx.log("warn", `Could not put the app back: ${errText(e)}`);
    return false;
  }
}

/**
 * The last step of a run whose writes are all done and checked: restart the node. An ESP32-S3 on
 * its own USB that does not restart, or a Stop here, takes nothing from what was written, so it is
 * reported, not raised. `done`: what the run did, as in "Installed". Elsewhere `reset` may still
 * have work to do (nRF52: put the app back), and a failure is the run's.
 */
export async function restartAfter(d: DeviceDriver, done: string, ctx: RunCtx): Promise<void> {
  if (!isEsp(d) || d.board.usb === "uart-bridge") {
    await d.reset(ctx);
    return;
  }
  try {
    await d.reset(ctx);
    // A Stop only ends the waiting, so nothing saw the board start.
    if (ctx.signal.aborted) {
      ctx.log("warn", `${done} and checked. If the board does not start, press RST.`);
    }
  } catch (e) {
    ctx.log("info", `Restart: ${messageOf(e)}`);
    ctx.log(
      "warn",
      `${done} and checked, but the board did not restart. Press RST (or unplug it and plug it in) to start it.`,
    );
  }
}

export const WAITS_IN_LOADER =
  "The node waits and does not run its firmware. Disconnect to start it. If it stays off, press RST.";

/**
 * After a backup's reads, an ESP32-S3 on its own USB is left in its loader, so that its data stays
 * as backed up. Says so.
 */
export function sayWaitsInLoader(d: DeviceDriver, ctx: RunCtx): void {
  if (!isEsp(d) || d.board.usb === "uart-bridge") return;
  ctx.log("info", WAITS_IN_LOADER);
}

/** What an unverified backup's file name starts with. */
export const UNVERIFIED_NAME = "UNVERIFIED-";
/** What the `source` line in its board.txt starts with. */
export const UNVERIFIED_MARK = "unverified=";

/** Seal a session backup and hand it to `save`; records the saved file's hash. */
export async function saveBackup(
  b: SessionBackup,
  passphrase: string | null,
  save: SaveFile,
  source: string,
  ctx: RunCtx,
): Promise<void> {
  const deps = opsDeps();
  // Never to be taken for the node's good backup later: said in its name, and inside it (first in
  // the line, which em-backup cuts at 200 characters) for when it is renamed.
  const from = b.unverified === undefined ? source : `${UNVERIFIED_MARK}${b.unverified}; ${source}`;
  // Whatever step was running (the reads) is over: the save dialog waits for the user, and its
  // time is not the read's.
  ctx.endStep?.();
  // The archive wants a board.txt next to the data files; add it when the builder did not.
  const codec: ArchiveCodec = {
    ...deps.em,
    packArchive: (board, files) =>
      deps.em.packArchive(board, {
        "board.txt": new TextEncoder().encode(deps.em.boardText(board, from, b.deviceId)),
        ...files,
      }),
  };
  const built = await buildBackup(
    codec,
    {
      board: b.board,
      deviceId: b.deviceId,
      files: b.files,
      passphrase,
      when: deps.now(),
    },
    deps.envelope,
  );
  try {
    const name = b.unverified === undefined ? built.name : `${UNVERIFIED_NAME}${built.name}`;
    const chosen = await save(name, built.bytes);
    b.savedSha256 = await sha256Hex(built.bytes);
    b.savedName = typeof chosen === "string" ? chosen : name;
    ctx.log("info", `Saved ${b.savedName}, sha256 ${b.savedSha256}`);
  } finally {
    built.bytes.fill(0);
  }
}

/** What a failed run tells the person to run again, in the words of the page's tabs. */
export const RUN_AGAIN: Record<JournalOp, string> = {
  flash: "Install",
  backup: "Back up",
  restore: "Restore",
  erase: "Erase",
  recover: "Recover",
  otafix: "the bootloader update",
};

/** What to do after a cut-off write on an nRF52840: it has no Recover, its bootloader is the way in. */
function interruptedNrf(board: string, op: JournalOp | null): string {
  const next =
    op === "otafix"
      ? 'connect and choose "Finish bootloader update" on the Bootloader tab. If the tab does not offer it, the new bootloader is not on yet: start the update again'
      : op === "restore"
        ? "run Restore again with your backup file"
        : "use Install to put firmware on it, or Restore with your backup file";
  return `The write was interrupted, so the device may not start. ${doublePressText(board)} so its USB drive appears, then ${next}.`;
}

const FINISH_UPDATE =
  'Connect it again and choose "Finish bootloader update" on the Bootloader tab. If the tab does not offer it, start the update again.';

/**
 * What to do next for the state a device was left in. `op`: the run that left it so; null when
 * there was none (connecting).
 */
export function stateAdvice(
  state: DeviceError["state"],
  board: Pick<BoardInfo, "name" | "chip">,
  op: JournalOp | null,
): string {
  switch (state) {
    case "untouched":
      return "Nothing on the device was changed; you can try again.";
    case "interrupted":
      return board.chip === "nRF52840"
        ? interruptedNrf(board.name, op)
        : `The write was interrupted, so the device may not start. Keep it connected and ${op === null ? "try" : `run ${RUN_AGAIN[op]}`} again; if it will not respond, use Recover with your backup file.`;
    case "in-maint":
      if (op === "otafix") return `The device is in maintenance mode. ${FINISH_UPDATE}`;
      return "The device is in maintenance mode. Reconnect it and finish the restore, or use Install.";
    case "in-bootloader":
      if (op === "otafix") return `The device is in its bootloader. ${FINISH_UPDATE}`;
      return "The device is in its bootloader. Reconnect it and install firmware, or restore your backup.";
  }
}

/** Tracks one run: journal steps, and whether a write has begun. */
export class Run {
  wrote = false;
  readonly #op: JournalOp;
  readonly #board: Pick<BoardInfo, "name" | "chip">;
  readonly #ctx: RunCtx;
  #device: string | null = null;

  readonly #boot: BootKind;
  #unsent = false;

  constructor(
    op: JournalOp,
    board: Pick<BoardInfo, "name" | "chip">,
    ctx: RunCtx,
    boot: BootKind = "otafix",
  ) {
    this.#boot = boot;
    this.#op = op;
    this.#board = board;
    this.#ctx = ctx;
  }

  /** Key the journal by this device from the next step on (upper-case hex). */
  setDevice(id: string): void {
    this.#device = id.toUpperCase();
  }

  /** A same-version reinstall whose updater is not fully sent (session.ts `unsent`). */
  setUnsent(on: boolean): void {
    this.#unsent = on;
  }

  /** Record a step. `writes` says the device may change from here on. */
  step(step: string, writes: boolean): void {
    if (writes) {
      checkAbort(this.#ctx);
      this.wrote = true;
      this.#ctx.wrote?.();
    }
    const e: JournalEntry = { op: this.#op, board: this.#board.name, step };
    if (this.#device !== null) e.device = this.#device;
    if (this.#boot === "gdfu") e.boot = "gdfu";
    if (this.#unsent) e.unsent = true;
    journalWrite(e);
  }

  /**
   * Run `fn`; clear the journal on success; on a device error after a write, say what to do.
   * A run that ends without having written leaves an earlier `unsent` entry in place: the node is
   * as that unfinished reinstall left it.
   */
  async exec<T>(fn: () => Promise<T>): Promise<T> {
    // Read before the first step overwrites it.
    const before = journalRead();
    // A retry carries the mark from its first step, so that closing the page during the backup
    // does not lose it. The run sets it anew when it sends the updater.
    if (
      before?.unsent === true &&
      before.op === this.#op &&
      before.board === this.#board.name &&
      this.#boot === "gdfu"
    ) {
      this.#unsent = true;
    }
    try {
      const out = await fn();
      journalClear();
      return out;
    } catch (e) {
      if (!this.wrote) {
        if (before?.unsent === true) journalWrite(before);
        else journalClear();
      }
      if (this.wrote && e instanceof DeviceError) {
        // Not logged here: the thrown error is what the caller reports, once.
        const msg = `${e.message} ${stateAdvice(e.state, this.#board, this.#op)}`;
        throw new DeviceError(e.code, e.state, msg, { cause: e });
      }
      throw e;
    }
  }
}

export function errText(e: unknown): string {
  return messageOf(e);
}
