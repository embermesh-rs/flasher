// Host side of the `maint` tool image's protocol (em-maint, protocol version 1).
//
// A port of the CLI client, embermesh-flasher xtask/src/backup/nrf52/maint.rs (`Client`) and the
// `sync_region` step of xtask/src/backup/nrf52/mod.rs. The frame codec and the INFO check are the
// Rust ones, through em-web (maintEncode, MaintReceiver, maint*Args, maintCheckInfo); only the
// retry policy lives here, and it follows the CLI's rules:
// - The device is untrusted input. Replies are matched on the sequence number; every wait has a
//   deadline; stale bytes are drained before a request, and a device that never stops sending
//   cannot hold the tool.
// - Requests that are safe to repeat (INFO, READ, SHA256) are tried again when there is no reply.
// - WRITE_SECTOR with no reply (or a Verify/Flash status) leaves the sector in an unknown state, so
//   it is written again, never assumed untouched, and after any trouble the sector's SHA-256 must
//   match before the write counts as done.
// - Sizes come from the host's layout only; nothing in a reply sizes anything.
// - SHA256 of the external flash waits at least 10 s (the device hashes before it answers).
//
// Payload bytes are never logged. Buffers this module owns (frames, sectors, payloads) are zeroed
// after use.
import type { MaintCmd, MaintRegion } from "../../wasm/types";
import type { PortIO } from "../../transport/serial";
import { DeviceError, type DeviceState } from "../types";

/** Command codes (em-maint `Cmd`). */
export const CMD = {
  info: 1,
  read: 2,
  writeSector: 3,
  sha256: 4,
  toBootloader: 5,
} as const satisfies Record<string, MaintCmd>;

/** Region codes (em-maint `Region`). */
export const REGION = { bond: 1, lfs: 2, ext: 3 } as const satisfies Record<string, MaintRegion>;

/** Status names by code (em-maint `Status`). */
const STATUS = ["Ok", "BadCmd", "BadArgs", "BadRegion", "Range", "Align", "Verify", "Flash"];
const STATUS_OK = 0;
const STATUS_VERIFY = 6;
const STATUS_FLASH = 7;

/** One erase sector, the unit of WRITE_SECTOR (em-maint SECTOR_LEN). */
export const SECTOR = 4096;
/** Most data bytes in one READ reply (em-maint MAX_DATA). */
export const MAX_DATA = 4096;
/** The protocol this host speaks (em-maint PROTOCOL_VERSION). */
export const PROTOCOL_VERSION = 1;
/** The maint image's CDC port ignores the rate; 115200 is what the CLI sets. */
export const MAINT_BAUD = 115200;

/** Most stale bytes read before a request, and the longest time spent reading them. */
const DRAIN_BYTES = 64 * 1024;
const DRAIN_MS = 100;

export interface MaintTimeouts {
  /** INFO, READ, and SHA256 of an internal region. */
  replyMs: number;
  /** WRITE_SECTOR: an erase, a program and a read-back. */
  writeMs: number;
  /** SHA256 of the external flash (more than 16 sectors). At least 10 s on a real device. */
  extShaMs: number;
  /** Tries for a request that got no reply. */
  tries: number;
  /** The line counts as idle after this long without a byte. */
  gapMs: number;
}

/** The CLI's limits for a real device (`Timeouts::DEVICE`). */
export const MAINT_TIMEOUTS: Readonly<MaintTimeouts> = {
  replyMs: 3000,
  writeMs: 6000,
  extShaMs: 20_000,
  tries: 3,
  gapMs: 60,
};

/** The receiver em-web exports (MaintReceiver). */
export interface MaintRx {
  push(b: Uint8Array): number;
  gap(): void;
  clear(): void;
  next(): { status: number; seq: number; payload: Uint8Array } | null;
  free?(): void;
}

/** The em-web maint codec functions this module calls. */
export interface MaintCodec {
  maintEncode(cmd: MaintCmd, seq: number, payload: Uint8Array): Uint8Array;
  maintReadArgs(r: MaintRegion, offset: number, len: number): Uint8Array;
  maintWriteArgs(r: MaintRegion, offset: number, sector: Uint8Array): Uint8Array;
  maintShaArgs(r: MaintRegion, offset: number, len: number): Uint8Array;
  MaintReceiver: new () => MaintRx;
}

type CallResult =
  | { ok: true; payload: Uint8Array }
  | { ok: false; why: "no-reply" }
  | { ok: false; why: "status"; status: number };

export function statusName(code: number): string {
  return STATUS[code] ?? `status ${String(code)}`;
}

