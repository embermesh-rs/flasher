// The state machine against a simulated T-Deck (src/bleupdate/sim.ts) in manual mode: the test
// plays the device by pushing STATE and CHECK frames.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BEGIN_TIMEOUT_MS,
  CHECK_GAP_MS,
  CHECK_TIMEOUT_MS,
  RECONNECT_ATTEMPTS,
  RECONNECT_PAUSE_MS,
  RECONNECT_STABLE_MS,
  RESTART_WAIT_MS,
  STALL_TIMEOUT_MS,
  UpdateMachine,
  type FileLike,
  type Snapshot,
} from "../../src/bleupdate/machine";
import {
  F,
  SimDevice,
  checkFrame,
  simTransport,
  type SimInfo,
  type SimOptions,
} from "../../src/bleupdate/sim";
import { TransportError } from "../../src/bleupdate/transport";
import { HEADER_LEN } from "../../src/bleupdate/protocol";
import type { InspectOta } from "../../src/wasm/ota-inspect";

const SHA = "a1b2c3d4".padEnd(64, "0");

const inspect: InspectOta = (pkg, board, role) => ({
  board,
  role,
  version: "v1.20.0.0",
  bodyOffset: 160,
  bodyLen: pkg.length - 160,
  sha256: SHA,
  unsigned: false,
});

/** The bytes of a file of `size` bytes: a 160-byte header, then an image that starts like an ESP32-S3 app. */
function fileBytes(size: number): Uint8Array<ArrayBuffer> {
  const bytes = Uint8Array.from({ length: size }, (_, i) => (i * 7 + 3) & 0xff);
  if (size >= HEADER_LEN + 16) {
    bytes[HEADER_LEN] = 0xe9;
    bytes[HEADER_LEN + 12] = 9;
    bytes[HEADER_LEN + 13] = 0;
  }
  return bytes;
}

function file(size: number): FileLike {
  const bytes = fileBytes(size);
  return { size, arrayBuffer: () => Promise.resolve(bytes.buffer.slice(0)) };
}

/** Let queued microtasks (the sim's writes resolve one microtask later) run. */
async function tick(): Promise<void> {
  for (let i = 0; i < 400; i++) await Promise.resolve();
}

interface Rig {
  dev: SimDevice;
  m: UpdateMachine;
  snaps: Snapshot[];
}

/** Every device a test made: afterEach demands the page broke none of the firmware's rules. */
const devices: SimDevice[] = [];

function rig(opts: SimOptions = {}, inspectFn: InspectOta = inspect): Rig {
  const dev = new SimDevice(opts);
  devices.push(dev);
  const m = new UpdateMachine({ transport: simTransport(dev), inspect: inspectFn });
  const snaps: Snapshot[] = [];
  m.subscribe((s) => snaps.push(s));
  return { dev, m, snaps };
}

async function connect(r: Rig): Promise<void> {
  await r.m.start();
  await r.m.choose();
  await tick();
}

/** Choose a file and answer CHECK as the T-Deck would. */
async function checked(
  r: Rig,
  size = 1000,
  check: { trust?: number; newer?: number; version?: string; reason?: number } = {},
): Promise<void> {
  const p = r.m.chooseFile(file(size));
  await tick();
  r.dev.pushCheck({ version: "v1.20.0.0", ...check });
  await p;
}

/** Answer a CHECK the machine is about to send (it spaces them by CHECK_GAP_MS). */
async function answerCheck(r: Rig, check: { trust?: number; reason?: number } = {}): Promise<void> {
  await vi.advanceTimersByTimeAsync(CHECK_GAP_MS);
  await tick();
  r.dev.pushCheck({ version: "v1.20.0.0", ...check });
  await tick();
}

async function begun(r: Rig, size = 1000, session = 1): Promise<void> {
  await checked(r, size);
  await r.m.upload();
  await tick();
  // The T-Deck counts the image: the file less its header.
  r.dev.push({ state: "receiving", mine: true, session, total: size - HEADER_LEN });
  await tick();
}

const withInfo = (info: Partial<SimInfo>): SimOptions => ({ info });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  for (const d of devices.splice(0)) expect(d.violations).toEqual([]);
});

describe("start and connect", () => {
  it("has an unsupported state when the browser has no Web Bluetooth", async () => {
    const m = new UpdateMachine({ transport: null, inspect });
    await m.start();
    expect(m.snapshot.phase).toBe("unsupported");
  });

  it("notes that Bluetooth is off, without blocking the chooser", async () => {
    const dev = new SimDevice();
    const m = new UpdateMachine({ transport: simTransport(dev, { on: false }), inspect });
    await m.start();
    expect(m.snapshot).toMatchObject({ phase: "idle", note: "bluetooth_off" });
  });

  it("stays idle, with no error, when the user closes the chooser", async () => {
    const m = new UpdateMachine({ transport: simTransport(null), inspect });
    await m.start();
    await m.choose();
    expect(m.snapshot).toMatchObject({ phase: "idle", note: null });
  });

  it("connects a healthy T-Deck: reads INFO, subscribes, then shows the facts", async () => {
    const r = rig({ name: "T-Deck 4F2A" });
    await connect(r);
    expect(r.snaps.map((s) => s.phase)).toEqual(
      expect.arrayContaining(["connecting", "pairing", "connected"]),
    );
    expect(r.m.snapshot).toMatchObject({ phase: "connected", deviceName: "T-Deck 4F2A" });
    expect(r.m.snapshot.info?.board).toBe("lilygo-tdeck");
    expect(r.dev.ops).toEqual([]); // nothing is written before the user picks a file
  });

  it("sanitises the device name", async () => {
    const r = rig({ name: "T‮Deck\n<b>" + "x".repeat(80) });
    await connect(r);
    expect(r.m.snapshot.deviceName).not.toMatch(/[^\x20-\x7e]/);
    expect(r.m.snapshot.deviceName.length).toBeLessThanOrEqual(40);
  });

  it("a device without the OTA service is 'not a T-Deck', and is disconnected", async () => {
    const r = rig({ name: "Headphones", noService: true });
    await connect(r);
    expect(r.m.snapshot).toMatchObject({
      phase: "wrong_device",
      wrong: { kind: "no_service", detail: "Headphones" },
    });
  });

  it("another EmberMesh board is refused and the link is closed", async () => {
    const r = rig(withInfo({ board: "xiao-esp32s3" }));
    await connect(r);
    expect(r.m.snapshot).toMatchObject({
      phase: "wrong_device",
      wrong: { kind: "board", detail: "xiao-esp32s3" },
    });
    expect(r.dev.link?.closed).toBe(true);
  });

  it("another protocol version is not guessed at", async () => {
    const r = rig();
    const read = r.dev.link;
    expect(read).toBeNull();
    const dev = r.dev;
    // A frame with proto 2.
    dev.info = { ...dev.info };
    const orig = dev.connect.bind(dev);
    dev.connect = async () => {
      const link = await orig();
      link.readInfo = () => Promise.resolve(Uint8Array.of(2, ...new Array<number>(99).fill(0)));
      return link;
    };
    await connect(r);
    expect(r.m.snapshot).toMatchObject({
      phase: "wrong_device",
      wrong: { kind: "proto", detail: "2" },
    });
  });

  it("a failed INFO read (pairing refused) goes back to idle with a pairing note", async () => {
    const r = rig();
    r.dev.readInfoError = new TransportError("failed", "auth");
    await connect(r);
    expect(r.m.snapshot).toMatchObject({ phase: "idle", note: "pair_failed" });
  });

  it("a connect failure goes back to idle with a note", async () => {
    const r = rig();
    r.dev.connectError = new TransportError("failed", "no");
    await connect(r);
    expect(r.m.snapshot).toMatchObject({ phase: "idle", note: "connect_failed" });
  });
});

