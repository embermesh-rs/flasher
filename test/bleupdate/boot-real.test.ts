// The page's real boot path with the real vendored wasm and a simulated T-Deck: the file check is
// em-web's `inspectOta`, not a stand-in. (The demo and the machine tests inject a fake inspector,
// which is how a page that never loaded its wasm once refused every .ota file.) Only the wasm
// loading plumbing is replaced: `initEm` fetches the file by URL, which Node cannot do; the
// browser test (test/e2e/ble-update.mjs) covers that part against the built site.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boot } from "../../src/bleupdate/boot";
import type { FileLike, UpdateMachine } from "../../src/bleupdate/machine";
import {
  HEADER_LEN,
  encodeBegin,
  encodeCancel,
  encodeCheck,
  encodeData,
  headerPuts,
  parseStatus,
} from "../../src/bleupdate/protocol";
import { SimDevice, simTransport } from "../../src/bleupdate/sim";
import { loadEm } from "../load-em";

const hooks = vi.hoisted(() => ({
  page: vi.fn(),
  initEm: vi.fn(),
}));

vi.mock("../../src/bleupdate/view", () => ({
  mountFramed: vi.fn(),
  mountUnsupported: vi.fn(),
  mountUpdatePage: hooks.page,
}));
vi.mock("../../src/wasm/em", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/wasm/em")>()),
  initEm: hooks.initEm,
}));

/** A 160-byte header (em-app ota_image.rs) and an app image: ESP-IDF magic, ESP32-S3 chip id. */
function otaPackage(
  opts: { board?: string; role?: string; unsigned?: boolean; bodyLen?: number } = {},
): Uint8Array {
  const body = Buffer.alloc(opts.bodyLen ?? 2000, 0x5a);
  for (let i = 16; i < body.length; i++) body[i] = (i * 31 + 7) & 0xff;
  body[0] = 0xe9;
  body.writeUInt16LE(9, 12);
  const h = Buffer.alloc(160);
  h.write("EMBEROTA", 0, "latin1");
  h.writeUInt16LE(1, 8);
  h.writeUInt16LE(opts.unsigned === false ? 0 : 1, 10);
  h.write(opts.board ?? "lilygo-tdeck", 12, "latin1");
  h.write(opts.role ?? "companion", 28, "latin1");
  h.write("1.20.0.0", 44, "latin1");
  h.writeUInt32LE(body.length, 60);
  createHash("sha256").update(body).digest().copy(h, 64);
  return new Uint8Array(Buffer.concat([h, body]));
}

function fileOf(bytes: Uint8Array): FileLike {
  return { size: bytes.length, arrayBuffer: () => Promise.resolve(bytes.slice().buffer) };
}

async function tick(): Promise<void> {
  for (let i = 0; i < 400; i++) await Promise.resolve();
}

async function bootConnected(dev: SimDevice): Promise<UpdateMachine> {
  const self = {};
  boot({
    win: { top: self, self, location: { href: "https://flasher.example/update.html" } } as never,
    nav: {} as Navigator,
    root: {} as HTMLElement,
    transport: simTransport(dev),
  });
  const machine = hooks.page.mock.calls[0]?.[1] as UpdateMachine;
  await machine.start();
  await machine.choose();
  await tick();
  expect(machine.snapshot.phase).toBe("connected");
  return machine;
}

beforeEach(() => {
  hooks.initEm.mockImplementation(() => {
    loadEm();
    return Promise.resolve();
  });
});
afterEach(() => {
  vi.clearAllMocks();
});

