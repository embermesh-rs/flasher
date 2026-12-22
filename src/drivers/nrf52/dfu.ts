// nRF52 legacy serial DFU (the adafruit-nrfutil protocol: HCI framing over SLIP).
//
// Ported from the MeshCore web flasher, lib/dfu.js
//   https://github.com/meshcore-dev/flasher.meshcore.io  (commit 45a5257bf792b11a83f4c51c18d4f312addfb677)
//   Copyright (c) 2025 Rastislav Vysoky, MIT License; the licence text is kept in
//   THIRD_PARTY/meshcore-flasher-LICENSE.
// which itself adapts adafruit-nrfutil (BSD-3-Clause), nordicsemi/dfu/dfu_transport_serial.py,
// util.py and crc16.py. Changes from the port: typed, aborts between packets, ack checked against
// the packet's own sequence number, bounded per-packet retries, errors as DeviceError.
import { sleep, type PortIO } from "../../transport/serial";
import { DeviceError, type DeviceState, type RunCtx } from "../types";
import { crc16 } from "./dfupkg";
import { lowerFirst } from "./hints";

export const DFU_BAUD = 115200;

// Opcodes (the first LE32 word of a frame's payload).
const DFU_INIT_PACKET = 1;
const DFU_START_PACKET = 3;
const DFU_DATA_PACKET = 4;
const DFU_STOP_DATA_PACKET = 5;
/** A 4-byte SLIP frame that resets an overflowed OTAFIX receiver (see the resend in `dfuSend`). */
const REVIVE_FRAME = Uint8Array.of(0xc0, 0, 0, 0, 0, 0xc0);
/** Time for the bootloader's answer to the revive frame to arrive before it is dropped. */
const REVIVE_SETTLE_MS = 20;
// Update modes of START (adafruit-nrfutil 0.5.3.post16 nordicsemi/dfu/dfu_transport_serial.py,
// DFU_UPDATE_MODE_BL = 2 and DFU_UPDATE_MODE_APP = 4; the bootloader's dfu_types.h DFU_UPDATE_BL
// 0x02 and DFU_UPDATE_APP 0x04 in Adafruit_nRF52_Bootloader_OTAFIX lib/sdk11/.../bootloader_dfu).
export const DFU_UPDATE_MODE_BL = 2;
export const DFU_UPDATE_MODE_APP = 4;

const DFU_PACKET_MAX_SIZE = 512;
const FLASH_PAGE_SIZE = 4096;
const FRAMES_PER_PAGE = FLASH_PAGE_SIZE / DFU_PACKET_MAX_SIZE;

const SLIP_END = 0xc0;
const SLIP_ESC = 0xdb;
const SLIP_ESC_END = 0xdc;
const SLIP_ESC_ESC = 0xdd;

const HCI_PACKET_TYPE = 14;
const DATA_INTEGRITY_CHECK_PRESENT = 1;
const RELIABLE_PACKET = 1;

export interface DfuTiming {
  /** Wait for an ack to a DATA/STOP/INIT packet. adafruit-nrfutil ACK_PACKET_TIMEOUT: 1 s. */
  ackTimeoutMs: number;
  /** Wait for the ack to START (the bootloader may be busy). MeshCore read timeout: 5 s. */
  startAckTimeoutMs: number;
  /** Extra attempts after the first for one packet. */
  retries: number;
  /** Per-page erase time. adafruit-nrfutil FLASH_PAGE_ERASE_TIME (nRF52840 max): 89.7 ms. */
  pageEraseMs: number;
  /** Lower bound of the erase wait after START: 500 ms. */
  minEraseWaitMs: number;
  /** Per-page write time: 1024 words x 0.1 ms = 102.4 ms (FLASH_PAGE_WRITE_TIME). */
  pageWriteMs: number;
  /**
   * Pause before every data frame (and its resends). Adafruit-derived bootloaders (stock 0.4.x,
   * OTAFIX 0.9.x) ack a frame when it arrives, before it is written to flash, so an unpaced host
   * runs ahead of the flash writes; the SLIP receiver then overflows, the CDC callback stops
   * reading, TinyUSB stops arming the OUT endpoint, and the host write never completes. Bench
   * (lab RAK3401, stock 0.4.3, 39 KB package, 2026-12-09): unpaced, 2 of 5 transfers stalled; 30 ms,
   * 5 of 18 stalled and 3 more needed a resend, all in the first page; 60 ms, no stall in 12 (one
   * resend, recovered), and a 472 KB app image went through clean.
   */
  frameGapMs: number;
  /** Longest wait for one write to be taken by the device before giving up (DFU_TIMEOUT). */
  writeTimeoutMs: number;
}