describe("refusals from INFO (the page does not decide trust, it shows why)", () => {
  it.each([
    ["pin_default", { flags: F.pinDefault | F.accepting, refuse: 13, flags2: 0 }],
    ["pin_restart", { flags: F.pinRestart | F.bonded | F.accepting, refuse: 20 }],
    ["not_trusted", { flags: F.accepting, refuse: 19, flags2: 1 }],
    ["not_bonded", { flags: F.accepting, refuse: 15, flags2: 0 }],
    ["locked", { flags: F.bonded | F.bleLocked, refuse: 14 }],
    ["busy", { flags: F.bonded | F.busy, refuse: 8 }],
  ])("%s keeps the user out of the file step", async (reason, info) => {
    const r = rig(withInfo(info));
    await connect(r);
    expect(r.m.snapshot).toMatchObject({ phase: "blocked", blocked: reason });
    // Choosing a file does nothing.
    await r.m.chooseFile(file(1000));
    expect(r.dev.ops).toEqual([]);
    expect(r.m.snapshot.phase).toBe("blocked");
  });

  it("uses the flags when refuse is 0 but the flags say the PIN is the default", async () => {
    const r = rig(withInfo({ flags: F.pinDefault | F.bonded | F.accepting, refuse: 0 }));
    await connect(r);
    expect(r.m.snapshot.blocked).toBe("pin_default");
  });

  it("separates 'pair again' (stored bond, not trusted) from 'not paired' by flags2", async () => {
    const a = rig(withInfo({ flags: F.accepting, refuse: 0, flags2: 1 }));
    await connect(a);
    expect(a.m.snapshot.blocked).toBe("not_trusted");
    const b = rig(withInfo({ flags: F.accepting, refuse: 0, flags2: 0 }));
    await connect(b);
    expect(b.m.snapshot.blocked).toBe("not_bonded");
  });

  it("Check again re-reads INFO and continues once the cause is fixed", async () => {
    const r = rig(withInfo({ flags: F.pinDefault | F.accepting, refuse: 13, flags2: 0 }));
    await connect(r);
    expect(r.m.snapshot.phase).toBe("blocked");
    r.dev.info = { ...r.dev.info, flags: F.bonded | F.accepting | F.hasKey, refuse: 0, flags2: 1 };
    await r.m.recheck();
    expect(r.m.snapshot).toMatchObject({ phase: "connected", blocked: null });
  });
});

describe("choosing a file and CHECK", () => {
  it("sends the whole header from offset 0, then CHECK with the file length", async () => {
    const r = rig();
    await connect(r);
    await checked(r, 5000);
    const ops = r.dev.ops;
    const puts = ops.flatMap((o) => (o.op === "header_put" ? [o] : []));
    expect(puts[0]).toMatchObject({ offset: 0 });
    expect(puts.reduce((n, o) => n + o.data.length, 0)).toBe(160);
    expect(ops.at(-1)).toEqual({ op: "check", fileLen: 5000 });
    expect(r.m.snapshot.file).toMatchObject({
      kind: "ready",
      size: 5000,
      downgrade: false,
      needsConfirm: false,
    });
  });

  it("splits the header to fit a 23-byte MTU", async () => {
    const r = rig(withInfo({ attMtu: 23, maxChunk: 16 }));
    await connect(r);
    await checked(r);
    const puts = r.dev.ops.flatMap((o) => (o.op === "header_put" ? [o] : []));
    expect(puts.length).toBe(9);
    expect(Math.max(...puts.map((p) => p.data.length))).toBeLessThanOrEqual(18);
  });

  it.each([
    ["signed and newer", { trust: 0, newer: 1 }, false, false],
    ["unsigned and newer", { trust: 2, newer: 1 }, false, true],
    ["foreign key", { trust: 1, newer: 1 }, false, true],
    ["signed but the same version", { trust: 0, newer: 0 }, true, true],
    ["signed but older", { trust: 0, newer: 0xff }, true, true],
    ["unknown version counts as not newer", { trust: 0, newer: 0x80 }, true, true],
  ])("%s", async (_name, check, downgrade, needsConfirm) => {
    const r = rig();
    await connect(r);
    await checked(r, 1000, check);
    expect(r.m.snapshot.file).toMatchObject({ kind: "ready", downgrade, needsConfirm });
  });

  it("shows a CHECK refusal as a file error and keeps the connection", async () => {
    const r = rig();
    await connect(r);
    await checked(r, 1000, { reason: 2 });
    expect(r.m.snapshot).toMatchObject({
      phase: "connected",
      file: { kind: "refused", reason: "board" },
    });
  });

  it("a CHECK that says pin_default sends the user to the PIN card", async () => {
    const r = rig();
    await connect(r);
    await checked(r, 1000, { reason: 13 });
    expect(r.m.snapshot).toMatchObject({ phase: "blocked", blocked: "pin_default" });
  });

  it("rejects a bad file locally, before writing anything", async () => {
    const codes: [string, string][] = [
      ["E_OTA_MAGIC", "not_ota"],
      ["E_OTA_HASH", "damaged"],
      ["E_OTA_LENGTH", "damaged"],
      ["E_OTA_TOO_LARGE", "too_large"],
      ["E_OTA_BOARD", "wrong_board"],
      ["E_OTA_ROLE", "wrong_role"],
      ["E_OTA_UNAVAILABLE", "unavailable"],
      ["E_OTA_FORMAT", "not_ota"],
      ["E_OTA_NOT_APP", "not_ota"],
      // Not a code that says the file is bad: the page must not blame the file.
      ["E_SOMETHING_NEW", "unavailable"],
      ["", "unavailable"],
    ];
    for (const [code, problem] of codes) {
      const r = rig({}, () => {
        throw Object.assign(new Error(code), { code });
      });
      await connect(r);
      await r.m.chooseFile(file(1000));
      expect(r.m.snapshot.file).toEqual({ kind: "bad", problem });
      expect(r.dev.ops).toEqual([]);
    }
  });

  it("rejects a file that is too short or larger than slot_max without reading it", async () => {
    const r = rig(withInfo({ slotMax: 5000 }));
    await connect(r);
    await r.m.chooseFile(file(100));
    expect(r.m.snapshot.file).toEqual({ kind: "bad", problem: "not_ota" });
    await r.m.chooseFile(file(5000 + HEADER_LEN + 1)); // the image, not the header, must fit
    expect(r.m.snapshot.file).toEqual({ kind: "bad", problem: "too_large" });
    expect(r.dev.ops).toEqual([]);
  });

  it("rejects a file whose header length disagrees with its size", async () => {
    const r = rig({}, (pkg, board, role) => ({ ...inspect(pkg, board, role), bodyLen: 5 }));
    await connect(r);
    await r.m.chooseFile(file(1000));
    expect(r.m.snapshot.file).toEqual({ kind: "bad", problem: "damaged" });
  });

  it("never sends two CHECKs within a second", async () => {
    const r = rig();
    await connect(r);
    await checked(r, 1000);
    await r.m.chooseFile(null);
    const sentAt = Date.now();
    const p = r.m.chooseFile(file(2000));
    await tick();
    expect(r.dev.ops.filter((o) => o.op === "check")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    await tick();
    expect(r.dev.ops.filter((o) => o.op === "check")).toHaveLength(2);
    expect(Date.now() - sentAt).toBeGreaterThanOrEqual(1000);
    r.dev.pushCheck({ version: "v1.20.0.0" });
    await p;
    expect(r.m.snapshot.file.kind).toBe("ready");
  });

  it("a refused CHECK write re-reads INFO and shows the blocker", async () => {
    const r = rig();
    await connect(r);
    r.dev.ctrlError = new TransportError("failed", "ATT 0x84");
    r.dev.info = { ...r.dev.info, refuse: 13, flags: F.pinDefault | F.accepting, flags2: 0 };
    await r.m.chooseFile(file(1000));
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "blocked", blocked: "pin_default" });
  });

  it("a refused CHECK write with no blocker is retried once after a second", async () => {
    const r = rig();
    await connect(r);
    r.dev.ctrlError = new TransportError("failed", "ATT 0x84");
    const p = r.m.chooseFile(file(1000));
    await tick();
    r.dev.ctrlError = null;
    await vi.advanceTimersByTimeAsync(1001);
    await tick();
    r.dev.pushCheck({ version: "v1.20.0.0" });
    await p;
    expect(r.m.snapshot.file.kind).toBe("ready");
    expect(r.dev.ops.filter((o) => o.op === "check")).toHaveLength(1);
  });

  it("a CHECK write that keeps failing ends as 'did not answer', after one retry", async () => {
    const r = rig();
    await connect(r);
    r.dev.ctrlError = new TransportError("failed", "ATT 0x84");
    const p = r.m.chooseFile(file(1000));
    await tick();
    await vi.advanceTimersByTimeAsync(1001);
    await p;
    expect(r.m.snapshot.file).toEqual({ kind: "bad", problem: "no_answer" });
  });

  it("gives up if the T-Deck never answers CHECK", async () => {
    const r = rig();
    await connect(r);
    const p = r.m.chooseFile(file(1000));
    await tick();
    await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS + 1);
    await p;
    expect(r.m.snapshot.file).toEqual({ kind: "bad", problem: "no_answer" });
  });

  it("does nothing before a T-Deck is connected", async () => {
    const r = rig();
    await r.m.chooseFile(file(1000));
    expect(r.m.snapshot.file.kind).toBe("none");
  });
});

