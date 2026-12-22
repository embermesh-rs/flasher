// The T-Deck Bluetooth update service, byte level (phase5-design.md, I1). A pure codec: no DOM, no
// Web Bluetooth, no timers. Little-endian throughout; text fields are 16 ASCII bytes, NUL-padded.
// Everything the device sends is untrusted text or numbers: parsers check lengths, sanitise text
// and normalise the redacted STATE, so callers never see a value the device was not allowed to send.

export const OTA_SERVICE = "e1f40001-6d2b-4c51-8f0e-3a9b7c5d2e10";
export const INFO_CHAR = "e1f40002-6d2b-4c51-8f0e-3a9b7c5d2e10";
export const CTRL_CHAR = "e1f40003-6d2b-4c51-8f0e-3a9b7c5d2e10";
export const DATA_CHAR = "e1f40004-6d2b-4c51-8f0e-3a9b7c5d2e10";
export const STATUS_CHAR = "e1f40005-6d2b-4c51-8f0e-3a9b7c5d2e10";
/** The Nordic UART service the T-Deck advertises; the chooser filters on it. */
export const NUS_SERVICE = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";

export const PROTO_VERSION = 1;
/** The `.ota` header: the first 160 bytes of the file. */
export const HEADER_LEN = 160;
export const INFO_LEN = 100;
export const STATUS_LEN = 20;
/** The board this page updates. */
export const TDECK_BOARD = "lilygo-tdeck";
/** Bytes of a DATA write before the payload: the u32 offset. */
export const DATA_PREFIX_LEN = 4;

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

/** INFO from a device that speaks another protocol version; the layout is not known. */
export class UnsupportedProtoError extends ProtocolError {
  constructor(readonly proto: number) {
    super(`unsupported update protocol version ${String(proto)}`);
    this.name = "UnsupportedProtoError";
  }
}

// ---- reasons ----

const REASON_NAMES = [
  "header",
  "board",
  "role",
  "too_large",
  "signature",
  "hash",
  "flash",
  "busy",
  "cancelled",
  "timeout",
  "declined",
  "unconfirmed",
  "pin_default",
  "locked",
  "not_bonded",
  "protocol",
  "link_lost",
  "other",
  "not_trusted",
  "pin_restart",
] as const;

export type ReasonName = (typeof REASON_NAMES)[number];

/** Reason code 1..20 to its name. 0 is "no reason" (null); a code the page does not know is "other". */
export function reasonName(code: number): ReasonName | null {
  if (code === 0) return null;
  return REASON_NAMES[code - 1] ?? "other";
}

// ---- text ----

/** Printable ASCII up to the first NUL; every other byte becomes "?". */
export function asciiText(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  const used = end < 0 ? bytes : bytes.subarray(0, end);
  let out = "";
  for (const b of used) out += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : "?";
  return out;
}

/**
 * Make a device- or file-supplied string safe to show: printable ASCII only, at most 40
 * characters, in curly quotes. Always set the result with `textContent`, never as HTML.
 */
