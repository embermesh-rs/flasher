// Backup archive build/parse through the injected em-web module (FLASHER-DESIGN.md, "Backup archive").
import type { BackupFileName, BackupMeta } from "../wasm/types";
import type { EmError } from "../wasm/types";
import {
  BackupError,
  hasMagic,
  open,
  seal,
  type EnvelopeCodec,
  type EnvelopeOptions,
} from "./envelope";

/** The slice of em-web used here; tests inject a fake. */
export interface ArchiveCodec extends EnvelopeCodec {
  packArchive(board: string, files: Record<string, Uint8Array>): Uint8Array;
  unpackArchive(
    board: string,
    tar: Uint8Array,
  ): { meta: BackupMeta; files: Record<string, Uint8Array> };
}

/** What to tell the user before a backup is saved without a passphrase (panel and dialog alike). */
export const PLAIN_BACKUP_WARNING =
  "Warning: an unencrypted backup contains this node's private key. Anyone who gets the file can impersonate your node.";

export const PLAINTEXT_WARNING =
  "This file is unencrypted and unauthenticated: anyone who can read it gets your private keys, and nothing proves it is untampered.";

export interface BuiltBackup {
  name: string;
  bytes: Uint8Array;
  /** True for the plain tar: show PLAINTEXT_WARNING loudly before saving. */
  unencrypted: boolean;
}
export interface ParsedBackup {
  meta: BackupMeta;
  files: Map<BackupFileName, Uint8Array>;
  /** True when the input was a plain tar: restore only after a loud warning. */
  unencrypted: boolean;
  warning: string | null;
}

/** The app a backup holds. A node backed up while it had none gives an erased app.bin: that is no app. */
export function savedApp(files: ReadonlyMap<BackupFileName, Uint8Array>): Uint8Array | undefined {
  const app = files.get("app.bin");
  return app?.some((x) => x !== 0xff) === true ? app : undefined;
}

function pad(n: number, w = 2): string {
  return String(n).padStart(w, "0");
}
/** yyyymmddThhmmssZ in UTC. */
export function timestamp(d: Date): string {
  return (
    `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  );
}
/** Last six hex digits of the device id, lowercase; "000000" when unknown. */
export function dev6(deviceId: string | null): string {
  const hex = (deviceId ?? "").toLowerCase().replace(/[^0-9a-f]/g, "");
  return hex === "" ? "000000" : hex.slice(-6).padStart(6, "0");
}
export function backupFileName(
  board: string,
  deviceId: string | null,
  when: Date,
  encrypted: boolean,
): string {
  const stem = `${board}-${dev6(deviceId)}-${timestamp(when)}`;
  return encrypted ? `${stem}.embackup` : `${stem}-PLAINTEXT.tar`;
}

function toRecord(files: ReadonlyMap<BackupFileName, Uint8Array>): Record<string, Uint8Array> {
  const out: Record<string, Uint8Array> = {};
  for (const [k, v] of files) out[k] = v;
  return out;
}

function isEmError(e: unknown): e is EmError {
  return (
    typeof e === "object" &&
    e !== null &&
    "code" in e &&
    typeof e.code === "string" &&
    "message" in e &&
    typeof e.message === "string"
  );
}

/** Build the encrypted `.embackup` (passphrase given) or the warned plain tar (null). */
export async function buildBackup(
  em: ArchiveCodec,
  r: {
    board: string;
    deviceId: string | null;
    files: ReadonlyMap<BackupFileName, Uint8Array>;
    passphrase: string | null;
    when?: Date;
  },
  opts: EnvelopeOptions = {},
): Promise<BuiltBackup> {
  const tar = em.packArchive(r.board, toRecord(r.files));
  const when = r.when ?? new Date();
  if (r.passphrase === null) {
    return {
      name: backupFileName(r.board, r.deviceId, when, false),
      bytes: tar,
      unencrypted: true,
    };
  }
  try {
    const bytes = await seal(em, tar, r.passphrase, opts);
    return { name: backupFileName(r.board, r.deviceId, when, true), bytes, unencrypted: false };
  } finally {
    tar.fill(0);
  }
}

/**
 * Parse a user-supplied backup: EMBK envelope (passphrase required) or a plain tar.
 * The envelope is decrypted fully before the tar is parsed.
 */
export async function parseBackup(
  em: ArchiveCodec,
  board: string,
  file: Uint8Array,
  passphrase: string | null,
  opts: EnvelopeOptions = {},
): Promise<ParsedBackup> {
  const encrypted = hasMagic(file);
  let tar: Uint8Array;
  if (encrypted) {
    if (passphrase === null) {
      throw new BackupError(
        "E_PASSPHRASE_REQUIRED",
        "This backup is encrypted; enter its passphrase.",
      );
    }
    tar = await open(em, file, passphrase, opts);
  } else {
    tar = file;
  }
  let unpacked: Record<string, Uint8Array> | null = null;
  let ok = false;
  try {
    const { meta, files } = em.unpackArchive(board, tar);
    unpacked = files;
    const map = new Map<BackupFileName, Uint8Array>();
    for (const name of meta.files) {
      const data = files[name];
      if (data === undefined) {
        throw new BackupError("E_ARCHIVE", `The archive is missing ${name}.`);
      }
      map.set(name, data);
    }
    ok = true;
    return {
      meta,
      files: map,
      unencrypted: !encrypted,
      warning: encrypted ? null : PLAINTEXT_WARNING,
    };
  } catch (e) {
    if (e instanceof BackupError) throw e;
    if (isEmError(e)) throw new BackupError("E_ARCHIVE", e.message, { cause: e });
    throw e;
  } finally {
    if (encrypted) tar.fill(0);
    if (!ok && unpacked !== null) for (const f of Object.values(unpacked)) f.fill(0);
  }
}
