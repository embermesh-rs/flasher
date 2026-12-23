// A simulated T-Deck for tests and for `update.html?demo=1`. It speaks the I1 byte layout through
// the `UpdateDevice` / `Link` interfaces, so it never touches Bluetooth or a real device.
//
// Its frames are built here with their own `DataView` code, not with `protocol.ts`, so a codec
// bug cannot hide behind a matching bug in the fake.
//
// Two modes:
//  - manual (tests): the simulator only records writes; the test pushes STATE and CHECK frames.
//  - auto (demo): it answers CHECK and BEGIN, accepts DATA through an 8 KiB ring, and walks the
//    states a real update goes through, on timers.
import type { InspectOta, OtaInspected } from "../wasm/ota-inspect";
import { TransportError, type Link, type Transport, type UpdateDevice } from "./transport";

export interface SimInfo {
  flags: number;
  refuse: number;
  flags2: number;
  attMtu: number;
  maxChunk: number;
  window: number;
  slotMax: number;
  unconfirmedS: number;
  board: string;
  role: string;
  version: string;
  pubkey: Uint8Array;
}

/** INFO flag bits, for building `SimInfo.flags`. */
export const F = {
  pinDefault: 0x01,
  bonded: 0x02,
  accepting: 0x04,
  hasKey: 0x08,
  unconfirmed: 0x10,
  bleLocked: 0x20,
  busy: 0x40,
  pinRestart: 0x80,
} as const;

export const HEALTHY_INFO: SimInfo = {
  flags: F.bonded | F.accepting | F.hasKey,
  refuse: 0,
  flags2: 1,
  attMtu: 247,
  maxChunk: 240,
  window: 8192,
  slotMax: 0x1b_c000,
  unconfirmedS: 0,
  board: "lilygo-tdeck",
  role: "companion",
  version: "1.19.0.2",
  pubkey: Uint8Array.from({ length: 32 }, (_, i) => i + 1),
};

function text16(s: string): Uint8Array {
  const out = new Uint8Array(16);
  out.set(new TextEncoder().encode(s).subarray(0, 16));
  return out;
}

export function infoFrame(i: SimInfo): Uint8Array {
  const out = new Uint8Array(100);
  const v = new DataView(out.buffer);
  v.setUint8(0, 1);
  v.setUint8(1, i.flags);
  v.setUint8(2, i.refuse);
  v.setUint8(3, i.flags2);
  v.setUint16(4, i.attMtu, true);
  v.setUint16(6, i.maxChunk, true);
  v.setUint32(8, i.window, true);
  v.setUint32(12, i.slotMax, true);
  v.setUint16(16, i.unconfirmedS, true);
  out.set(text16(i.board), 20);
  out.set(text16(i.role), 36);
  out.set(text16(i.version), 52);
  out.set(i.pubkey, 68);
  return out;
}

export const STATE_CODE = {
  idle: 0,
  checking: 1,
  receiving: 2,
  verifying: 3,
  await_decision: 4,
  activated: 5,
  failed: 6,
} as const;

export interface SimState {
  state: keyof typeof STATE_CODE;
  reason?: number;
  mine?: boolean;
  refused?: boolean;
  custom?: boolean;
  restarting?: boolean;
  busy?: boolean;
  session?: number;
  acked?: number;
  total?: number;
  /** 0xFFFF (none) by default. */
  left?: number;
}

export function stateFrame(s: SimState): Uint8Array {
  const out = new Uint8Array(20);
  const v = new DataView(out.buffer);
  v.setUint8(0, 1);
  v.setUint8(1, STATE_CODE[s.state]);
  v.setUint8(2, s.reason ?? 0);
  v.setUint8(
    3,
    (s.mine === true ? 1 : 0) |
      (s.refused === true ? 2 : 0) |
      (s.custom === true ? 4 : 0) |
      (s.restarting === true ? 8 : 0) |
      (s.busy === true ? 16 : 0),
  );
  v.setUint32(4, s.session ?? 0, true);
  v.setUint32(8, s.acked ?? 0, true);
  v.setUint32(12, s.total ?? 0, true);
  v.setUint16(16, s.left ?? 0xffff, true);
  return out;
}