export function q(s: string): string {
  return "“" + s.replace(/[^\x20-\x7e]/g, "?").slice(0, 40) + "”";
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// ---- INFO ----

export interface InfoFlags {
  /** The live (boot) passkey or the saved passkey is 123456. */
  pinDefault: boolean;
  /** A stored bond AND OTA-trusted. */
  bonded: boolean;
  accepting: boolean;
  hasKey: boolean;
  /** The running image is still on trial. */
  unconfirmed: boolean;
  bleLocked: boolean;
  busy: boolean;
  /** The saved passkey is not the default but the live one still is. */
  pinRestart: boolean;
}

export interface Info {
  proto: number;
  flags: InfoFlags;
  /** The reason a BEGIN would get now; 0 when it would not be refused. */
  refuse: number;
  /** The bond store holds this identity (it may still not be OTA-trusted). */
  bondStored: boolean;
  attMtu: number;
  /** The largest DATA payload. */
  maxChunk: number;
  /** Bytes the device will hold unacknowledged. */
  window: number;
  /** The largest accepted image, in bytes. */
  slotMax: number;
  unconfirmedS: number;
  board: string;
  role: string;
  version: string;
  /** All zero when the build has no key. */
  otaPubkey: Uint8Array;
}

/** Parse the 100-byte INFO record. Throws `UnsupportedProtoError` or `ProtocolError`. */
export function parseInfo(bytes: Uint8Array): Info {
  const proto = bytes[0];
  if (proto === undefined) throw new ProtocolError("INFO is empty");
  if (proto !== PROTO_VERSION) throw new UnsupportedProtoError(proto);
  if (bytes.length < INFO_LEN) {
    throw new ProtocolError(`INFO is ${String(bytes.length)} bytes, expected ${String(INFO_LEN)}`);
  }
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const f = v.getUint8(1);
  const info: Info = {
    proto,
    flags: {
      pinDefault: (f & 0x01) !== 0,
      bonded: (f & 0x02) !== 0,
      accepting: (f & 0x04) !== 0,
      hasKey: (f & 0x08) !== 0,
      unconfirmed: (f & 0x10) !== 0,
      bleLocked: (f & 0x20) !== 0,
      busy: (f & 0x40) !== 0,
      pinRestart: (f & 0x80) !== 0,
    },
    refuse: v.getUint8(2),
    bondStored: (v.getUint8(3) & 0x01) !== 0,
    attMtu: v.getUint16(4, true),
    maxChunk: v.getUint16(6, true),
    window: v.getUint32(8, true),
    slotMax: v.getUint32(12, true),
    unconfirmedS: v.getUint16(16, true),
    board: asciiText(bytes.subarray(20, 36)),
    role: asciiText(bytes.subarray(36, 52)),
    version: asciiText(bytes.subarray(52, 68)),
    otaPubkey: Uint8Array.from(bytes.subarray(68, 100)),
  };
  // The upload pump divides work by these; a device that sends zero would stall it for good.
  if (info.maxChunk < 1 || maxChunkFor(info.attMtu) < 1) {
    throw new ProtocolError("INFO max_chunk is zero");
  }
  if (info.window < info.maxChunk) throw new ProtocolError("INFO window is smaller than max_chunk");
  return info;
}

// ---- STATUS ----

export const STATE_NAMES = [
  "idle",
  "checking",
  "receiving",
  "verifying",
  "await_decision",
  "activated",
  "failed",
] as const;
export type StateName = (typeof STATE_NAMES)[number];

export interface StateStatus {
  kind: "state";
  state: StateName;
  /** Reason code (0 = none). Always 0 unless `mine`. */
  reason: number;
  mine: boolean;
  refused: boolean;
  custom: boolean;
  restarting: boolean;
  busy: boolean;
  session: number;
  acked: number;
  total: number;
  /** Seconds left to confirm; null when the device sent 0xFFFF or the state is redacted. */
  leftS: number | null;
  source: number;
}

export type Trust = "signed" | "foreign" | "unsigned";
export type Newer = "newer" | "same" | "older" | "unknown";

export interface CheckStatus {
  kind: "check";
  reason: number;
  trust: Trust;
  newer: Newer;
  version: string;
}

export type Status = StateStatus | CheckStatus;

const TRUSTS: readonly Trust[] = ["signed", "foreign", "unsigned"];

/**
 * Parse a STATUS notification or read. Throws `ProtocolError` when it is too short, has an unknown
 * kind, or an unknown state or trust code.
 *
 * Redaction: when `mine` is not set the device sends only `state` and `busy` for real, and this
 * parser zeroes `session`, `acked`, `total`, `source` and `reason`, clears `custom` and `restarting`, and drops `leftS` whatever the bytes say, so a caller cannot act on a value the redaction rule makes meaningless.
 */
export function parseStatus(bytes: Uint8Array): Status {
  if (bytes.length < STATUS_LEN) {
    throw new ProtocolError(
      `STATUS is ${String(bytes.length)} bytes, expected ${String(STATUS_LEN)}`,
    );
  }
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const kind = v.getUint8(0);
  if (kind === 1) {
    const state = STATE_NAMES[v.getUint8(1)];
    if (state === undefined) throw new ProtocolError(`unknown STATE ${String(v.getUint8(1))}`);
    const f = v.getUint8(3);
    const mine = (f & 0x01) !== 0;
    const refused = (f & 0x02) !== 0;
    const left = v.getUint16(16, true);
    return {
      kind: "state",
      state,
      reason: mine ? v.getUint8(2) : 0,
      mine,
      refused,
      custom: mine && (f & 0x04) !== 0,
      restarting: mine && (f & 0x08) !== 0,
      busy: (f & 0x10) !== 0,
      session: mine ? v.getUint32(4, true) : 0,
      acked: mine ? v.getUint32(8, true) : 0,
      total: mine ? v.getUint32(12, true) : 0,
      leftS: mine && left !== 0xffff ? left : null,
      source: mine ? v.getUint8(18) : 0,
    };
  }
  if (kind === 2) {
    const trust = TRUSTS[v.getUint8(2)];
    if (trust === undefined) throw new ProtocolError(`unknown trust ${String(v.getUint8(2))}`);
    const n = v.getUint8(3);
    return {
      kind: "check",
      reason: v.getUint8(1),
      trust,
      newer: n === 1 ? "newer" : n === 0 ? "same" : n === 0xff ? "older" : "unknown",
      version: asciiText(bytes.subarray(4, 20)),
    };
  }
  throw new ProtocolError(`unknown STATUS kind ${String(kind)}`);
}

// ---- CTRL and DATA ----

function u32(n: number, what: string): number {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff_ffff) {
    throw new RangeError(`${what} must be a 32-bit unsigned integer`);
  }
  return n;
}