export function regionName(r: MaintRegion): string {
  return r === REGION.bond ? "bond" : r === REGION.lfs ? "lfs" : "ext";
}

function hex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** SHA-256 as 64 lowercase hex digits (WebCrypto). */
export async function sha256Hex(b: Uint8Array): Promise<string> {
  // slice() gives WebCrypto an ArrayBuffer-backed copy; zero it after.
  const copy = b.slice();
  try {
    return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", copy)));
  } finally {
    copy.fill(0);
  }
}

function emCode(e: unknown): string | null {
  return typeof e === "object" && e !== null && "code" in e && typeof e.code === "string"
    ? e.code
    : null;
}

export interface MaintClientOptions {
  timeouts?: Partial<MaintTimeouts>;
  /** The device state carried by every DeviceError raised. Default "in-maint". */
  state?: DeviceState;
  /** Where retries are reported (never payload bytes). */
  log?: (level: "info" | "warn" | "error", text: string) => void;
}

/** A client of one maint device over an open port. */
export class MaintClient {
  readonly #io: PortIO;
  readonly #em: MaintCodec;
  readonly #rx: MaintRx;
  readonly #t: MaintTimeouts;
  readonly #state: DeviceState;
  readonly #log: (level: "info" | "warn" | "error", text: string) => void;
  #seq = 0;

  constructor(io: PortIO, em: MaintCodec, o: MaintClientOptions = {}) {
    this.#io = io;
    this.#em = em;
    this.#rx = new em.MaintReceiver();
    this.#t = { ...MAINT_TIMEOUTS, ...o.timeouts };
    this.#state = o.state ?? "in-maint";
    this.#log = o.log ?? (() => undefined);
  }

  /** Wipe and release the receiver. */
  dispose(): void {
    this.#rx.clear();
    this.#rx.free?.();
  }

  #err(code: string, message: string, cause?: unknown): DeviceError {
    return new DeviceError(code, this.#state, message, cause === undefined ? undefined : { cause });
  }

  /** A transport error, restated with this client's device state. */
  #link(e: unknown): DeviceError {
    if (e instanceof DeviceError) {
      return e.state === this.#state
        ? e
        : new DeviceError(e.code, this.#state, e.message, { cause: e });
    }
    return this.#err("MAINT_LINK", "Serial I/O with the maint tool failed.", e);
  }

