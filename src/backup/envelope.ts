// EMBK envelope (FLASHER-DESIGN.md, "Backup archive"). Header bytes 0..48 are the AES-GCM AAD.
// Key = Argon2id(NFC UTF-8 passphrase, salt, 32 bytes). Rules mirror em-backup's decoder.
import type { EnvelopeParams } from "../wasm/types";
import type { Kdf } from "./kdf-core";
import { defaultKdf } from "./kdf";

/** The slice of the injected em-web module this file needs. */
export interface EnvelopeCodec {
  envelopeHeader(p: EnvelopeParams): Uint8Array;
  envelopeParse(file: Uint8Array): EnvelopeParams & { ciphertextOffset: 48 };
}

export const HEADER_LEN = 48;
export const TAG_LEN = 16;
export const SALT_LEN = 16;
export const IV_LEN = 12;
export const MIN_PASSPHRASE_CODE_POINTS = 10;
export const MAX_FILE_BYTES = 96 * 1024 * 1024;
export const V1_M_KIB = 65536;
export const V1_T = 3;
export const V1_P = 1;
export const CAP_M_KIB = 262144;
export const CAP_T = 16;
export const CAP_P = 4;

export type BackupErrorCode =
  | "E_PASSPHRASE_SHORT"
  | "E_PASSPHRASE_MISMATCH"
  | "E_PASSPHRASE_REQUIRED"
  | "E_ENV_TOO_BIG"
  | "E_ENV_TRUNCATED"
  | "E_ENV_MAGIC"
  | "E_ENV_VERSION"
  | "E_ENV_KDF"
  | "E_ENV_RESERVED"
  | "E_ENV_PARAMS"
  | "E_KDF_FAILED"
  | "E_KDF_DECLINED"
  | "E_DECRYPT"
  | "E_ARCHIVE";

export class BackupError extends Error {
  code: BackupErrorCode;
  constructor(code: BackupErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BackupError";
    this.code = code;
  }
}

/** NFC-normalise and count code points (not UTF-16 units). */
export function normalizePassphrase(pass: string): string {
  return pass.normalize("NFC");
}
export function passphraseLength(pass: string): number {
  return Array.from(normalizePassphrase(pass)).length;
}

/** Check a new passphrase typed twice. Throws BackupError. */
export function checkNewPassphrase(first: string, second: string): void {
  if (normalizePassphrase(first) !== normalizePassphrase(second)) {
    throw new BackupError("E_PASSPHRASE_MISMATCH", "The two passphrases do not match.");
  }
  if (passphraseLength(first) < MIN_PASSPHRASE_CODE_POINTS) {
    throw new BackupError(
      "E_PASSPHRASE_SHORT",
      `The passphrase needs at least ${String(MIN_PASSPHRASE_CODE_POINTS)} characters.`,
    );
  }
}

/** Copy into a fresh ArrayBuffer-backed array (what WebCrypto's types require). */
function own(b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(b.length));
  out.set(b);
  return out;
}

/** Asked before a KDF run whose parameters exceed the v1 defaults. Resolve true to go ahead. */
export type ConfirmParams = (p: { mKib: number; t: number; p: number }) => Promise<boolean>;

export interface EnvelopeOptions {
  /** Argon2id runner. Default: a module Worker that is terminated after each run. */
  kdf?: Kdf;
  /** Asked when an opened file's header is costlier than v1. Without it such files are refused. */
  confirmParams?: ConfirmParams;
}

/** True when the parameters cost more than the v1 defaults (seal always writes the defaults). */
export function aboveDefaults(mKib: number, t: number, p: number): boolean {
  return mKib > V1_M_KIB || t > V1_T || p > V1_P;
}

/**
 * Argon2id -> AES-256-GCM CryptoKey. Argon2id runs in a worker, so the page stays responsive and
 * the worker's memory is released afterwards. Key bytes and password bytes are zeroed before return.
 */
export async function deriveKey(
  passphrase: string,
  salt: Uint8Array,
  mKib: number,
  t: number,
  p: number,
  usage: "encrypt" | "decrypt",
  kdf: Kdf = defaultKdf,
): Promise<CryptoKey> {
  const password = new TextEncoder().encode(normalizePassphrase(passphrase));
  let raw: Uint8Array | null = null;
  let copy: Uint8Array<ArrayBuffer> | null = null;
  try {
    try {
      raw = await kdf({ password, salt, mKib, t, p });
    } catch (e) {
      throw new BackupError("E_KDF_FAILED", "Key derivation failed (not enough memory?).", {
        cause: e,
      });
    }
    copy = own(raw);
    return await crypto.subtle.importKey("raw", copy, { name: "AES-GCM" }, false, [usage]);
  } finally {
    password.fill(0);
    raw?.fill(0);
    copy?.fill(0);
  }
}