function op32(op: number, n: number, what: string): Uint8Array {
  const out = new Uint8Array(5);
  out[0] = op;
  new DataView(out.buffer).setUint32(1, u32(n, what), true);
  return out;
}

/** `[01][off u8][data]`: `off < 160` and `1 <= len <= 160 - off`. */
export function encodeHeaderPut(offset: number, data: Uint8Array): Uint8Array {
  if (!Number.isInteger(offset) || offset < 0 || offset >= HEADER_LEN) {
    throw new RangeError("header offset must be 0..159");
  }
  if (data.length < 1 || data.length > HEADER_LEN - offset) {
    throw new RangeError("header data must be 1.." + String(HEADER_LEN - offset) + " bytes");
  }
  const out = new Uint8Array(2 + data.length);
  out[0] = 0x01;
  out[1] = offset;
  out.set(data, 2);
  return out;
}

/**
 * The HEADER_PUT frames for a whole header, in order, from offset 0 (which also zeroes the
 * device's buffer). `maxData` is the most header bytes one frame may carry.
 */
export function headerPuts(header: Uint8Array, maxData: number): Uint8Array[] {
  if (header.length !== HEADER_LEN) throw new RangeError("the header is 160 bytes");
  if (!Number.isInteger(maxData) || maxData < 1) throw new RangeError("maxData must be at least 1");
  const frames: Uint8Array[] = [];
  for (let off = 0; off < HEADER_LEN; off += maxData) {
    frames.push(encodeHeaderPut(off, header.subarray(off, Math.min(off + maxData, HEADER_LEN))));
  }
  return frames;
}

export function encodeCheck(fileLen: number): Uint8Array {
  return op32(0x02, fileLen, "file length");
}

export function encodeBegin(fileLen: number): Uint8Array {
  return op32(0x03, fileLen, "file length");
}

export function encodeCancel(session: number): Uint8Array {
  return op32(0x04, session, "session");
}

/**
 * `[offset u32][payload]`. `1 <= len <= maxChunk`. The device checks `offset + len` itself
 * (`checked_add`) and the golden vectors encode offset 0xFFFFFFFF, so this does not.
 */
export function encodeData(offset: number, payload: Uint8Array, maxChunk: number): Uint8Array {
  u32(offset, "offset");
  if (payload.length < 1 || payload.length > maxChunk) {
    throw new RangeError("a DATA payload is 1.." + String(maxChunk) + " bytes");
  }
  const out = new Uint8Array(DATA_PREFIX_LEN + payload.length);
  new DataView(out.buffer).setUint32(0, offset, true);
  out.set(payload, DATA_PREFIX_LEN);
  return out;
}

/** The largest DATA payload for an ATT MTU: min(mtu, 247) minus 3 bytes ATT and 4 bytes offset. */
export function maxChunkFor(attMtu: number): number {
  return Math.max(0, Math.min(attMtu, 247) - 7);
}

/** Bytes of header one CTRL write can carry: ATT payload (MTU - 3) minus the 2-byte op header. */
export function headerChunkFor(attMtu: number): number {
  return Math.max(1, Math.min(attMtu, 247) - 5);
}