export interface SimCheck {
  reason?: number;
  /** 0 signed, 1 foreign, 2 unsigned. */
  trust?: number;
  /** 1 newer, 0 same, 0xFF older, 0x80 unknown. */
  newer?: number;
  version?: string;
}

export function checkFrame(c: SimCheck): Uint8Array {
  const out = new Uint8Array(20);
  out[0] = 2;
  out[1] = c.reason ?? 0;
  out[2] = c.trust ?? 0;
  out[3] = c.newer ?? 1;
  out.set(text16(c.version ?? ""), 4);
  return out;
}

export type SimOp =
  | { op: "header_put"; offset: number; data: Uint8Array }
  | { op: "check"; fileLen: number }
  | { op: "begin"; fileLen: number }
  | { op: "cancel"; session: number }
  | { op: "unknown"; bytes: Uint8Array };

function decodeCtrl(b: Uint8Array): SimOp {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  switch (b[0]) {
    case 1:
      return { op: "header_put", offset: b[1] ?? 0, data: b.slice(2) };
    case 2:
      return { op: "check", fileLen: v.getUint32(1, true) };
    case 3:
      return { op: "begin", fileLen: v.getUint32(1, true) };
    case 4:
      return { op: "cancel", session: v.getUint32(1, true) };
    default:
      return { op: "unknown", bytes: b.slice() };
  }
}

export interface SimOptions {
  name?: string;
  info?: Partial<SimInfo>;
  /** The OTA service is missing (an old firmware, or not an EmberMesh device). */
  noService?: boolean;
  /** Answer CHECK and BEGIN, and run the whole update on timers. */
  auto?: boolean;
  /** In auto mode: how the update ends (default: confirm on the T-Deck). */
  ending?: "confirm" | "install" | "decline";
  /** Milliseconds per simulated step in auto mode. */
  stepMs?: number;
}

export class SimLink implements Link {
  #onStatus: ((b: Uint8Array) => void) | null = null;
  #down: (() => void) | null = null;
  closed = false;
  dropped = false;

  constructor(private readonly dev: SimDevice) {}

  readInfo(): Promise<Uint8Array> {
    return this.dev.guard(() => {
      if (this.dev.readInfoError !== null) throw this.dev.readInfoError;
      return infoFrame(this.dev.info);
    });
  }
  readStatus(): Promise<Uint8Array> {
    return this.dev.guard(() => this.dev.statusFrame.slice());
  }
  subscribe(onStatus: (bytes: Uint8Array) => void): Promise<void> {
    this.#onStatus = onStatus;
    return Promise.resolve();
  }
  writeCtrl(bytes: Uint8Array): Promise<void> {
    return this.dev.guard(() => {
      this.dev.onCtrl(bytes);
    });
  }
  writeData(bytes: Uint8Array): Promise<void> {
    return this.dev.guard(() => {
      this.dev.onData(bytes);
    });
  }
  onDisconnect(fn: () => void): void {
    this.#down = fn;
  }
  close(): void {
    this.closed = true;
    this.#down = null;
    this.#onStatus = null;
  }
  notify(bytes: Uint8Array): void {
    this.#onStatus?.(bytes.slice());
  }
  drop(): void {
    this.dropped = true;
    const fn = this.#down;
    this.#down = null;
    this.#onStatus = null;
    fn?.();
  }
}

export class SimDevice implements UpdateDevice {
  readonly name: string;
  info: SimInfo;
  link: SimLink | null = null;
  connects = 0;
  /** CTRL writes, decoded, in order. */
  readonly ops: SimOp[] = [];
  /** DATA writes: the offset and payload length. */
  readonly data: { offset: number; length: number }[] = [];
  statusFrame: Uint8Array = stateFrame({ state: "idle" });
  connectError: TransportError | null = null;
  readInfoError: TransportError | null = null;
  ctrlError: TransportError | null = null;
  /** Ordered log of every write ("ctrl:begin", "data"), to check ordering across both. */
  readonly log: string[] = [];