describe("upload: header, BEGIN, credit-paced DATA", () => {
  it("writes the header and BEGIN, and no DATA until the T-Deck says receiving", async () => {
    const r = rig();
    await connect(r);
    await checked(r, 3000);
    r.dev.ops.length = 0;
    await r.m.upload();
    await tick();
    expect(r.dev.ops.at(-1)).toEqual({ op: "begin", fileLen: 3000 });
    expect(r.dev.ops[0]).toMatchObject({ op: "header_put", offset: 0 });
    expect(r.dev.data).toEqual([]);
    expect(r.m.snapshot.phase).toBe("uploading");
    r.dev.push({ state: "checking", mine: true, session: 1, total: 3000 });
    await tick();
    expect(r.dev.data).toEqual([]);
    r.dev.push({ state: "receiving", mine: true, session: 1, total: 3000 });
    await tick();
    expect(r.dev.data.length).toBeGreaterThan(0);
  });

  it("never has more than `window` bytes unacknowledged, and sends every byte once, in order", async () => {
    const FILE = 30_000;
    const SIZE = FILE - HEADER_LEN; // the image
    const r = rig(withInfo({ window: 8192, maxChunk: 240 }));
    await connect(r);
    await begun(r, FILE);
    let acked = 0;
    for (let guard = 0; guard < 200; guard++) {
      const sent = r.dev.data.reduce((n, d) => n + d.length, 0);
      expect(sent - acked).toBeLessThanOrEqual(8192);
      if (acked >= SIZE) break;
      // The T-Deck flashes 2 KiB out of its ring and acknowledges it.
      acked = Math.min(sent, acked + 2048, SIZE);
      r.dev.push({ state: "receiving", mine: true, session: 1, acked, total: SIZE });
      await tick();
    }
    let at = 0;
    for (const d of r.dev.data) {
      expect(d.offset).toBe(at);
      expect(d.length).toBeLessThanOrEqual(240);
      at += d.length;
    }
    expect(at).toBe(SIZE);
    expect(r.m.snapshot.progress).toMatchObject({ acked: SIZE, percent: 100 });
  });

  it("uses the per-link window: 768 bytes at MTU 23, full 16-byte chunks except the last", async () => {
    const FILE = 5000;
    const SIZE = FILE - HEADER_LEN; // the image
    const r = rig(withInfo({ attMtu: 23, maxChunk: 16, window: 768 }));
    await connect(r);
    await begun(r, FILE);
    let acked = 0;
    for (let guard = 0; guard < 2000 && acked < SIZE; guard++) {
      const sent = r.dev.data.reduce((n, d) => n + d.length, 0);
      expect(sent - acked).toBeLessThanOrEqual(768);
      acked = Math.min(sent, acked + 256, SIZE);
      r.dev.push({ state: "receiving", mine: true, session: 1, acked, total: SIZE });
      await tick();
    }
    const sizes = r.dev.data.map((d) => d.length);
    expect(sizes.slice(0, -1).every((n) => n === 16)).toBe(true);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(SIZE);
  });

  it("sends the image only: offset 0 is the first byte after the header", async () => {
    const FILE = 3000;
    const r = rig();
    await connect(r);
    await begun(r, FILE);
    let acked = 0;
    for (let guard = 0; guard < 100 && acked < FILE - HEADER_LEN; guard++) {
      acked = Math.min(
        r.dev.data.reduce((n, d) => n + d.length, 0),
        acked + 2048,
      );
      r.dev.push({ state: "receiving", mine: true, session: 1, acked, total: FILE - HEADER_LEN });
      await tick();
    }
    expect(r.dev.data[0]).toMatchObject({ offset: 0 });
    expect(r.dev.image).toEqual(fileBytes(FILE).subarray(HEADER_LEN));
    expect(r.dev.image?.[0]).toBe(0xe9);
    expect(r.m.snapshot.progress).toMatchObject({
      acked: FILE - HEADER_LEN,
      total: FILE - HEADER_LEN,
    });
    expect(r.dev.ops.at(-1)).toEqual({ op: "begin", fileLen: FILE }); // BEGIN keeps the whole file's length
  });

  it("takes chunk size and window from an INFO read at BEGIN, as the MTU can grow after the first", async () => {
    const r = rig(withInfo({ attMtu: 23, maxChunk: 16, window: 768 }));
    await connect(r);
    await checked(r, 3000);
    // The link's MTU grew after the page first read INFO.
    r.dev.info = { ...r.dev.info, attMtu: 247, maxChunk: 240, window: 8192 };
    await r.m.upload();
    await tick();
    r.dev.push({ state: "receiving", mine: true, session: 1, total: 3000 - HEADER_LEN });
    await tick();
    expect(r.dev.data[0]?.length).toBe(240);
    // Before any acknowledgment the whole image (2840 bytes) is out: the grown window (8192) was
    // used, not the old one (768, which allows three chunks).
    expect(r.dev.data.reduce((n, d) => n + d.length, 0)).toBe(3000 - HEADER_LEN);
    expect(r.dev.violations).toEqual([]);
  });

  it("re-sends the same header bytes between CHECK and BEGIN", async () => {
    const r = rig();
    await connect(r);
    await checked(r, 3000);
    const headerOf = (from: number): string =>
      r.dev.ops
        .slice(from)
        .flatMap((o) => (o.op === "header_put" ? [...o.data] : []))
        .join(",");
    const checkAt = r.dev.ops.findIndex((o) => o.op === "check");
    const first = headerOf(0);
    await r.m.upload();
    await tick();
    expect(headerOf(checkAt + 1)).toBe(first);
  });

  it("stops at the window when the T-Deck acknowledges nothing", async () => {
    const r = rig(withInfo({ window: 8192, maxChunk: 240 }));
    await connect(r);
    await begun(r, 50_000);
    await tick();
    const sent = r.dev.data.reduce((n, d) => n + d.length, 0);
    expect(sent).toBeLessThanOrEqual(8192);
    expect(sent).toBeGreaterThan(8192 - 240);
    await tick();
    expect(r.dev.data.reduce((n, d) => n + d.length, 0)).toBe(sent);
  });

  it("uses the T-Deck's own max_chunk", async () => {
    const r = rig(withInfo({ attMtu: 23, maxChunk: 16 }));
    await connect(r);
    await begun(r, 500);
    expect(Math.max(...r.dev.data.map((d) => d.length))).toBe(16);
  });

  it("ignores a receiving STATE left over from the previous session", async () => {
    const r = rig();
    r.dev.statusFrame = Uint8Array.from([
      1, 6, 9, 1, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0,
    ]); // failed, mine, session 5
    await connect(r);
    await checked(r, 2000);
    await r.m.upload();
    await tick();
    // Old news with the old session id: not our answer.
    r.dev.push({ state: "failed", reason: 6, mine: true, session: 5, total: 2000 });
    await tick();
    expect(r.m.snapshot.phase).toBe("uploading");
    r.dev.push({ state: "receiving", mine: true, session: 6, total: 2000 });
    await tick();
    expect(r.m.snapshot.phase).toBe("uploading");
    expect(r.dev.data.length).toBeGreaterThan(0);
  });

  it("ignores a STATE for a different session while uploading", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 2000, 3);
    r.dev.push({ state: "failed", reason: 6, mine: true, session: 99 });
    await tick();
    expect(r.m.snapshot.phase).toBe("uploading");
  });

  it("does not upload without a checked file", async () => {
    const r = rig();
    await connect(r);
    await r.m.upload();
    expect(r.dev.ops).toEqual([]);
    expect(r.m.snapshot.phase).toBe("connected");
  });

  it("fails if the T-Deck never answers BEGIN", async () => {
    const r = rig();
    await connect(r);
    await checked(r);
    await r.m.upload();
    await vi.advanceTimersByTimeAsync(BEGIN_TIMEOUT_MS + 1);
    expect(r.m.snapshot).toMatchObject({
      phase: "failed",
      failure: { kind: "local", local: "no_answer" },
    });
  });

  it("fails if STATE stops arriving while receiving", async () => {
    const r = rig();
    await connect(r);
    await begun(r);
    await vi.advanceTimersByTimeAsync(STALL_TIMEOUT_MS + 1);
    expect(r.m.snapshot).toMatchObject({
      phase: "failed",
      failure: { kind: "local", local: "stalled" },
    });
  });

  it("a CTRL write that fails (not a disconnect) fails the upload without claiming an install", async () => {
    const r = rig();
    await connect(r);
    await checked(r);
    r.dev.ctrlError = new TransportError("failed", "ATT 0x84");
    await r.m.upload();
    expect(r.m.snapshot).toMatchObject({
      phase: "failed",
      failure: { kind: "local", local: "write_failed" },
    });
  });
});