export const DFU_TIMING: Readonly<DfuTiming> = {
  ackTimeoutMs: 1000,
  startAckTimeoutMs: 5000,
  retries: 3,
  pageEraseMs: 89.7,
  minEraseWaitMs: 500,
  pageWriteMs: (FLASH_PAGE_SIZE / 4) * 0.1,
  frameGapMs: 60,
  writeTimeoutMs: 5000,
};

// --- Framing -------------------------------------------------------------------------------

export function slipEncode(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (const b of data) {
    if (b === SLIP_END) out.push(SLIP_ESC, SLIP_ESC_END);
    else if (b === SLIP_ESC) out.push(SLIP_ESC, SLIP_ESC_ESC);
    else out.push(b);
  }
  return Uint8Array.from(out);
}

/** Undo SLIP escapes; null on an invalid escape sequence. Stray END bytes are dropped. */
export function slipDecode(data: Uint8Array): Uint8Array | null {
  const out: number[] = [];
  for (let i = 0; i < data.length; i++) {
    const b = data[i];
    if (b === SLIP_ESC) {
      i++;
      const n = data[i];
      if (n === SLIP_ESC_END) out.push(SLIP_END);
      else if (n === SLIP_ESC_ESC) out.push(SLIP_ESC);
      else return null;
    } else if (b !== SLIP_END && b !== undefined) {
      out.push(b);
    }
  }
  return Uint8Array.from(out);
}

/** The 4-byte HCI header: seq, ack=seq+1, DIP, reliable, type 14, 12-bit length, 2's-complement sum. */
export function hciHeader(seq: number, payloadLen: number): Uint8Array {
  const h = new Uint8Array(4);
  h[0] =
    seq | (((seq + 1) % 8) << 3) | (DATA_INTEGRITY_CHECK_PRESENT << 6) | (RELIABLE_PACKET << 7);
  h[1] = HCI_PACKET_TYPE | ((payloadLen & 0x000f) << 4);
  h[2] = (payloadLen & 0x0ff0) >> 4;
  h[3] = -(h[0] + h[1] + h[2]) & 0xff;
  return h;
}

/** A complete wire frame: C0 SLIP(header, payload, CRC16 LE) C0. */
export function hciFrame(seq: number, payload: Uint8Array): Uint8Array {
  const body = new Uint8Array(4 + payload.length + 2);
  body.set(hciHeader(seq, payload.length), 0);
  body.set(payload, 4);
  const crc = crc16(body.subarray(0, 4 + payload.length));
  body[4 + payload.length] = crc & 0xff;
  body[5 + payload.length] = crc >> 8;
  const enc = slipEncode(body);
  const out = new Uint8Array(enc.length + 2);
  out[0] = SLIP_END;
  out.set(enc, 1);
  out[out.length - 1] = SLIP_END;
  return out;
}

/** The ack number carried by a decoded ack frame, or null if it is not a valid ack. */
export function parseAck(decoded: Uint8Array): number | null {
  const [b0, b1, b2, b3] = decoded;
  if (
    decoded.length < 4 ||
    b0 === undefined ||
    b1 === undefined ||
    b2 === undefined ||
    b3 === undefined
  ) {
    return null;
  }
  if (((b0 + b1 + b2 + b3) & 0xff) !== 0) return null;
  if ((b1 & 0x0f) !== 0) return null; // type 0 is an ack
  return (b0 >> 3) & 0x07;
}