  /** One read with a timeout: the bytes, or null when the line stayed quiet. */
  async #recv(ms: number): Promise<Uint8Array | null> {
    try {
      return await this.#io.read({ timeoutMs: Math.max(0, ms) });
    } catch (e) {
      if (e instanceof DeviceError && e.code === "SERIAL_TIMEOUT") return null;
      throw this.#link(e);
    }
  }

  /** Read and drop whatever is already waiting: it belongs to an earlier call. */
  async #drain(): Promise<void> {
    const end = Date.now() + DRAIN_MS;
    let drained = 0;
    for (;;) {
      const got = await this.#recv(0);
      if (got === null) return;
      drained += got.length;
      got.fill(0);
      if (drained > DRAIN_BYTES || Date.now() >= end) {
        throw this.#err("MAINT_FLOOD", "The maint tool keeps sending without being asked.");
      }
    }
  }

  /**
   * Send one request and wait for the reply with its sequence number. Frames with another
   * sequence number (late replies to earlier tries) and damaged frames are skipped.
   */
  async #callOnce(cmd: MaintCmd, payload: Uint8Array, waitMs: number): Promise<CallResult> {
    await this.#drain();
    this.#rx.clear();
    this.#seq = (this.#seq + 1) & 0xff;
    const seq = this.#seq;
    const frame = this.#em.maintEncode(cmd, seq, payload);
    try {
      await this.#io.write(frame);
    } catch (e) {
      throw this.#link(e);
    } finally {
      frame.fill(0); // the frame may hold a whole sector
    }
    const end = Date.now() + waitMs;
    for (;;) {
      const left = end - Date.now();
      if (left <= 0) return { ok: false, why: "no-reply" };
      const got = await this.#recv(Math.min(left, this.#t.gapMs));
      if (got === null) {
        this.#rx.gap(); // a quiet line ends the discarding that a bad frame began
        continue;
      }
      let rest = got;
      try {
        while (rest.length > 0) {
          const took = this.#rx.push(rest);
          rest = rest.subarray(took);
          let progressed = took > 0;
          for (;;) {
            let r: { status: number; seq: number; payload: Uint8Array } | null;
            try {
              r = this.#rx.next();
            } catch (e) {
              // An unknown status is a whole frame (skip it); any other error starts discarding.
              if (emCode(e) === "E_MAINT_UNKNOWN") {
                progressed = true;
                continue;
              }
              progressed = true;
              break;
            }
            if (r === null) break;
            progressed = true;
            if (r.seq === seq) {
              if (r.status === STATUS_OK) return { ok: true, payload: r.payload };
              r.payload.fill(0);
              return { ok: false, why: "status", status: r.status };
            }
            r.payload.fill(0);
          }
          if (!progressed) {
            this.#rx.clear();
            break;
          }
        }
      } finally {
        got.fill(0);
      }
    }
  }

  /** A request that is safe to repeat: tried again if there is no reply. */
  async #callIdempotent(
    cmd: MaintCmd,
    payload: Uint8Array,
    waitMs: number,
    what: string,
  ): Promise<Uint8Array> {
    const tries = Math.max(1, this.#t.tries);
    for (let i = 0; i < tries; i++) {
      if (i > 0) this.#log("warn", `maint: no reply to ${what}; asking again.`);
      const r = await this.#callOnce(cmd, payload, waitMs);
      if (r.ok) return r.payload;
      if (r.why === "status") {
        throw this.#err(
          "MAINT_STATUS",
          `${what}: the maint tool answered ${statusName(r.status)}.`,
        );
      }
    }
    throw this.#err("MAINT_NO_REPLY", `${what}: no reply from the maint tool.`);
  }

  /** INFO: the raw payload. Check it with em-web maintCheckInfo before trusting anything in it. */
  info(): Promise<Uint8Array> {
    return this.#callIdempotent(CMD.info, new Uint8Array(0), this.#t.replyMs, "INFO");
  }

  /** READ of `len` bytes (1 to 4096). */
  async read(region: MaintRegion, offset: number, len: number): Promise<Uint8Array> {
    const what = `READ ${regionName(region)} at 0x${offset.toString(16)}`;
    const p = await this.#callIdempotent(
      CMD.read,
      this.#em.maintReadArgs(region, offset, len),
      this.#t.replyMs,
      what,
    );
    if (p.length !== len) {
      const n = p.length;
      p.fill(0);
      throw this.#err(
        "MAINT_REPLY",
        `${what}: ${String(n)} bytes came back, ${String(len)} were asked for.`,
      );
    }
    return p;
  }

  /**
   * Read `len` bytes of a region in READ frames. `between` runs before each frame (abort checks)
   * and `progress` after it with the bytes done.
   */
  async readRegion(
    region: MaintRegion,
    len: number,
    hooks: { between?: () => void; progress?: (done: number) => void } = {},
  ): Promise<Uint8Array> {
    const out = new Uint8Array(len);
    try {
      for (let at = 0; at < len;) {
        hooks.between?.();
        const n = Math.min(len - at, MAX_DATA);
        const p = await this.read(region, at, n);
        out.set(p, at);
        p.fill(0);
        at += n;
        hooks.progress?.(at);
      }
    } catch (e) {
      out.fill(0);
      throw e;
    }
    return out;
  }

  /** SHA-256 of `len` bytes at `offset`, as 64 lowercase hex digits. */
  async sha(region: MaintRegion, offset: number, len: number): Promise<string> {
    // The device hashes before it answers: the external flash takes seconds.
    const wait =
      region === REGION.ext && len > SECTOR * 16
        ? Math.max(this.#t.extShaMs, this.#t.replyMs)
        : this.#t.replyMs;
    const what = `SHA256 ${regionName(region)}`;
    const p = await this.#callIdempotent(
      CMD.sha256,
      this.#em.maintShaArgs(region, offset, len),
      wait,
      what,
    );
    if (p.length !== 32) {
      throw this.#err(
        "MAINT_REPLY",
        `${what}: a digest of ${String(p.length)} bytes came back, want 32.`,
      );
    }
    return hex(p);
  }

  /**
   * Write one sector and make sure it holds `data`. With no reply the sector is in an unknown
   * state (erased, half programmed or done), so it is written again, never assumed untouched;
   * after any trouble the sector's SHA-256 must match before this returns.
   */
  async writeSector(region: MaintRegion, offset: number, data: Uint8Array): Promise<void> {
    if (data.length !== SECTOR) {
      throw this.#err("MAINT_ARGS", "A sector is 4096 bytes.");
    }
    const where = `${regionName(region)} sector 0x${offset.toString(16)}`;
    const payload = this.#em.maintWriteArgs(region, offset, data);
    let trouble: string | null = null;
    let done = false;
    try {
      const tries = Math.max(1, this.#t.tries);
      for (let i = 0; i < tries; i++) {
        const r = await this.#callOnce(CMD.writeSector, payload, this.#t.writeMs);
        if (r.ok) {
          r.payload.fill(0);
          done = true;
          break;
        }
        if (r.why === "no-reply") {
          trouble = "no reply";
        } else if (r.status === STATUS_VERIFY || r.status === STATUS_FLASH) {
          trouble = `the device answered ${statusName(r.status)}`;
        } else {
          throw this.#err(
            "MAINT_STATUS",
            `Write of ${where}: the maint tool answered ${statusName(r.status)}.`,
          );
        }
        this.#log("warn", `maint: write of ${where}: ${trouble}; writing it again.`);
      }
    } finally {
      payload.fill(0);
    }
    if (done && trouble === null) return;
    // Something went wrong on the way (or the tries ran out): the digest decides.
    const want = await sha256Hex(data);
    let got: string;
    try {
      got = await this.sha(region, offset, SECTOR);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      throw this.#err(
        "MAINT_WRITE_UNCONFIRMED",
        `${where}: could not confirm the write after ${trouble ?? "no reply"} (${why}).`,
        e,
      );
    }
    if (got !== want) {
      throw this.#err(
        "MAINT_VERIFY",
        `${where} does not hold the data after writing (${trouble ?? "no reply"}).`,
      );
    }
    this.#log("info", `maint: ${where} confirmed by SHA-256.`);
  }

  /** TO_BOOTLOADER. The device resets after its reply, so a missing reply is not an error. */
  async requestBootloader(): Promise<void> {
    let r: CallResult;
    try {
      r = await this.#callOnce(CMD.toBootloader, new Uint8Array(0), this.#t.replyMs);
    } catch (e) {
      if (e instanceof DeviceError && (e.code === "SERIAL_LOST" || e.code === "MAINT_LINK")) {
        return; // the port went away with the reset
      }
      throw e;
    }
    if (r.ok) {
      r.payload.fill(0);
      return;
    }
    if (r.why === "status") {
      throw this.#err(
        "MAINT_STATUS",
        `TO_BOOTLOADER: the maint tool answered ${statusName(r.status)}.`,
      );
    }
  }
}