describe("refusals at BEGIN", () => {
  it.each([
    ["pin_default", 13],
    ["pin_restart", 20],
    ["not_trusted", 19],
    ["not_bonded", 15],
    ["locked", 14],
  ])("%s goes to the card that says how to fix it", async (reason, code) => {
    const r = rig();
    await connect(r);
    await checked(r);
    await r.m.upload();
    await tick();
    r.dev.push({ state: "failed", reason: code, mine: true, refused: true });
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "blocked", blocked: reason });
    expect(r.dev.data).toEqual([]);
  });

  it("a refusal from the T-Deck is mine and refused, with the real reason", async () => {
    const r = rig();
    await connect(r);
    await checked(r);
    await r.m.upload();
    await tick();
    r.dev.push({ state: "idle", reason: 19, mine: true, refused: true });
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "blocked", blocked: "not_trusted" });
    expect(r.dev.data).toEqual([]);
  });

  it("busy is a failure with its own text, and no DATA is sent", async () => {
    const r = rig();
    await connect(r);
    await checked(r);
    await r.m.upload();
    await tick();
    r.dev.push({ state: "failed", reason: 8, mine: true, refused: true });
    await tick();
    expect(r.m.snapshot).toMatchObject({
      phase: "failed",
      failure: { kind: "reason", reason: "busy" },
    });
    expect(r.dev.data).toEqual([]);
  });

  it("a redacted refusal (reason 0) is explained by re-reading INFO", async () => {
    const r = rig();
    await connect(r);
    await checked(r);
    await r.m.upload();
    await tick();
    r.dev.info = { ...r.dev.info, refuse: 14, flags: F.bonded | F.bleLocked };
    r.dev.push({ state: "failed", reason: 0, mine: false, refused: true });
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "blocked", blocked: "locked" });
  });

  it("a redacted refusal with no other explanation says 'failed' and nothing more", async () => {
    const r = rig();
    await connect(r);
    await checked(r);
    await r.m.upload();
    await tick();
    r.dev.push({ state: "failed", reason: 0, mine: false, refused: true });
    await tick();
    expect(r.m.snapshot).toMatchObject({
      phase: "failed",
      failure: { kind: "reason", reason: "other" },
    });
  });

  it("a failure reported mid-upload ends the upload and stops DATA", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 50_000);
    const before = r.dev.data.length;
    r.dev.push({ state: "failed", reason: 7, mine: true, session: 1, acked: 100, total: 50_000 });
    await tick();
    expect(r.m.snapshot).toMatchObject({
      phase: "failed",
      failure: { kind: "reason", reason: "flash" },
    });
    r.dev.push({ state: "receiving", mine: true, session: 1, acked: 8000, total: 50_000 });
    await tick();
    expect(r.dev.data.length).toBe(before);
  });
});

describe("redacted STATE", () => {
  it("is not shown as progress, and does not start or advance an upload", async () => {
    const r = rig();
    await connect(r);
    await checked(r, 4000);
    await r.m.upload();
    await tick();
    // Someone else's upload: only state and busy are real.
    r.dev.push({ state: "receiving", busy: true });
    await tick();
    expect(r.m.snapshot.progress).toMatchObject({ acked: 0, percent: 0 });
    expect(r.dev.data).toEqual([]);
    expect(r.m.snapshot.phase).toBe("uploading");
  });

  it("while our upload runs, a redacted STATE is an unexplained loss, not 0%", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 40_000);
    r.dev.push({ state: "receiving", mine: true, session: 1, acked: 4096, total: 40_000 });
    await tick();
    expect(r.m.snapshot.progress?.percent).toBe(10);
    r.dev.push({ state: "idle", busy: false });
    await tick();
    expect(r.m.snapshot).toMatchObject({
      phase: "failed",
      failure: { kind: "local", local: "lost_session" },
    });
  });

  it("is ignored when idle on the connect screen", async () => {
    const r = rig();
    await connect(r);
    r.dev.push({ state: "receiving", busy: true });
    await tick();
    expect(r.m.snapshot.phase).toBe("connected");
  });

  it("garbage in the redacted fields (the parser zeroes them) cannot move progress", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 40_000);
    // mine is unset but session, acked and total carry values: they must not be believed.
    r.dev.push({ state: "receiving", mine: false, session: 1, acked: 39_000, total: 40_000 });
    await tick();
    expect(r.m.snapshot.progress?.acked ?? 0).toBe(0);
  });
});

