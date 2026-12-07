// Pieces shared by the operations: refusals, the identify-and-confirm start, session backups,
// the journal, and error reporting after a write began.
import { buildBackup, type ArchiveCodec } from "../backup/archive";
import { DeviceError, type DeviceDriver, type Identity, type RunCtx } from "../drivers/types";
import type { BackupFileName } from "../wasm/types";
import { opsDeps } from "./deps";
import { journalClear, journalWrite, makeBackup, sha256Hex, type JournalOp } from "./session";
import type { Session, SessionBackup } from "./types";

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
  | "E_UNSUPPORTED";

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

export function boardFileNames(d: DeviceDriver): BackupFileName[] {
  return d.board.backupFiles.map((f) => f.name);
}

export async function ask(
  ctx: RunCtx,
  r: { title: string; body: string; typed?: string },
): Promise<void> {
  if (!(await ctx.ui.confirm(r))) throw new OpError("E_CANCELLED", "Cancelled.");
}

/** identify, check the board, and make the user click through the facts. No writes. */
export async function begin(
  d: DeviceDriver,
  title: string,
  intro: string,
  ctx: RunCtx,
): Promise<Identity> {
  const id = await d.identify(ctx);
  if (id.board !== d.board.name) {
    throw new OpError(
      "E_BOARD_MISMATCH",
      `The device reports ${id.board}, but ${d.board.name} is selected.`,
    );
  }
  const facts = id.facts.map((f) => `${f.label}: ${f.value}`).join("\n");
  await ask(ctx, { title, body: `${intro}\n\n${facts}` });
  checkAbort(ctx);
  return id;
}

export function sessionBackupFor(s: Session, id: Identity, board: string): SessionBackup | null {
  if (id.deviceId === null) return null;
  return s.current(board, id.deviceId);
}

/** Put `b` in the session, replacing and zeroing an older one for the same board and device. */
export function addBackup(s: Session, b: SessionBackup): void {
  const keep: SessionBackup[] = [];
  for (const x of s.backups) {
    if (x.board === b.board && x.deviceId === b.deviceId) {
      if (x !== b) for (const f of x.files.values()) f.fill(0);
    } else keep.push(x);
  }
  keep.push(b);
  s.backups.splice(0, s.backups.length, ...keep);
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
  if (id.deviceId === null) {
    throw new OpError(
      "E_NO_DEVICE_ID",
      "The device did not give an id, so it cannot be backed up.",
    );
  }
  const names = boardFileNames(d).filter((n) => n !== "app.bin" || d.caps.appReadable);
  const files = await readTwice(d, names, ctx);
  const b = makeBackup(d.board.name, id.deviceId, files);
  addBackup(s, b);
  return b;
}

/** Seal a session backup and hand it to `save`; records the saved file's hash. */
export async function saveBackup(
  b: SessionBackup,
  passphrase: string | null,
  save: (name: string, bytes: Uint8Array) => Promise<void>,
  source: string,
  ctx: RunCtx,
): Promise<void> {
  const deps = opsDeps();
  // The archive wants a board.txt next to the data files; add it when the builder did not.
  const codec: ArchiveCodec = {
    ...deps.em,
    packArchive: (board, files) =>
      deps.em.packArchive(board, {
        "board.txt": new TextEncoder().encode(deps.em.boardText(board, source, b.deviceId)),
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
    await save(built.name, built.bytes);
    b.savedSha256 = await sha256Hex(built.bytes);
    ctx.log("info", `Saved ${built.name}, sha256 ${b.savedSha256}`);
  } finally {
    built.bytes.fill(0);
  }
}

function advice(op: JournalOp, state: DeviceError["state"]): string {
  switch (state) {
    case "untouched":
      return "Nothing on the device was changed; you can try again.";
    case "interrupted":
      return `The write was interrupted, so the device may not start. Keep it connected and run ${op} again; if it will not respond, use Recover with your backup file.`;
    case "in-maint":
      return "The device is in maintenance mode. Reconnect it and finish the restore, or put an app back.";
    case "in-bootloader":
      return "The device is in its bootloader. Reconnect it and flash an app, or restore your backup.";
  }
}

/** Tracks one run: journal steps, and whether a write has begun. */
export class Run {
  wrote = false;
  readonly #op: JournalOp;
  readonly #board: string;
  readonly #ctx: RunCtx;

  constructor(op: JournalOp, board: string, ctx: RunCtx) {
    this.#op = op;
    this.#board = board;
    this.#ctx = ctx;
  }

  /** Record a step. `writes` says the device may change from here on. */
  step(step: string, writes: boolean): void {
    if (writes) {
      checkAbort(this.#ctx);
      this.wrote = true;
    }
    journalWrite({ op: this.#op, board: this.#board, step });
  }

  /** Run `fn`; clear the journal on success; on a device error after a write, say what to do. */
  async exec<T>(fn: () => Promise<T>): Promise<T> {
    try {
      const out = await fn();
      journalClear();
      return out;
    } catch (e) {
      if (!this.wrote) journalClear();
      if (this.wrote && e instanceof DeviceError) {
        const msg = `${e.message} ${advice(this.#op, e.state)}`;
        this.#ctx.log("error", msg);
        throw new DeviceError(e.code, e.state, msg, { cause: e });
      }
      if (this.wrote) {
        this.#ctx.log("error", `${this.#op} stopped after writing began: ${errText(e)}`);
      }
      throw e;
    }
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : "unknown error";
}

/** Read `files` back and compare with what was written. */
export async function verifyWritten(
  d: DeviceDriver,
  written: { file: BackupFileName; data: Uint8Array }[],
  ctx: RunCtx,
): Promise<void> {
  const got = await d.read(
    written.map((w) => w.file),
    ctx,
  );
  try {
    for (const w of written) {
      const g = got.get(w.file);
      if (g === undefined || !bytesEqual(g, w.data)) {
        throw new DeviceError(
          "VERIFY_FAILED",
          "interrupted",
          `${w.file} read back differently from what was written.`,
        );
      }
    }
  } finally {
    for (const f of got.values()) f.fill(0);
  }
}