function le32(...v: number[]): Uint8Array {
  const out = new Uint8Array(4 * v.length);
  const dv = new DataView(out.buffer);
  v.forEach((x, i) => {
    dv.setUint32(4 * i, x, true);
  });
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// --- Receive side --------------------------------------------------------------------------

type AckResult = "ok" | "nack" | "timeout";

/** Splits the incoming byte stream into SLIP frames, keeping partial data between reads. */
class FrameReader {
  readonly #io: PortIO;
  readonly #frames: Uint8Array[] = [];
  #cur: number[] = [];

  constructor(io: PortIO) {
    this.#io = io;
  }

  #feed(chunk: Uint8Array): void {
    for (const b of chunk) {
      if (b === SLIP_END) {
        if (this.#cur.length > 0) this.#frames.push(Uint8Array.from(this.#cur));
        this.#cur = [];
      } else if (this.#cur.length < 64) {
        this.#cur.push(b); // acks are 4 bytes; longer is line noise, which fails the checks
      }
    }
  }

  /**
   * Drop every frame received so far, and whatever is already waiting on the port. Anything that
   * arrived before a frame is sent cannot be its ack: it is a late ack of an earlier frame, or the
   * bootloader's answer to the revive frame, and read as the ack of the next frame it would look
   * like a refusal (bench, stock 0.4.3: every packet after a resend was "refused" once).
   */
  async discard(): Promise<void> {
    this.#frames.length = 0;
    for (;;) {
      try {
        this.#feed(await this.#io.read({ timeoutMs: 1 }));
      } catch (e) {
        if (e instanceof DeviceError && e.code === "SERIAL_TIMEOUT") break;
        throw e;
      }
      this.#frames.length = 0;
    }
  }

  /** The next frame, or null if none arrives within timeoutMs. */
  async next(deadline: number): Promise<Uint8Array | null> {
    for (;;) {
      const f = this.#frames.shift();
      if (f) return f;
      const left = deadline - Date.now();
      if (left <= 0) return null;
      try {
        this.#feed(await this.#io.read({ timeoutMs: left }));
      } catch (e) {
        if (e instanceof DeviceError && e.code === "SERIAL_TIMEOUT") return null;
        throw e;
      }
    }
  }
}

async function waitAck(rd: FrameReader, seq: number, timeoutMs: number): Promise<AckResult> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const raw = await rd.next(deadline);
    if (raw === null) return "timeout";
    const dec = slipDecode(raw);
    const ack = dec === null ? null : parseAck(dec);
    if (ack === null) continue; // noise
    if (ack === (seq + 1) % 8) return "ok";
    if (ack === seq) return "nack"; // the bootloader still wants this packet
    // Any other number is a late ack of an earlier packet; keep waiting.
  }
}

// --- Sending -------------------------------------------------------------------------------

export interface DfuPackage {
  bin: Uint8Array;
  dat: Uint8Array;
  /** What the image is; default "application". */
  kind?: "application" | "bootloader";
}

/**
 * The START payload: opcode 3, the update mode, then the SoftDevice, bootloader and application
 * sizes, each LE32. adafruit-nrfutil `DfuTransportSerial.send_start_dfu` (int32 START, int32 mode,
 * then `DfuTransport.create_image_size_packet(sd, bl, app)`), and dfu.py `_dfu_send_image`, which
 * puts the image length in the slot of its kind (bootloader: 0, len, 0; application: 0, 0, len).
 * The bootloader reads it as `dfu_start_packet_t` {mode, sd_image_size, bl_image_size,
 * app_image_size}.
 */
export function startPayload(kind: "application" | "bootloader", size: number): Uint8Array {
  return kind === "bootloader"
    ? le32(DFU_START_PACKET, DFU_UPDATE_MODE_BL, 0, size, 0)
    : le32(DFU_START_PACKET, DFU_UPDATE_MODE_APP, 0, 0, size);
}