  /**
   * What this T-Deck found wrong with what the page sent, in the firmware's terms (see
   * fw-esp/src/pure/handheld_ota/ble.rs): a HEADER_PUT out of order, DATA before a session, a
   * chunk that is not full size (unless it is the image's last), out of order, over the image or
   * over the credit window, or an image that does not start like an ESP32-S3 app. Tests expect
   * none. In auto mode a bad DATA write fails the session and a BEGIN with an incomplete header,
   * or one that disagrees with the length, is refused, as on the device; a HEADER_PUT out of
   * order is only recorded (the device refuses that one write with ATT 0x81).
   */
  readonly violations: string[] = [];
  /** The image bytes received so far in this session (null before a BEGIN). */
  image: Uint8Array | null = null;

  readonly #opts: SimOptions;
  #header = new Uint8Array(160);
  #filled = 0;
  /** The session's image length: BEGIN's file_len less the 160-byte header. */
  #imgLen = 0;
  #prefixChecked = false;
  #dead = false;
  /** Counts `stop()`s: a verification that began before one does not go on after it. */
  #generation = 0;
  // Auto mode.
  #session = 0;
  #received = 0;
  #acked = 0;
  #total = 0;
  #custom = false;
  #draining = false;
  #timers: ReturnType<typeof setTimeout>[] = [];

  constructor(opts: SimOptions = {}) {
    this.#opts = opts;
    this.name = opts.name ?? "T-Deck";
    this.info = { ...HEALTHY_INFO, ...opts.info };
  }

  connect(): Promise<Link> {
    this.connects++;
    if (this.#opts.noService === true) {
      return Promise.reject(new TransportError("no_service", "no update service"));
    }
    if (this.connectError !== null) return Promise.reject(this.connectError);
    this.link = new SimLink(this);
    return Promise.resolve(this.link);
  }

  /** Run `fn` as a GATT operation: fails if the link is down, otherwise yields a microtask. */
  async guard<T>(fn: () => T): Promise<T> {
    await Promise.resolve();
    if (this.link === null || this.link.dropped) {
      throw new TransportError("disconnected", "link down");
    }
    return fn();
  }

  // ---- test controls ----