describe("await_decision", () => {
  async function toDecision(r: Rig, left = 120): Promise<void> {
    await begun(r, 1000);
    r.dev.push({ state: "verifying", mine: true, session: 1, acked: 1000, total: 1000 });
    await tick();
    r.dev.push({
      state: "await_decision",
      mine: true,
      custom: true,
      session: 1,
      acked: 1000,
      total: 1000,
      left,
    });
    await tick();
  }

  it("has no Cancel: canCancel is false and cancel() sends nothing", async () => {
    const r = rig();
    await connect(r);
    await toDecision(r);
    expect(r.m.snapshot).toMatchObject({
      phase: "await_decision",
      canCancel: false,
      custom: true,
      leftS: 120,
    });
    const writes = r.dev.ops.length;
    await r.m.cancel();
    await tick();
    expect(r.dev.ops.length).toBe(writes);
    expect(r.dev.ops.some((o) => o.op === "cancel")).toBe(false);
    expect(r.m.snapshot.phase).toBe("await_decision");
  });

  it("does offer Cancel while receiving and verifying", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 1000);
    expect(r.m.snapshot.canCancel).toBe(true);
    r.dev.push({ state: "verifying", mine: true, session: 1, acked: 1000, total: 1000 });
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "verifying", canCancel: true });
  });

  it("counts down locally and announces only at 30 s and 10 s", async () => {
    const r = rig();
    await connect(r);
    await toDecision(r, 35);
    const announced: (number | null)[] = [];
    r.m.subscribe((s) => {
      if (announced.at(-1) !== s.announcedLeftS) announced.push(s.announcedLeftS);
    });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(announced).toEqual([null, 30, 10]);
    expect(r.m.snapshot.leftS).toBe(0);
  });

  it("re-syncs the countdown from the T-Deck", async () => {
    const r = rig();
    await connect(r);
    await toDecision(r, 100);
    await vi.advanceTimersByTimeAsync(3000);
    expect(r.m.snapshot.leftS).toBe(97);
    r.dev.push({ state: "await_decision", mine: true, custom: true, session: 1, left: 90 });
    await tick();
    expect(r.m.snapshot.leftS).toBe(90);
  });

  it("declined and timed out are shown as the T-Deck's reasons", async () => {
    const a = rig();
    await connect(a);
    await toDecision(a);
    a.dev.push({ state: "failed", reason: 11, mine: true, session: 1 });
    await tick();
    expect(a.m.snapshot).toMatchObject({
      phase: "failed",
      failure: { kind: "reason", reason: "declined" },
    });
    const b = rig();
    await connect(b);
    await toDecision(b);
    b.dev.push({ state: "failed", reason: 10, mine: true, session: 1 });
    await tick();
    expect(b.m.snapshot.failure).toEqual({ kind: "reason", reason: "timeout" });
  });

  it("a page that reconnects sees its own staged image and countdown", async () => {
    const r = rig();
    r.dev.push({
      state: "await_decision",
      mine: true,
      custom: true,
      session: 4,
      acked: 900,
      total: 900,
      left: 77,
    });
    await connect(r);
    expect(r.m.snapshot).toMatchObject({
      phase: "await_decision",
      custom: true,
      leftS: 77,
      canCancel: false,
    });
  });
});

describe("cancel", () => {
  it("sends CANCEL for the session and stops DATA at once", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 50_000, 7);
    const before = r.dev.data.length;
    await r.m.cancel();
    await tick();
    expect(r.dev.ops.at(-1)).toEqual({ op: "cancel", session: 7 });
    r.dev.push({ state: "receiving", mine: true, session: 7, acked: 8000, total: 50_000 });
    await tick();
    expect(r.dev.data.length).toBe(before);
    r.dev.push({ state: "failed", reason: 9, mine: true, session: 7 });
    await tick();
    expect(r.m.snapshot).toMatchObject({
      phase: "failed",
      failure: { kind: "reason", reason: "cancelled" },
    });
  });

  it("is not offered before the T-Deck has named the session", async () => {
    const r = rig();
    await connect(r);
    await checked(r);
    await r.m.upload();
    await tick();
    expect(r.m.snapshot.canCancel).toBe(false);
    await r.m.cancel();
    expect(r.dev.ops.some((o) => o.op === "cancel")).toBe(false);
  });

  it("when the T-Deck refuses a CANCEL the upload carries on", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 50_000);
    r.dev.ctrlError = new TransportError("failed", "ATT 0x84");
    await r.m.cancel();
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "uploading", cancelFailed: true, canCancel: true });
  });
});

describe("disconnect mid-upload", () => {
  it("says interrupted, with the percent, and offers to start again", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 40_000);
    r.dev.push({ state: "receiving", mine: true, session: 1, acked: 16_000, total: 40_000 });
    await tick();
    r.dev.drop();
    await tick();
    expect(r.m.snapshot).toMatchObject({
      phase: "interrupted",
      interruptedAt: 40,
      interruptedUpload: true,
      failure: null,
    });
  });

  it("stops sending DATA to a dead link", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 50_000);
    r.dev.drop();
    await tick();
    const n = r.dev.data.length;
    r.dev.push({ state: "receiving", mine: true, session: 1, acked: 8000, total: 50_000 });
    await tick();
    expect(r.dev.data.length).toBe(n);
  });

  it("Upload again reconnects and restarts from byte 0, with a fresh header and BEGIN", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 20_000);
    r.dev.drop();
    await tick();
    r.dev.ops.length = 0;
    r.dev.data.length = 0;
    r.dev.statusFrame = Uint8Array.from([
      1, 6, 17, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0,
    ]); // failed link_lost, session 1
    const back = r.m.reconnect();
    await tick();
    await answerCheck(r); // the kept file is checked again on the new link
    await back;
    await tick();
    expect(r.dev.connects).toBe(2);
    expect(r.dev.ops[0]).toMatchObject({ op: "header_put", offset: 0 });
    expect(r.dev.ops.at(-1)).toEqual({ op: "begin", fileLen: 20_000 });
    // The stale failed STATE for session 1 is not taken as the answer; session 2 is.
    r.dev.push({ state: "failed", reason: 17, mine: true, session: 1 });
    await tick();
    expect(r.m.snapshot.phase).toBe("uploading");
    r.dev.push({ state: "receiving", mine: true, session: 2, total: 20_000 });
    await tick();
    expect(r.dev.data[0]).toMatchObject({ offset: 0 });
  });

  it("a failed reconnect stays on the interrupted screen and says so", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 20_000);
    r.dev.drop();
    await tick();
    r.dev.connectError = new TransportError("failed", "gone");
    await r.m.reconnect();
    expect(r.m.snapshot).toMatchObject({ phase: "interrupted", reconnectFailed: true });
  });

  it("a drop after the upload (verifying) is not 'nothing was installed'", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 1000);
    r.dev.push({ state: "verifying", mine: true, session: 1, acked: 1000, total: 1000 });
    await tick();
    r.dev.drop();
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "interrupted", interruptedUpload: false });
  });

  it("a drop with a checked file reconnects to the same T-Deck and keeps the file", async () => {
    const r = rig();
    await connect(r);
    await checked(r);
    const written = r.dev.ops.length;
    r.dev.drop();
    await tick();
    expect(r.m.snapshot).toMatchObject({
      phase: "connecting",
      reconnecting: { attempt: 1, of: RECONNECT_ATTEMPTS },
    });
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
    await tick();
    expect(r.dev.connects).toBe(2);
    // The kept file is checked again: not ready until the new link's CHECK answer is in.
    expect(r.m.snapshot).toMatchObject({
      phase: "connected",
      reconnecting: null,
      file: { kind: "checking" },
    });
    await r.m.upload();
    expect(r.dev.ops.slice(written).map((o) => o.op)).not.toContain("begin");
    await answerCheck(r);
    expect(r.m.snapshot.file.kind).toBe("ready");
    await r.m.upload();
    await tick();
    expect(r.dev.ops.map((o) => o.op)).toContain("begin");
  });

  it("reconnects without a file too", async () => {
    const r = rig();
    await connect(r);
    r.dev.drop();
    await tick();
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "connected", file: { kind: "none" } });
  });

  it("gives up after the attempts and offers Connect again without the chooser", async () => {
    const r = rig();
    const request = vi.spyOn(r.dev, "connect");
    await connect(r);
    await checked(r);
    r.dev.connectError = new TransportError("failed", "gone");
    r.dev.drop();
    await tick();
    for (let i = 0; i < RECONNECT_ATTEMPTS; i++) {
      expect(r.m.snapshot).toMatchObject({
        phase: "connecting",
        reconnecting: { attempt: i + 1, of: RECONNECT_ATTEMPTS },
      });
      await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
      await tick();
    }
    expect(request).toHaveBeenCalledTimes(1 + RECONNECT_ATTEMPTS);
    expect(r.m.snapshot).toMatchObject({
      phase: "idle",
      note: "link_lost",
      file: { kind: "none" },
      reconnecting: null,
      canConnectAgain: true,
    });
    // No further attempts by itself.
    await vi.advanceTimersByTimeAsync(10 * RECONNECT_PAUSE_MS);
    expect(request).toHaveBeenCalledTimes(1 + RECONNECT_ATTEMPTS);

    r.dev.connectError = null;
    await r.m.connectAgain();
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "connected", canConnectAgain: false });
  });

  it("a link that keeps dropping right after it connects ends in the message", async () => {
    const r = rig();
    await connect(r);
    for (let i = 0; i < RECONNECT_ATTEMPTS; i++) {
      r.dev.drop();
      await tick();
      expect(r.m.snapshot.phase).toBe("connecting");
      await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
      await tick();
      expect(r.m.snapshot.phase).toBe("connected");
    }
    r.dev.drop();
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "idle", note: "link_lost", canConnectAgain: true });
    expect(r.dev.connects).toBe(1 + RECONNECT_ATTEMPTS);
  });

  it("a link that stayed up for a while gets its attempts back", async () => {
    const r = rig();
    await connect(r);
    for (let i = 0; i < RECONNECT_ATTEMPTS + 1; i++) {
      await vi.advanceTimersByTimeAsync(RECONNECT_STABLE_MS);
      r.dev.drop();
      await tick();
      await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
      await tick();
      expect(r.m.snapshot.phase).toBe("connected");
    }
  });

  it("a drop during an attempt counts as a failed attempt and the next one runs", async () => {
    const r = rig();
    await connect(r);
    r.dev.drop();
    await tick();
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
    r.dev.drop(); // the new link drops while pairing or reading
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "connecting", reconnecting: { attempt: 2 } });
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
    await tick();
    expect(r.m.snapshot.phase).toBe("connected");
  });

  it("a T-Deck that turns out not to be one stops the reconnecting", async () => {
    const r = rig();
    await connect(r);
    r.dev.info = { ...r.dev.info, board: "xiao-esp32s3" };
    r.dev.drop();
    await tick();
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
    await tick();
    expect(r.m.snapshot.phase).toBe("wrong_device");
    await vi.advanceTimersByTimeAsync(10 * RECONNECT_PAUSE_MS);
    expect(r.dev.connects).toBe(2);
  });

  it("dispose stops the reconnecting", async () => {
    const r = rig();
    await connect(r);
    r.dev.drop();
    await tick();
    r.m.dispose();
    await vi.advanceTimersByTimeAsync(10 * RECONNECT_PAUSE_MS);
    await tick();
    expect(r.dev.connects).toBe(1);
  });

  it("does not restart an interrupted upload by itself", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 40_000);
    r.dev.drop();
    await tick();
    await vi.advanceTimersByTimeAsync(10 * RECONNECT_PAUSE_MS);
    expect(r.m.snapshot.phase).toBe("interrupted");
    expect(r.dev.connects).toBe(1);
  });
});