/** Erase wait after START: max(0.5 s, (size/4096 + 1) x page erase), as adafruit-nrfutil. */
export function eraseWaitMs(totalSize: number, t: DfuTiming = DFU_TIMING): number {
  return Math.max(t.minEraseWaitMs, (Math.floor(totalSize / FLASH_PAGE_SIZE) + 1) * t.pageEraseMs);
}

/**
 * About how long `dfuSend` takes for an image of `totalSize` bytes when every packet is acked at
 * once: the erase wait, the gap before each data frame, and the page writes.
 */
export function dfuDurationMs(totalSize: number, timing: Partial<DfuTiming> = {}): number {
  const t: DfuTiming = { ...DFU_TIMING, ...timing };
  const frames = Math.ceil(totalSize / DFU_PACKET_MAX_SIZE);
  const pages = Math.ceil(frames / FRAMES_PER_PAGE);
  return eraseWaitMs(totalSize, t) + frames * t.frameGapMs + pages * t.pageWriteMs;
}

/**
 * The message for a write the device never took: its USB receiver stopped. `started`: the
 * bootloader acked START, so it has begun erasing the app area.
 */
/** What to say instead of naming a reset press, for a board without a reset button. */
export interface NoResetHints {
  restart: string;
  enter: string;
}

function stalledMessage(started: boolean, noReset: NoResetHints | null): string {
  if (noReset !== null) {
    return `The bootloader's USB stopped responding ${started ? "during the update" : "as the update began"}. This board has no reset button. To restart it: ${lowerFirst(noReset.restart)}. Then run this step again. If its bootloader does not come back: ${lowerFirst(noReset.enter)}.`;
  }
  return started
    ? "The bootloader's USB stopped responding during the update. Double-press reset to restart the bootloader, then run this step again."
    : "The bootloader's USB stopped responding as the update began. If the app area was not changed yet, press reset once to return to the app; otherwise double-press reset to restart the bootloader. Then run this step again.";
}

/**
 * Send an application (or, with `pkg.kind` "bootloader", a bootloader) over legacy serial DFU. `io` must be open at 115200 baud on the
 * bootloader's port. The device state in a thrown DeviceError is "in-bootloader" until START is
 * first written, and "interrupted" from then on. Codes: DFU_TIMEOUT (no ack after the retries, or
 * a write the device did not take within `writeTimeoutMs`; the caller releases the port, which
 * `withPort` does without waiting for the stuck write), DFU_NACK (bootloader kept refusing the
 * packet), DFU_ABORTED (ctx.signal, checked between packets), DFU_PACKAGE (bad input); a
 * transport error keeps its own code. `noReset`: for a board without a reset button, how to
 * restart it and how to open its bootloader (the stall message says that, not a reset press).
 */