  push(s: SimState): void {
    // What the T-Deck says it has taken out of its ring is what frees credit.
    if (s.state === "receiving" && s.acked !== undefined)
      this.#acked = Math.max(this.#acked, s.acked);
    const f = stateFrame(s);
    this.statusFrame = f;
    this.link?.notify(f);
  }
  pushCheck(c: SimCheck): void {
    this.link?.notify(checkFrame(c));
  }
  drop(): void {
    this.link?.drop();
  }
  stop(): void {
    this.#generation++; // what waits on the digest sees that the session was ended
    for (const t of this.#timers) clearTimeout(t);
    this.#timers = [];
  }

  // ---- the device side of a write ----

  onCtrl(bytes: Uint8Array): void {
    if (this.ctrlError !== null) throw this.ctrlError;
    const op = decodeCtrl(bytes);
    this.ops.push(op);
    this.log.push(`ctrl:${op.op}`);
    if (op.op === "header_put") this.#headerPut(op.offset, op.data);
    else if (op.op === "begin") this.#beginModel(op.fileLen);
    if (this.#opts.auto !== true) return;
    if (op.op === "check") {
      this.#later(() => {
        this.pushCheck(this.#verdict());
      });
    } else if (op.op === "begin") {
      this.#later(() => {
        this.#begin(op.fileLen);
      });
    } else if (op.op === "cancel") {
      this.stop();
      this.push({
        state: "failed",
        reason: 9,
        mine: true,
        session: this.#session,
        total: this.#total,
      });
    }
  }

  onData(bytes: Uint8Array): void {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const offset = v.getUint32(0, true);
    this.data.push({ offset, length: bytes.length - 4 });
    this.log.push("data");
    this.#dataModel(offset, bytes.subarray(4));
    if (this.#opts.auto !== true || this.#dead) return;
    this.#drain();
  }

  // ---- the firmware's rules for what the page sends ----

  #headerPut(offset: number, data: Uint8Array): void {
    if (offset === 0) {
      this.#header = new Uint8Array(160);
      this.#filled = 0;
    }
    if (offset !== this.#filled || data.length < 1 || offset + data.length > 160) {
      this.violations.push(
        `HEADER_PUT at ${String(offset)} with the buffer filled to ${String(this.#filled)}`,
      );
      return;
    }
    this.#header.set(data, offset);
    this.#filled += data.length;
  }

  #beginModel(fileLen: number): void {
    this.#imgLen = Math.max(0, fileLen - 160);
    this.image = new Uint8Array(this.#imgLen);
    this.#received = 0;
    this.#acked = 0;
    this.#prefixChecked = false;
    this.#dead = false;
    if (fileLen < 161 || this.#filled !== 160) {
      this.violations.push(
        `BEGIN of ${String(fileLen)} bytes with the header filled to ${String(this.#filled)}`,
      );
    }
  }

  /** `acked` is what the T-Deck last told; the firmware's ring holds what is received and not taken. */
  #dataModel(offset: number, payload: Uint8Array): void {
    if (this.image === null) {
      this.violations.push("DATA with no session");
      return;
    }
    if (this.#dead) return;
    const len = payload.length;
    const full = this.info.maxChunk;
    const end = offset + len;
    let why = "";
    if (len < 1) why = "an empty chunk";
    else if (len > full || (len < full && end !== this.#imgLen)) {
      why = `a chunk of ${String(len)} bytes (a full chunk is ${String(full)}; only the image's last may be shorter)`;
    } else if (offset !== this.#received) {
      why = `a chunk at ${String(offset)}, expected ${String(this.#received)}`;
    } else if (end > this.#imgLen)
      why = `a chunk past the image (${String(end)} > ${String(this.#imgLen)})`;
    else if (this.#received - this.#acked + len > this.info.window)
      why = "a chunk over the credit window";
    if (why !== "") {
      this.violations.push(why);
      this.#fail(16); // protocol
      return;
    }
    this.image.set(payload, offset);
    this.#received += len;
    if (!this.#prefixChecked && this.#received >= 16) {
      this.#prefixChecked = true;
      const p = this.image;
      const chip = (p[12] ?? 0) | ((p[13] ?? 0) << 8);
      if (p[0] !== 0xe9 || chip !== 9) {
        this.violations.push("the image does not start like an ESP32-S3 app image");
        this.#fail(1); // header
      }
    }
  }

  #fail(reason: number): void {
    this.#dead = true;
    if (this.#opts.auto !== true) return;
    this.stop();
    this.push({
      state: "failed",
      reason,
      mine: true,
      session: this.#session,
      acked: this.#acked,
      total: this.#total,
    });
  }

  // ---- auto mode ----

  #later(fn: () => void, mult = 1): void {
    this.#timers.push(setTimeout(fn, (this.#opts.stepMs ?? 150) * mult));
  }

  #versionOf(): string {
    return new TextDecoder().decode(this.#header.subarray(44, 60)).replace(/\0.*$/s, "");
  }

  #verdict(): SimCheck {
    const flags = new DataView(this.#header.buffer).getUint16(10, true);
    // The device says the version bare, without the header's leading "v", and compares numbers.
    const theirs = this.#versionOf().replace(/^v/, "");
    const parts = (v: string): number[] => v.split(".").map((x) => Number.parseInt(x, 10) || 0);
    const cmp = (): number => {
      const a = parts(theirs);
      const b = parts(this.info.version.replace(/^v/, ""));
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const d = (a[i] ?? 0) - (b[i] ?? 0);
        if (d !== 0) return d;
      }
      return 0;
    };
    const newer = theirs === "" ? 0x80 : cmp() > 0 ? 1 : cmp() === 0 ? 0 : 0xff;
    return { trust: (flags & 1) !== 0 ? 2 : 0, newer, version: theirs };
  }

  #begin(fileLen: number): void {
    if (this.info.refuse !== 0) {
      this.push({ state: "failed", reason: this.info.refuse, mine: true, refused: true });
      return;
    }
    // The header says how long the image is: it must agree with BEGIN's file_len less the header.
    const declared = new DataView(this.#header.buffer).getUint32(60, true);
    if (declared !== fileLen - 160 || this.#filled !== 160) {
      this.push({ state: "failed", reason: 1, mine: true, refused: true });
      return;
    }
    const v = this.#verdict();
    this.#custom = v.trust !== 0 || v.newer !== 1;
    this.#session++;
    this.#received = 0;
    this.#acked = 0;
    this.#total = declared;
    this.push({ state: "receiving", mine: true, session: this.#session, total: this.#total });
  }

  /** The device flashes 2 KiB per step out of its ring and acknowledges it. */
  #drain(): void {
    if (this.#draining) return; // one flash loop, so the pace does not grow with the frame count
    this.#draining = true;
    this.#later(() => {
      this.#draining = false;
      if (this.#dead || this.#acked >= this.#received) return; // nothing to flash, or all done
      this.#acked = Math.min(this.#received, this.#acked + 2048);
      this.push({
        state: "receiving",
        mine: true,
        session: this.#session,
        acked: this.#acked,
        total: this.#total,
      });
      if (this.#acked >= this.#total) void this.#finish();
      else if (this.#acked < this.#received) this.#drain();
    }, 0.3);
  }

  async #finish(): Promise<void> {
    const s = this.#session;
    const t = this.#total;
    const generation = this.#generation;
    this.push({ state: "verifying", mine: true, session: s, acked: t, total: t });
    // The device compares the image's SHA-256 with the header's (offset 64) after reading it back.
    const got = new Uint8Array(
      await crypto.subtle.digest("SHA-256", (this.image ?? new Uint8Array(0)).slice()),
    );
    if (generation !== this.#generation) return; // cancelled (or failed) while the digest ran
    const want = this.#header.subarray(64, 96);
    if (got.length !== 32 || got.some((b, i) => b !== want[i])) {
      this.violations.push("the image's SHA-256 is not the header's");
      this.push({ state: "failed", reason: 6, mine: true, session: s, acked: t, total: t });
      return;
    }
    const end = this.#opts.ending ?? "confirm";
    this.#later(() => {
      if (!this.#custom) {
        this.push({ state: "activated", mine: true, session: s, acked: t, total: t });
        return;
      }
      this.push({
        state: "await_decision",
        mine: true,
        custom: true,
        session: s,
        acked: t,
        total: t,
        left: 120,
      });
      if (end === "confirm") return;
      this.#later(() => {
        if (end === "install")
          this.push({ state: "activated", mine: true, session: s, acked: t, total: t });
        else this.push({ state: "failed", reason: 11, mine: true, session: s, acked: t, total: t });
      }, 8);
    }, 3);
  }
}