describe("reconnecting: races and a kept file", () => {
  /** A chooser the test answers itself. */
  function manual(first: SimDevice) {
    const waiting: ((d: SimDevice | null) => void)[] = [];
    const failing: ((e: unknown) => void)[] = [];
    let n = 0;
    const transport = {
      availability: () => Promise.resolve(true),
      request: () => {
        if (n++ === 0) return Promise.resolve(first);
        return new Promise<SimDevice | null>((res, rej) => {
          waiting.push(res);
          failing.push(rej);
        });
      },
    };
    const m = new UpdateMachine({ transport, inspect });
    return {
      m,
      answer: (d: SimDevice | null) => waiting.shift()?.(d),
      fail: (e: unknown) => failing.shift()?.(e),
    };
  }

  async function chooserOpenThenDrop(a: SimDevice) {
    const t = manual(a);
    await t.m.start();
    await t.m.choose();
    await tick();
    const second = t.m.choose(); // the chooser is open
    await tick();
    a.drop(); // the link drops under it: recovery of A starts
    await tick();
    expect(t.m.snapshot).toMatchObject({ phase: "connecting", reconnecting: { attempt: 1 } });
    return { ...t, second };
  }

  it("a device picked while the recovery waits ends it, and a later drop of the new one is handled", async () => {
    const a = new SimDevice({ name: "T-Deck A" });
    const b = new SimDevice({ name: "T-Deck B" });
    const t = await chooserOpenThenDrop(a);
    t.answer(b);
    await t.second;
    await tick();
    expect(t.m.snapshot).toMatchObject({ phase: "connected", deviceName: "T-Deck B" });
    await vi.advanceTimersByTimeAsync(10 * RECONNECT_PAUSE_MS);
    expect(a.connects).toBe(1);
    // Not swallowed: B's drop is recovered like any other.
    b.drop();
    await tick();
    expect(t.m.snapshot).toMatchObject({ phase: "connecting", reconnecting: { attempt: 1 } });
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
    await tick();
    expect(t.m.snapshot).toMatchObject({ phase: "connected", deviceName: "T-Deck B" });
    expect(b.connects).toBe(2);
  });

  it("a device picked while the recovery's connection is being made wins", async () => {
    const a = new SimDevice({ name: "T-Deck A" });
    const b = new SimDevice({ name: "T-Deck B" });
    const t = await chooserOpenThenDrop(a);
    const real = a.connect.bind(a);
    let release = (): void => undefined;
    let held: Promise<Awaited<ReturnType<typeof real>>> | null = null;
    vi.spyOn(a, "connect").mockImplementation(() => {
      held = new Promise((res) => {
        release = () => {
          res(real());
        };
      });
      return held;
    });
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS); // A's attempt is now in flight
    t.answer(b);
    await t.second;
    await tick();
    release();
    await tick();
    await vi.advanceTimersByTimeAsync(10 * RECONNECT_PAUSE_MS);
    expect(t.m.snapshot).toMatchObject({ phase: "connected", deviceName: "T-Deck B" });
    expect(b.link?.dropped).toBe(false);
    expect(b.connects).toBe(1);
  });

  it("a chooser closed or failed during a recovery leaves the recovery running", async () => {
    for (const how of ["closed", "failed"] as const) {
      const a = new SimDevice();
      const t = await chooserOpenThenDrop(a);
      if (how === "closed") t.answer(null);
      else t.fail(new TransportError("failed", "chooser"));
      await t.second;
      expect(t.m.snapshot.phase).toBe("connecting");
      await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
      await tick();
      expect(t.m.snapshot.phase).toBe("connected");
      expect(a.connects).toBe(2);
    }
  });

  it("a chooser that fails after the link came back does not undo it", async () => {
    const a = new SimDevice();
    const t = await chooserOpenThenDrop(a);
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS); // the recovery finishes
    await tick();
    expect(t.m.snapshot.phase).toBe("connected");
    t.fail(new TransportError("failed", "chooser"));
    await t.second;
    expect(t.m.snapshot).toMatchObject({ phase: "connected", note: null });
  });

  it("picking the same T-Deck while the recovery's connect is in flight keeps the new link", async () => {
    const a = new SimDevice({ name: "T-Deck A" });
    const t = await chooserOpenThenDrop(a);
    const real = a.connect.bind(a);
    let release = (): void => undefined;
    let stale: Awaited<ReturnType<typeof real>> | null = null;
    vi.spyOn(a, "connect").mockImplementationOnce(async () => {
      stale = await real();
      await new Promise<void>((res) => {
        release = res;
      });
      return stale;
    });
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS); // the recovery's connect is pending
    t.answer(a); // the user picks the same T-Deck
    await t.second;
    await tick();
    expect(t.m.snapshot.phase).toBe("connected");
    const fresh = a.link;
    release(); // the stale connect settles last
    await tick();
    // The stale link and the new one share one GATT server: closing the stale one kills the new.
    expect((stale as { closed?: boolean } | null)?.closed).toBe(false);
    expect(fresh?.closed).toBe(false);
    expect(t.m.snapshot.phase).toBe("connected");
  });

  it("a drop while the file is being read leaves no file, and the late read changes nothing", async () => {
    const r = rig();
    await connect(r);
    let finish = (): void => undefined;
    const slow: FileLike = {
      size: 1000,
      arrayBuffer: () =>
        new Promise((res) => {
          finish = () => {
            res(new ArrayBuffer(1000));
          };
        }),
    };
    const p = r.m.chooseFile(slow);
    await tick();
    expect(r.m.snapshot.file.kind).toBe("reading");
    r.dev.drop();
    await tick();
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
    await tick();
    finish();
    await p;
    expect(r.m.snapshot).toMatchObject({ phase: "connected", file: { kind: "none" } });
  });

  it("a drop while the file is being checked keeps the selection and checks it again", async () => {
    const r = rig();
    await connect(r);
    const p = r.m.chooseFile(file(1000));
    await tick();
    expect(r.m.snapshot.file.kind).toBe("checking");
    r.dev.drop();
    await tick();
    await p; // the abandoned CHECK is settled at once, not left to time out
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "connected", file: { kind: "checking" } });
    await answerCheck(r);
    expect(r.m.snapshot.file.kind).toBe("ready");
  });

  it("a drop while the kept file is checked again on the new link still keeps it", async () => {
    const r = rig();
    await connect(r);
    await checked(r);
    r.dev.drop();
    await tick();
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
    await tick();
    expect(r.m.snapshot.file.kind).toBe("checking");
    r.dev.drop(); // the new link drops during the re-check
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "connecting", reconnecting: { attempt: 2 } });
    expect(r.m.snapshot.file.kind).not.toBe("none"); // the file input is not cleared
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
    await tick();
    await answerCheck(r);
    expect(r.m.snapshot).toMatchObject({ phase: "connected", file: { kind: "ready" } });
  });

  it("the selection is let go when the attempts run out", async () => {
    const r = rig();
    await dropWithFile(r);
    r.dev.connectError = new TransportError("failed", "gone");
    for (let i = 0; i < RECONNECT_ATTEMPTS; i++) {
      await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
      await tick();
    }
    expect(r.m.snapshot).toMatchObject({ phase: "idle", file: { kind: "none" } });
    r.dev.connectError = null;
    await r.m.connectAgain();
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "connected", file: { kind: "none" } });
    await r.m.upload();
    expect(r.dev.ops.map((o) => o.op)).not.toContain("begin");
  });

  it("the file view stays through the reconnect: never 'none' between the drop and the re-check", async () => {
    const r = rig();
    await dropWithFile(r);
    r.snaps.length = 0;
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
    await tick();
    expect(r.snaps.length).toBeGreaterThan(0);
    expect(r.snaps.map((x) => x.file.kind)).not.toContain("none");
  });

  it("a staged session that is reconnected keeps the file's version and hash for the owner", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 1000);
    r.dev.push({
      state: "await_decision",
      mine: true,
      custom: true,
      session: 1,
      acked: 840,
      total: 840,
      left: 60,
    });
    await tick();
    r.dev.drop();
    await tick();
    expect(r.m.snapshot.phase).toBe("interrupted");
    await r.m.reconnect();
    await tick();
    expect(r.m.snapshot).toMatchObject({
      phase: "await_decision",
      file: { kind: "ready", local: { sha256: SHA, version: "v1.20.0.0" } },
    });
    // The bytes are not kept: nothing can be uploaded from here.
    const written = r.dev.ops.length;
    await r.m.upload();
    expect(r.dev.ops).toHaveLength(written);
  });

  it("a staged image of another length shows no file data", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 1000);
    r.dev.drop();
    await tick();
    r.dev.push({
      state: "await_decision",
      mine: true,
      custom: true,
      session: 1,
      acked: 900,
      total: 900, // not the file this page checked (1000 bytes)
      left: 60,
    });
    await r.m.reconnect();
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "await_decision", file: { kind: "none" } });
  });

  it("a staged session found after a drop with no checked file shows none, not 'reading'", async () => {
    const r = rig();
    await connect(r);
    const p = r.m.chooseFile(file(1000));
    await tick();
    expect(r.m.snapshot.file.kind).toBe("checking");
    r.dev.push({ state: "await_decision", mine: true, session: 3, acked: 1000, total: 1000 });
    r.dev.drop();
    await tick();
    await p;
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "await_decision", file: { kind: "none" } });
  });

  it("a stale link kept open for a newer bring-up is closed when that one fails", async () => {
    const a = new SimDevice({ name: "T-Deck A" });
    const t = await chooserOpenThenDrop(a);
    const real = a.connect.bind(a);
    const releases: (() => void)[] = [];
    const rejects: ((e: Error) => void)[] = [];
    let stale: Awaited<ReturnType<typeof real>> | null = null;
    let calls = 0;
    vi.spyOn(a, "connect").mockImplementation(async () => {
      if (++calls === 1) {
        stale = await real();
        await new Promise<void>((res) => releases.push(res));
        return stale;
      }
      return new Promise((_, rej) => rejects.push(rej));
    });
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS); // the recovery's connect is pending
    t.answer(a); // the same T-Deck again: its connect is pending too
    await tick();
    releases[0]?.(); // the stale one settles first, while the newer still runs
    await tick();
    expect((stale as { closed?: boolean } | null)?.closed).toBe(false);
    rejects[0]?.(new TransportError("failed", "gone")); // the newer bring-up fails
    await t.second;
    await tick();
    expect((stale as { closed?: boolean } | null)?.closed).toBe(true);
  });

  it("dispose closes a stale link that was kept open", async () => {
    const a = new SimDevice({ name: "T-Deck A" });
    const t = await chooserOpenThenDrop(a);
    const real = a.connect.bind(a);
    const releases: (() => void)[] = [];
    let stale: Awaited<ReturnType<typeof real>> | null = null;
    let calls = 0;
    vi.spyOn(a, "connect").mockImplementation(async () => {
      if (++calls === 1) {
        stale = await real();
        await new Promise<void>((res) => releases.push(res));
        return stale;
      }
      return new Promise(() => undefined);
    });
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
    t.answer(a);
    await tick();
    releases[0]?.();
    await tick();
    expect((stale as { closed?: boolean } | null)?.closed).toBe(false);
    t.m.dispose();
    expect((stale as { closed?: boolean } | null)?.closed).toBe(true);
  });

  it("a late reply to a timed-out CHECK cannot answer the next file's CHECK", async () => {
    const r = rig();
    await connect(r);
    const first = r.m.chooseFile(file(1000));
    await tick();
    await vi.advanceTimersByTimeAsync(CHECK_GAP_MS);
    const old = r.dev.link;
    await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS);
    await first;
    expect(r.m.snapshot.file).toEqual({ kind: "bad", problem: "no_answer" });
    const second = r.m.chooseFile(file(1000)); // a fresh link is opened for it
    await tick();
    await vi.advanceTimersByTimeAsync(CHECK_GAP_MS);
    await tick();
    expect(r.dev.connects).toBe(2);
    // The first file's reply arrives late, on the old link, with the same version.
    old?.notify(checkFrame({ version: "v1.20.0.0", trust: 2 }));
    await tick();
    expect(r.m.snapshot.file.kind).toBe("checking");
    r.dev.pushCheck({ version: "v1.20.0.0", trust: 0 });
    await second;
    expect(r.m.snapshot.file).toMatchObject({ kind: "ready", verdict: { trust: "signed" } });
  });

  it("a staged image of the same length that this page did not upload shows no file data", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 1000); // this page's own session is 1
    r.dev.drop();
    await tick();
    r.dev.push({
      state: "await_decision",
      mine: true,
      custom: true,
      session: 5, // another session, of another image, with the same length
      acked: 840,
      total: 840,
      left: 60,
    });
    await r.m.reconnect();
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "await_decision", file: { kind: "none" } });
  });

  it("'Upload again' stops at the checked file when the fresh verdict newly needs confirmation", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 20_000);
    r.dev.drop();
    await tick();
    const begins = (): number => r.dev.ops.filter((o) => o.op === "begin").length;
    const before = begins();
    const back = r.m.reconnect();
    await tick();
    await answerCheck(r, { trust: 2 }); // it was signed; now not signed by this T-Deck's key
    await back;
    await tick();
    expect(r.m.snapshot).toMatchObject({
      phase: "connected",
      file: { kind: "ready", needsConfirm: true },
    });
    expect(begins()).toBe(before);
  });

  it("an abandoned CHECK's timeout does not take the waiter of a newer CHECK", async () => {
    const r = rig();
    await connect(r);
    const p1 = r.m.chooseFile(file(1000));
    await tick();
    await vi.advanceTimersByTimeAsync(CHECK_GAP_MS);
    r.dev.drop(); // CHECK 1 is out and its ten seconds are running
    await tick();
    await p1;
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
    await tick();
    await answerCheck(r); // the kept file's own re-check settles
    expect(r.m.snapshot.file.kind).toBe("ready");
    await r.m.chooseFile(null);
    const p2 = r.m.chooseFile(file(1000));
    await tick();
    await vi.advanceTimersByTimeAsync(CHECK_GAP_MS);
    await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS - RECONNECT_PAUSE_MS - 2 * CHECK_GAP_MS);
    r.dev.pushCheck({ version: "v1.20.0.0" });
    await p2;
    expect(r.m.snapshot.file.kind).toBe("ready");
  });

  async function dropWithFile(r: Rig): Promise<void> {
    await connect(r);
    await checked(r);
    r.dev.drop();
    await tick();
  }

  it("a T-Deck that is blocked when it comes back keeps no file", async () => {
    const r = rig();
    await dropWithFile(r);
    r.dev.info = { ...r.dev.info, flags: F.pinDefault | F.accepting, refuse: 13, flags2: 0 };
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
    await tick();
    expect(r.m.snapshot).toMatchObject({
      phase: "blocked",
      blocked: "pin_default",
      file: { kind: "none" },
    });
    await r.m.upload();
    expect(r.dev.ops.map((o) => o.op)).not.toContain("begin");
  });

  it("a T-Deck that says busy to the new CHECK shows that, not the old verdict", async () => {
    const r = rig();
    await dropWithFile(r);
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
    await tick();
    await answerCheck(r, { reason: 8 });
    expect(r.m.snapshot.file).toEqual({ kind: "refused", reason: "busy" });
    await r.m.upload();
    expect(r.dev.ops.map((o) => o.op)).not.toContain("begin");
  });

  it("the new CHECK's verdict replaces the old one", async () => {
    const r = rig();
    await dropWithFile(r);
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
    await tick();
    await answerCheck(r, { trust: 2 }); // it was signed before; now the T-Deck says unsigned
    expect(r.m.snapshot.file).toMatchObject({
      kind: "ready",
      verdict: { trust: "unsigned" },
      needsConfirm: true,
    });
  });

  it("a file that no longer fits the T-Deck's slot is dropped with a message", async () => {
    const r = rig();
    await dropWithFile(r);
    r.dev.info = { ...r.dev.info, slotMax: 500 };
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
    await tick();
    expect(r.m.snapshot.file).toEqual({ kind: "bad", problem: "too_large" });
  });

  it("a changed role is inspected again with the new INFO", async () => {
    const byRole: InspectOta = (pkg, board, role) => {
      if (role !== "companion") throw Object.assign(new Error("role"), { code: "E_OTA_ROLE" });
      return inspect(pkg, board, role);
    };
    const r = rig({}, byRole);
    await dropWithFile(r);
    r.dev.info = { ...r.dev.info, role: "repeater" };
    await vi.advanceTimersByTimeAsync(RECONNECT_PAUSE_MS);
    await tick();
    expect(r.m.snapshot.file).toEqual({ kind: "bad", problem: "wrong_role" });
    await r.m.upload();
    expect(r.dev.ops.map((o) => o.op)).not.toContain("begin");
  });

  it("a drop while blocked returns to the start, and the same T-Deck can be connected again", async () => {
    const r = rig(withInfo({ flags: F.pinDefault | F.accepting, refuse: 13, flags2: 0 }));
    await connect(r);
    expect(r.m.snapshot.phase).toBe("blocked");
    r.dev.drop();
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "idle", note: "link_lost", canConnectAgain: true });
    expect(r.dev.connects).toBe(1);
  });
});