/** Validate v1 policy on parameters (used by seal and open). */
function checkParams(mKib: number, t: number, p: number): void {
  if (t < 1 || p < 1) throw new BackupError("E_ENV_PARAMS", "Invalid KDF parameters (t, p).");
  if (mKib < 8 * p) throw new BackupError("E_ENV_PARAMS", "Invalid KDF parameters (m < 8p).");
  if (mKib < V1_M_KIB || t < V1_T) {
    throw new BackupError("E_ENV_PARAMS", "KDF parameters are below the v1 minimum.");
  }
  if (mKib > CAP_M_KIB || t > CAP_T || p > CAP_P) {
    throw new BackupError("E_ENV_PARAMS", "KDF parameters exceed the allowed maximum.");
  }
}

/**
 * Encrypt `plaintext` under `passphrase`. A fresh CSPRNG salt and IV are drawn on every call.
 * Enforces the passphrase minimum; the caller handles the typed-twice check.
 */
export async function seal(
  codec: EnvelopeCodec,
  plaintext: Uint8Array,
  passphrase: string,
  opts: EnvelopeOptions = {},
): Promise<Uint8Array> {
  if (passphraseLength(passphrase) < MIN_PASSPHRASE_CODE_POINTS) {
    throw new BackupError("E_PASSPHRASE_SHORT", "The passphrase is too short.");
  }
  checkParams(V1_M_KIB, V1_T, V1_P);
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LEN));
  const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
  const header = codec.envelopeHeader({ kdf: 1, mKib: V1_M_KIB, t: V1_T, p: V1_P, salt, iv });
  if (header.length !== HEADER_LEN) throw new Error("envelopeHeader returned a bad length");
  const key = await deriveKey(passphrase, salt, V1_M_KIB, V1_T, V1_P, "encrypt", opts.kdf);
  const input = own(plaintext); // WebCrypto wants its own buffer; zeroed below
  let ct: Uint8Array;
  try {
    ct = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: own(header), tagLength: 128 },
        key,
        input,
      ),
    );
  } finally {
    input.fill(0);
  }
  const out = new Uint8Array(HEADER_LEN + ct.length);
  out.set(header, 0);
  out.set(ct, HEADER_LEN);
  return out;
}

/** True when the bytes start with the EMBK magic. */
export function hasMagic(file: Uint8Array): boolean {
  return (
    file.length >= 4 && file[0] === 0x45 && file[1] === 0x4d && file[2] === 0x42 && file[3] === 0x4b
  );
}

/** Validate the header and ciphertext size without any KDF work. */
export function parseEnvelope(codec: EnvelopeCodec, file: Uint8Array): EnvelopeParams {
  if (file.length > MAX_FILE_BYTES) {
    throw new BackupError("E_ENV_TOO_BIG", "The backup file is too large.");
  }
  if (file.length < HEADER_LEN + TAG_LEN) {
    throw new BackupError("E_ENV_TRUNCATED", "The backup file is truncated.");
  }
  if (!hasMagic(file)) throw new BackupError("E_ENV_MAGIC", "Not an EmberMesh backup file.");
  if (file[4] !== 1) throw new BackupError("E_ENV_VERSION", "Unsupported backup version.");
  if (file[5] !== 1) throw new BackupError("E_ENV_KDF", "Unsupported key derivation.");
  if (file[6] !== 0 || file[7] !== 0) {
    throw new BackupError("E_ENV_RESERVED", "Reserved header bytes are not zero.");
  }
  const params = codec.envelopeParse(file);
  checkParams(params.mKib, params.t, params.p);
  return params;
}

/**
 * Decrypt a whole envelope. Returns the plaintext (a tar); nothing is parsed before the tag
 * verifies. A wrong passphrase and any tampering give the same E_DECRYPT error.
 */
export async function open(
  codec: EnvelopeCodec,
  file: Uint8Array,
  passphrase: string,
  opts: EnvelopeOptions = {},
): Promise<Uint8Array> {
  const params = parseEnvelope(codec, file);
  if (aboveDefaults(params.mKib, params.t, params.p)) {
    // The header is untrusted until the tag verifies, and can ask for 256 MiB and many passes.
    const ok =
      (await opts.confirmParams?.({ mKib: params.mKib, t: params.t, p: params.p })) ?? false;
    if (!ok) {
      throw new BackupError(
        "E_KDF_DECLINED",
        "This backup asks for more key-derivation work than usual, and it was not approved.",
      );
    }
  }
  const key = await deriveKey(
    passphrase,
    params.salt,
    params.mKib,
    params.t,
    params.p,
    "decrypt",
    opts.kdf,
  );
  try {
    const pt = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: own(file.subarray(36, 48)),
        additionalData: own(file.subarray(0, HEADER_LEN)),
        tagLength: 128,
      },
      key,
      own(file.subarray(HEADER_LEN)),
    );
    return new Uint8Array(pt);
  } catch (e) {
    throw new BackupError("E_DECRYPT", "Wrong passphrase, or the file is damaged.", { cause: e });
  }
}