export interface SyncHooks {
  /** Runs before each sector write (abort checks). */
  between?: () => void;
  /** After each sector written. */
  wrote?: (n: number) => void;
}

/**
 * Make a region equal `target`, writing only the sectors that differ from `current`, then compare
 * the SHA-256 of the whole region; if it differs, read the region and do one repair pass, then
 * compare again (xtask `sync_region`). Returns the sectors written and the sectors in the region.
 */
export async function syncRegion(
  c: MaintClient,
  region: MaintRegion,
  target: Uint8Array,
  current: Uint8Array,
  hooks: SyncHooks = {},
  state: DeviceState = "in-maint",
): Promise<{ written: number; sectors: number }> {
  const name = regionName(region);
  if (target.length !== current.length || target.length % SECTOR !== 0 || target.length === 0) {
    throw new DeviceError("MAINT_ARGS", state, `${name}: sizes do not fit the layout.`);
  }
  const len = target.length;
  const want = await sha256Hex(target);
  let written = 0;
  const pass = async (have: Uint8Array): Promise<void> => {
    for (let off = 0; off < len; off += SECTOR) {
      const t = target.subarray(off, off + SECTOR);
      const h = have.subarray(off, off + SECTOR);
      let same = true;
      for (let i = 0; i < SECTOR; i++) {
        if (t[i] !== h[i]) {
          same = false;
          break;
        }
      }
      if (same) continue;
      hooks.between?.();
      await c.writeSector(region, off, t);
      written++;
      hooks.wrote?.(written);
    }
  };
  await pass(current);
  if ((await c.sha(region, 0, len)) !== want) {
    // Something differs from what was assumed: look at the region itself, once.
    const now = await c.readRegion(region, len, { between: hooks.between });
    try {
      await pass(now);
    } finally {
      now.fill(0);
    }
    if ((await c.sha(region, 0, len)) !== want) {
      throw new DeviceError(
        "MAINT_VERIFY",
        state,
        `${name}: the region does not match the data after writing.`,
      );
    }
  }
  return { written, sectors: len / SECTOR };
}

/** The refusal text for a maint image that will not write (xtask `write_disabled_error`). */
export function writeDisabledText(wdtMs: number): string {
  return (
    `The maint tool refuses writes: a watchdog of ${String(wdtMs)} ms is already running and is ` +
    "too short to cover a flash erase. Power-cycle the board (unplug it and plug it back in) so it " +
    "starts without the watchdog; reads still work."
  );
}