export function simTransport(
  device: SimDevice | null,
  options: { on?: boolean | null } = {},
): Transport {
  return {
    availability: () => Promise.resolve(options.on ?? true),
    request: () => Promise.resolve(device),
  };
}

// ---- the demo's stand-in for em-web `inspectOta` ----

/**
 * Reads the header fields (layout from em-app `ota_image.rs`) without checking the hash or the
 * signature. Used only by the demo and tests; the real page uses em-web through `src/wasm/em.ts`.
 */
export const demoInspect: InspectOta = (pkg, board, role): OtaInspected => {
  const bad = (code: string): Error => Object.assign(new Error(code), { code });
  if (pkg.length < 160 || new TextDecoder().decode(pkg.subarray(0, 8)) !== "EMBEROTA") {
    throw bad("E_OTA_MAGIC");
  }
  const v = new DataView(pkg.buffer, pkg.byteOffset, pkg.byteLength);
  const text = (off: number): string =>
    new TextDecoder().decode(pkg.subarray(off, off + 16)).replace(/\0.*$/s, "");
  if (text(12) !== board) throw bad("E_OTA_BOARD");
  if (text(28) !== role) throw bad("E_OTA_ROLE");
  const sha = Array.from(pkg.subarray(64, 96), (b) => b.toString(16).padStart(2, "0")).join("");
  return {
    board: text(12),
    role: text(28),
    version: text(44),
    bodyOffset: 160,
    bodyLen: pkg.length - 160,
    sha256: sha,
    unsigned: (v.getUint16(10, true) & 1) !== 0,
  };
};