describe("update page boot, real wasm", () => {
  it("starts loading the wasm at page load", async () => {
    await bootConnected(new SimDevice());
    expect(hooks.initEm).toHaveBeenCalled();
  });

  it("accepts a valid unsigned .ota and asks the T-Deck about it", async () => {
    const dev = new SimDevice();
    const m = await bootConnected(dev);
    const p = m.chooseFile(fileOf(otaPackage()));
    await tick();
    dev.pushCheck({ version: "v1.20.0.0" });
    await p;
    expect(m.snapshot.file).toMatchObject({
      kind: "ready",
      local: { board: "lilygo-tdeck", role: "companion", unsigned: true },
    });
  });

  it("accepts a package marked signed (any key): the signature is the T-Deck's to check", async () => {
    const dev = new SimDevice();
    const m = await bootConnected(dev);
    const pkg = otaPackage({ unsigned: false });
    pkg.fill(0xa5, 96, 160); // a signature, by whatever key
    const p = m.chooseFile(fileOf(pkg));
    await tick();
    dev.pushCheck({ version: "v1.20.0.0", trust: 1 });
    await p;
    expect(m.snapshot.file).toMatchObject({ kind: "ready", local: { unsigned: false } });
  });

  it("refuses a plain .bin as not an EmberMesh file, and writes nothing", async () => {
    const dev = new SimDevice();
    const m = await bootConnected(dev);
    const bin = Uint8Array.from({ length: 4096 }, (_, i) => (i * 31 + 7) & 0xff);
    await m.chooseFile(fileOf(bin));
    expect(m.snapshot.file).toEqual({ kind: "bad", problem: "not_ota" });
    expect(dev.ops).toEqual([]);
  });

  it("names a package for another board as that, not as 'not an .ota'", async () => {
    const m = await bootConnected(new SimDevice());
    await m.chooseFile(fileOf(otaPackage({ board: "xiao-esp32s3" })));
    expect(m.snapshot.file).toEqual({ kind: "bad", problem: "wrong_board" });
  });

  it("a wasm that fails to load does not blame the file, and the next file retries", async () => {
    // The load at page load fails, and so does the one for the first file.
    let failures = 2;
    hooks.initEm.mockImplementation(() => {
      if (failures > 0) {
        failures--;
        return Promise.reject(new Error("offline"));
      }
      loadEm();
      return Promise.resolve();
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const dev = new SimDevice();
    const m = await bootConnected(dev);
    await m.chooseFile(fileOf(otaPackage()));
    expect(m.snapshot.file).toEqual({ kind: "bad", problem: "unavailable" });
    const p = m.chooseFile(fileOf(otaPackage()));
    await tick();
    dev.pushCheck({ version: "v1.20.0.0" });
    await p;
    expect(m.snapshot.file.kind).toBe("ready");
  });

  it("the demo does not load the wasm", () => {
    const self = {};
    boot({
      win: { top: self, self, location: { href: "https://flasher.example/update.html" } } as never,
      nav: {} as Navigator,
      root: {} as HTMLElement,
      demo: {
        transport: simTransport(new SimDevice()),
        inspect: () => {
          throw new Error("unused");
        },
      },
    });
    expect(hooks.initEm).not.toHaveBeenCalled();
  });
});

// A whole upload against the simulated T-Deck, which keeps the firmware's rules for DATA (full
// chunks, in order, inside the credit window, the image only, an app image's first bytes) and
// checks the image's SHA-256 against the header's at the end.
/** A real T-Deck package to upload as well: `OTA_FILE=<path> npm test` (skipped without it). */
const REAL_FILE = process.env["OTA_FILE"] ?? "";

async function uploadAll(bytes: Uint8Array): Promise<{ m: UpdateMachine; dev: SimDevice }> {
  // The T-Deck runs the package's own version (read from its header), so the package is "the same
  // version" whatever its signature: the T-Deck asks its owner, and the upload ends at await_decision.
  const version = new TextDecoder()
    .decode(bytes.subarray(44, 60))
    .replace(/\0.*$/s, "")
    .replace(/^v/, "");
  const dev = new SimDevice({
    auto: true,
    stepMs: 1,
    info: { slotMax: 0x30_0000, version },
  });
  const m = await bootConnected(dev);
  await m.chooseFile(fileOf(bytes));
  expect(m.snapshot.file.kind).toBe("ready");
  await m.upload();
  await vi.waitFor(
    () => {
      expect(["await_decision", "installed", "restarting", "failed"]).toContain(m.snapshot.phase);
    },
    { timeout: 80_000, interval: 20 },
  );
  return { m, dev };
}

describe("a whole upload, real wasm, T-Deck rules", () => {
  it("sends a valid package's image to the end and reaches the owner's confirmation", async () => {
    const pkg = otaPackage({ bodyLen: 300_000 });
    const { m, dev } = await uploadAll(pkg);
    expect(dev.violations).toEqual([]);
    expect(m.snapshot).toMatchObject({ phase: "await_decision", failure: null });
    expect(dev.image).toEqual(pkg.subarray(160));
    expect(dev.data[0]).toMatchObject({ offset: 0 });
    expect(m.snapshot.progress).toMatchObject({ acked: 300_000, total: 300_000 });
  }, 120_000);

  it.skipIf(!existsSync(REAL_FILE))(
    "sends the real dev file to the end",
    async () => {
      const pkg = new Uint8Array(readFileSync(REAL_FILE));
      const { m, dev } = await uploadAll(pkg);
      expect(dev.violations).toEqual([]);
      expect(m.snapshot).toMatchObject({ phase: "await_decision", failure: null });
      expect(dev.image).toEqual(pkg.subarray(160));
      expect(m.snapshot.progress).toMatchObject({ total: pkg.length - 160 });
    },
    120_000,
  );
});

describe("the simulated T-Deck keeps the firmware's rules at BEGIN and at the end", () => {
  const pkg = otaPackage({ bodyLen: 480 }); // two full chunks of 240
  const state = (dev: SimDevice): ReturnType<typeof parseStatus> => parseStatus(dev.statusFrame);

  it("refuses a BEGIN whose header was not filled", async () => {
    const dev = new SimDevice({ auto: true, stepMs: 1 });
    // The length field is there (offset 60), but the header stops at 100 bytes.
    dev.onCtrl(Uint8Array.from([1, 0, ...pkg.subarray(0, 100)])); // HEADER_PUT at offset 0
    dev.onCtrl(encodeBegin(pkg.length));
    await vi.waitFor(() => {
      expect(state(dev)).toMatchObject({ state: "failed", refused: true, reason: 1 });
    });
    expect(dev.violations.length).toBeGreaterThan(0);
  });

  it("a CANCEL while the image is being verified ends the session for good", async () => {
    const dev = new SimDevice({ auto: true, stepMs: 1 });
    for (const f of headerPuts(pkg.subarray(0, HEADER_LEN), 240)) dev.onCtrl(f);
    dev.onCtrl(encodeCheck(pkg.length));
    dev.onCtrl(encodeBegin(pkg.length));
    await vi.waitFor(() => {
      expect(state(dev)).toMatchObject({ state: "receiving", mine: true });
    });
    // The moment the T-Deck says "verifying" (its digest is then running), the owner cancels.
    const push = dev.push.bind(dev);
    vi.spyOn(dev, "push").mockImplementation((st) => {
      push(st);
      if (st.state === "verifying") dev.onCtrl(encodeCancel(1));
    });
    dev.onData(encodeData(0, pkg.subarray(HEADER_LEN, HEADER_LEN + 240), 240));
    dev.onData(encodeData(240, pkg.subarray(HEADER_LEN + 240), 240));
    await new Promise((r) => setTimeout(r, 100));
    expect(state(dev)).toMatchObject({ state: "failed", reason: 9 });
    expect(dev.violations).toEqual([]);
  });
});
