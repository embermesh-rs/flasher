// In-memory session backups (this tab only) and the sessionStorage journal (no data, no keys).
import type { BootKind } from "../catalog/types";
import type { BackupFileName } from "../wasm/types";
import type { Session, SessionBackup } from "./types";

export type JournalOp = "flash" | "backup" | "restore" | "erase" | "recover" | "otafix";
export interface JournalEntry {
  op: JournalOp;
  board: string;
  step: string;
  /** The device id of the node the run works on, once known (an identifier, not data). */
  device?: string;
  /** A bootloader update that installs GDFU. Absent: OTAFIX (also every older entry). */
  boot?: "gdfu";
  /**
   * A reinstall of the same version whose updater was not fully sent. The drive looks the same
   * either way, so such a run cannot be finished, only run again.
   */
  unsent?: true;
}

export function bootKindOf(e: JournalEntry): BootKind {
  return e.boot ?? "otafix";
}
export const JOURNAL_KEY = "embermesh.journal";
/** The device ids whose data is not whole, as a JSON list (`setPartialData`). */
export const PARTIAL_KEY = "embermesh.partial-data";

const OPS: readonly JournalOp[] = ["flash", "backup", "restore", "erase", "recover", "otafix"];
function isOp(x: unknown): x is JournalOp {
  return OPS.some((o) => o === x);
}

export class MemorySession implements Session {
  backups: SessionBackup[] = [];

  /**
   * Add. An older entry of the same board and device is dropped (and zeroed) only once it was
   * saved to a file; an unsaved one may be the only copy, so it stays (ops/common.ts addBackup).
   */
  add(b: SessionBackup): void {
    this.backups = this.backups.filter((x) => {
      if (x === b) return false;
      const replaced = replacedBy(x, b);
      if (replaced) for (const f of x.files.values()) f.fill(0);
      return !replaced;
    });
    this.backups.push(b);
  }

  /** Newest backup for this board; with a device id it must match it. */
  current(board: string, deviceId: string | null): SessionBackup | null {
    for (let i = this.backups.length - 1; i >= 0; i--) {
      const b = this.backups[i];
      if (b?.board !== board) continue;
      if (deviceId !== null && b.deviceId !== deviceId) continue;
      return b;
    }
    return null;
  }

  /** Drop all held data, zeroing the buffers. */
  clear(): void {
    for (const b of this.backups) for (const f of b.files.values()) f.fill(0);
    this.backups = [];
  }
}

/** Data files; app.bin is not the node's data. */
const isData = (name: BackupFileName): boolean => name !== "app.bin";

/** Whether every data file in this backup is erased flash: it was read from a wiped node. */
function isWiped(b: SessionBackup): boolean {
  const data = [...b.files].filter(([name]) => isData(name));
  return data.length > 0 && data.every(([, f]) => f.every((x) => x === 0xff));
}

/**
 * Whether `b`, a newer backup, takes the place of `x`: only of the same node, and only when `x`
 * was saved to a file (an unsaved one may be the only copy). A partial backup, or one of a wiped
 * node, takes the place of partial ones only.
 */
export function replacedBy(x: SessionBackup, b: SessionBackup): boolean {
  if (x.board !== b.board || x.deviceId !== b.deviceId || x.savedSha256 === null) return false;
  return x.partial === true || (b.partial !== true && !isWiped(b));
}

/** The newest backup of this node that holds all of its data (not partial, not wiped). */
export function completeBackup(s: Session, board: string, deviceId: string): SessionBackup | null {
  const id = deviceId.toUpperCase();
  for (let i = s.backups.length - 1; i >= 0; i--) {
    const b = s.backups[i];
    if (b?.board !== board || b.deviceId.toUpperCase() !== id) continue;
    if (b.partial !== true && !isWiped(b)) return b;
  }
  return null;
}

export function newSession(): MemorySession {
  return new MemorySession();
}

export function makeBackup(
  board: string,
  deviceId: string,
  files: Map<BackupFileName, Uint8Array>,
): SessionBackup {
  return { board, deviceId, files, savedSha256: null };
}

/** Hex SHA-256 of a byte string (the drivers' helper, re-exported for the operations). */
export { sha256Hex } from "../drivers/util";

function store(s?: Storage): Storage | null {
  if (s) return s;
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** Record progress. Only the fields of JournalEntry are written; anything else is dropped. */
export function journalWrite(e: JournalEntry, s?: Storage): void {
  const st = store(s);
  if (!st) return;
  const out: JournalEntry = { op: e.op, board: e.board, step: e.step };
  if (e.device !== undefined) out.device = e.device;
  if (e.boot !== undefined) out.boot = e.boot;
  if (e.unsent === true) out.unsent = true;
  try {
    st.setItem(JOURNAL_KEY, JSON.stringify(out));
  } catch {
    // Storage full or blocked: the journal is best-effort.
  }
}

export function journalRead(s?: Storage): JournalEntry | null {
  const st = store(s);
  if (!st) return null;
  let raw: string | null;
  try {
    raw = st.getItem(JOURNAL_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const op: unknown = "op" in v ? v.op : undefined;
  const board: unknown = "board" in v ? v.board : undefined;
  const step: unknown = "step" in v ? v.step : undefined;
  const device: unknown = "device" in v ? v.device : undefined;
  if (!isOp(op) || typeof board !== "string" || typeof step !== "string") return null;
  if (device !== undefined && (typeof device !== "string" || !/^[0-9A-F]{1,32}$/.test(device))) {
    return null;
  }
  const boot: unknown = "boot" in v ? v.boot : undefined;
  const unsent: unknown = "unsent" in v ? v.unsent : undefined;
  // A bootloader this page does not know is not resumed as one it does.
  if (boot !== undefined && boot !== "gdfu") return null;
  if (unsent !== undefined && unsent !== true) return null;
  const out: JournalEntry = { op, board, step };
  if (device !== undefined) out.device = device;
  if (boot !== undefined) out.boot = boot;
  if (unsent !== undefined) out.unsent = unsent;
  return out;
}

function partialIds(st: Storage): string[] {
  try {
    const v: unknown = JSON.parse(st.getItem(PARTIAL_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Note that this node's data is not whole: a bootloader update wiped it, or a restore began to
 * replace it, and not all of it is written yet. Kept apart from the journal, which every other operation replaces and clears. Off once the
 * data is back, or erased for good.
 */
export function setPartialData(deviceId: string, on: boolean, s?: Storage): void {
  const st = store(s);
  if (!st) return;
  const id = deviceId.toUpperCase();
  const ids = partialIds(st).filter((x) => x !== id);
  if (on) ids.push(id);
  try {
    if (ids.length === 0) st.removeItem(PARTIAL_KEY);
    else st.setItem(PARTIAL_KEY, JSON.stringify(ids));
  } catch {
    // Storage full or blocked: best-effort, as the journal is.
  }
}

/** Whether this node's data was left partly put back (`setPartialData`). */
export function hasPartialData(deviceId: string, s?: Storage): boolean {
  const st = store(s);
  return st !== null && partialIds(st).includes(deviceId.toUpperCase());
}

export function journalClear(s?: Storage): void {
  try {
    store(s)?.removeItem(JOURNAL_KEY);
  } catch {
    // ignore
  }
}