export async function dfuSend(
  io: PortIO,
  pkg: DfuPackage,
  ctx: RunCtx,
  timing: Partial<DfuTiming> = {},
  noReset: NoResetHints | null = null,
): Promise<void> {
  const t: DfuTiming = { ...DFU_TIMING, ...timing };
  let state: DeviceState = "in-bootloader";
  const fail = (code: string, msg: string, cause?: unknown): DeviceError =>
    new DeviceError(code, state, msg, cause === undefined ? undefined : { cause });
  const guard = async <T>(p: Promise<T>): Promise<T> => {
    try {
      return await p;
    } catch (e) {
      if (e instanceof DeviceError) {
        if (e.code === "SERIAL_ABORTED") throw fail("DFU_ABORTED", "Cancelled.", e);
        if (e.state === state) throw e;
        throw new DeviceError(e.code, state, e.message, { cause: e });
      }
      throw fail("DFU_IO", "Serial I/O failed during the update.", e);
    }
  };
  const checkAbort = (): void => {
    if (ctx.signal.aborted) throw fail("DFU_ABORTED", "Cancelled.");
  };
  const pause = (ms: number): Promise<void> => guard(sleep(ms, ctx.signal, state));
  /** io.write, bounded: a device whose USB stopped taking data never settles the write. */
  const write = async (data: Uint8Array): Promise<void> => {
    const w = io.write(data);
    // If the timer wins, the write may still settle later; that outcome is not wanted any more.
    w.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(fail("DFU_TIMEOUT", stalledMessage(started, noReset)));
      }, t.writeTimeoutMs);
    });
    try {
      await guard(Promise.race([w, timeout]));
    } finally {
      clearTimeout(timer);
    }
  };

  if (pkg.bin.length === 0) throw fail("DFU_PACKAGE", "The image is empty.");
  const kind = pkg.kind ?? "application";
  if (kind === "bootloader" && pkg.bin.length % 4 !== 0) {
    throw fail("DFU_PACKAGE", "A bootloader image must be whole 32-bit words.");
  }
  if (pkg.dat.length < 12) throw fail("DFU_PACKAGE", "The init packet is too short.");

  const rd = new FrameReader(io);
  let started = false; // START acked: the bootloader is erasing the app area
  let seq = 0; // HciPacket.sequence_number: incremented before use, so the first packet is 1

  const send = async (
    payload: Uint8Array,
    ackMs: number,
    what: string,
    gapMs = 0,
  ): Promise<void> => {
    seq = (seq + 1) % 8;
    const frame = hciFrame(seq, payload);
    let last: AckResult = "timeout";
    for (let attempt = 0; attempt <= t.retries; attempt++) {
      if (attempt > 0) {
        ctx.log("warn", `DFU: resending ${what} (${last === "nack" ? "refused" : "no ack"}).`);
      }
      // Before a resend, send one frame of 4 bytes. OTAFIX's SLIP receiver switches to a 5-byte
      // buffer after more than 600 bytes without a frame end (a glitch on the line), and then drops
      // every longer frame without an ack until a frame of at most 5 bytes arrives
      // (hci_transport.c HCI_SLIP_RX_OVERFLOW / RX_RDY). It reads as an ack and changes nothing,
      // but the bootloader may answer it, so that answer is dropped before the frame goes out.
      // Bench: lab RAK3401, OTAFIX 0.9.2 and stock 0.4.3, 2026-12-09.
      if (attempt > 0) {
        await write(REVIVE_FRAME);
        // The bootloader may answer the revive frame with an ack: let it arrive, then drop it.
        await pause(Math.max(gapMs, REVIVE_SETTLE_MS));
      } else if (gapMs > 0) {
        await pause(gapMs);
      }
      await guard(rd.discard());
      await write(frame);
      last = await guard(waitAck(rd, seq, ackMs));
      if (last === "ok") return;
    }
    throw last === "nack"
      ? fail("DFU_NACK", `The bootloader refused ${what} ${String(t.retries + 1)} times.`)
      : fail("DFU_TIMEOUT", `The bootloader did not acknowledge ${what}.`);
  };

  const total = pkg.bin.length;
  ctx.progress({ step: "Starting update", done: 0, total });
  checkAbort();
  state = "interrupted"; // from the first START byte the bootloader may erase the application
  await send(startPayload(kind, total), t.startAckTimeoutMs, "START");
  started = true;
  await pause(eraseWaitMs(total, t));

  checkAbort();
  await send(
    concat(le32(DFU_INIT_PACKET), pkg.dat, new Uint8Array(2)),
    t.startAckTimeoutMs,
    "the init packet",
  );

  let sent = 0;
  for (let off = 0, i = 0; off < total; off += DFU_PACKET_MAX_SIZE, i++) {
    checkAbort();
    const chunk = pkg.bin.subarray(off, off + DFU_PACKET_MAX_SIZE);
    await send(
      concat(le32(DFU_DATA_PACKET), chunk),
      t.ackTimeoutMs,
      `data packet ${String(i)}`,
      t.frameGapMs,
    );
    sent += chunk.length;
    if ((i + 1) % FRAMES_PER_PAGE === 0 || sent === total) {
      ctx.progress({ step: "Sending firmware", done: sent, total });
      await pause(t.pageWriteMs); // the bootloader writes the page, CPU blocked
    }
  }

  checkAbort();
  await send(le32(DFU_STOP_DATA_PACKET), t.startAckTimeoutMs, "STOP");
}
