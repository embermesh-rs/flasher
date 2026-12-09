// Small helpers shared by the drivers (and the operations): error shapes, hashing, hex.
import { boardUi } from "../catalog/boards-ui";
import { DeviceError, type DeviceState } from "./types";

export function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** The `code` of an em-web error (a plain `{ code, message }` object), or null. */
export function emCode(e: unknown): string | null {
  return typeof e === "object" && e !== null && "code" in e && typeof e.code === "string"
    ? e.code
    : null;
}

/** The message of an Error or of an em-web `{ code, message }` object. */
export function messageOf(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null && "message" in e && typeof e.message === "string") {
    return e.message;
  }
  return String(e);
}

/** The name a person knows the board by ("RAK3401 + RAK13302 1 W"), not its id. */
export function boardLabel(board: string): string {
  return boardUi(board)?.name ?? board;
}

export function hex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** SHA-256 as 64 lowercase hex digits (WebCrypto). The ArrayBuffer-backed copy is zeroed after. */
export async function sha256Hex(b: Uint8Array): Promise<string> {
  const copy = b.slice();
  try {
    return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", copy)));
  } finally {
    copy.fill(0);
  }
}

/**
 * A DeviceError from a lower layer, restated with the driver's current device state. An error
 * that already says "interrupted" keeps it: the lower layer knows a write was cut short.
 */
export function restate(e: DeviceError, state: DeviceState): DeviceError {
  return e.state === state || e.state === "interrupted"
    ? e
    : new DeviceError(e.code, state, e.message, { cause: e });
}