describe("the file check waits for the wasm", () => {
  it("awaits `ready` before inspecting, and retries a failed load at the next file", async () => {
    let calls = 0;
    const ready = vi.fn(() =>
      ++calls === 1 ? Promise.reject(new Error("offline")) : Promise.resolve(),
    );
    const dev = new SimDevice();
    const m = new UpdateMachine({ transport: simTransport(dev), inspect, ready });
    await m.start();
    await m.choose();
    await tick();
    await m.chooseFile(file(1000));
    expect(m.snapshot.file).toEqual({ kind: "bad", problem: "unavailable" });
    expect(dev.ops).toEqual([]);
    const p = m.chooseFile(file(1000));
    await tick();
    dev.pushCheck({ version: "v1.20.0.0" });
    await p;
    expect(ready).toHaveBeenCalledTimes(2);
    expect(m.snapshot.file.kind).toBe("ready");
  });
});

describe("after the update", () => {
  it("signed and newer: installed with the T-Deck's version, no confirm, restart on the T-Deck", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 1000);
    r.dev.push({ state: "activated", mine: true, session: 1, acked: 1000, total: 1000 });
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "installed", installedVersion: "v1.20.0.0" });
  });

  it("the expected restart disconnect is not an error", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 1000);
    r.dev.push({ state: "activated", mine: true, session: 1, restarting: true });
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "restarting", canReconnect: false, failure: null });
    r.dev.drop(); // the T-Deck reboots
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "restarting", failure: null, interruptedAt: null });
    expect(r.m.snapshot.canReconnect).toBe(false);
    await vi.advanceTimersByTimeAsync(RESTART_WAIT_MS + 1);
    expect(r.m.snapshot).toMatchObject({ phase: "restarting", canReconnect: true });
  });

  it("restarting that is announced after the install arrives as a later STATE", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 1000);
    r.dev.push({ state: "activated", mine: true, session: 1 });
    await tick();
    expect(r.m.snapshot.phase).toBe("installed");
    r.dev.push({ state: "activated", mine: true, session: 1, restarting: true });
    await tick();
    expect(r.m.snapshot.phase).toBe("restarting");
  });

  it("a drop after install without a notice keeps 'installed' and adds the restart hint", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 1000);
    r.dev.push({ state: "activated", mine: true, session: 1 });
    await tick();
    r.dev.drop();
    await tick();
    expect(r.m.snapshot).toMatchObject({ phase: "installed", closedAfterInstall: true });
  });

  it("Connect again after a restart finds the T-Deck idle and ready", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 1000);
    r.dev.push({ state: "activated", mine: true, session: 1, restarting: true });
    await tick();
    r.dev.drop();
    await tick();
    r.dev.info = { ...r.dev.info, version: "v1.20.0.0" };
    r.dev.statusFrame = Uint8Array.from([
      1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0,
    ]);
    await r.m.reconnect();
    expect(r.m.snapshot).toMatchObject({ phase: "connected", info: { version: "v1.20.0.0" } });
  });

  it("Choose a file after a failure re-reads INFO and clears the old file", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 1000);
    r.dev.push({ state: "failed", reason: 7, mine: true, session: 1 });
    await tick();
    await r.m.recheck();
    expect(r.m.snapshot).toMatchObject({
      phase: "connected",
      file: { kind: "none" },
      failure: null,
    });
  });
});

describe("dispose", () => {
  it("clears timers and closes the link", async () => {
    const r = rig();
    await connect(r);
    await begun(r, 1000);
    r.m.dispose();
    expect(r.dev.link?.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
