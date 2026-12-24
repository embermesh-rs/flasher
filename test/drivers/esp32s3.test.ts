import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  Esp32s3,
  changedRuns,
  checkedLoader,
  espLinkOptions,
  type EspEm,
  type EspLink,
  type EspLoaderLike,
  type EspSession,
  type EspSessionFactory,
} from "../../src/drivers/esp32s3";
import { md5Hex } from "../../src/drivers/md5";
import { DeviceError, type RunCtx } from "../../src/drivers/types";
import { PortBroker } from "../../src/transport/serial";
import type { BoardInfo, TableKind } from "../../src/wasm/types";
import {
  CHECKED,
  G2,
  PSRAM_WORDS,
  RAK3112,
  SUPREME,
  V3,
  V4,
  V4R8,
  appFor,
  asOldEm,
  nodeFlash,
  projectOf,
  standInChecks,
  standInTableKind,
} from "../esp-boards";
import { FakeSerial, asPort, asSerial, type FakePort } from "../transport/fake-serial";
import { appDesc, emberTable, otaEntry } from "./esp-fixtures";

const FLASH = 0x40_0000; // 4 MiB
const MIB = 0x10_0000;
const board: BoardInfo = {
  name: "xiao-esp32s3",
  alias: "xiao",
  chip: "ESP32-S3",
  flashSize: FLASH,
  app: { addr: 0x10000, len: 0x100000 },
  data: [],
  ext: null,
  backupFiles: [
    { name: "bond.bin", space: "esp-flash", addr: 0x380000, size: 0x8000 },
    { name: "lfs.bin", space: "esp-flash", addr: 0x390000, size: 0x20000 },
    { name: "full.bin", space: "esp-flash", addr: 0, size: FLASH },
    { name: "ext.bin", space: "qspi", addr: 0, size: 0x1000 },
  ],
};

class Hw {
  flash: Uint8Array = new Uint8Array(FLASH).fill(0xff);
  chipName = "ESP32-S3";
  mac = "3c:dc:75:aa:bb:01";
  sizeText: string | undefined = "4MB";
  reads: { addr: number; size: number }[] = [];
  writes: { addr: number; len: number; md5: string | null }[] = [];
  erased = 0;
  resets = 0;
  sessions = 0;
  disconnects = 0;
  connectError: Error | null = null;
  writeError: Error | null = null;
  /** The next flash read fails with this. */
  readError: Error | null = null;
  corruptAfterWrite = false;
  onReset: () => void = () => undefined;
  /** eFuse words by address; an Error fails that read. */
  regs = new Map<number, unknown>();
  regReads: number[] = [];
  resetModes: unknown[][] = [];
  links: EspLink[] = [];

  factory: EspSessionFactory = (_port, link) => {
    this.sessions++;
    this.links.push(link);
    const loader: EspLoaderLike = {
      chip: { CHIP_NAME: this.chipName, readMac: () => Promise.resolve(this.mac) },
      main: () => {
        return this.connectError ? Promise.reject(this.connectError) : Promise.resolve("ok");
      },
      detectFlashSize: () => Promise.resolve(this.sizeText),
      readFlash: (addr, size, onPacket) => {
        this.reads.push({ addr, size });
        const bad = this.readError;
        this.readError = null;
        if (bad !== null) return Promise.reject(bad);
        onPacket?.(new Uint8Array(0), size, size);
        return Promise.resolve(this.flash.slice(addr, addr + size));
      },
      writeFlash: (o) => {
        if (this.writeError) return Promise.reject(this.writeError);
        for (const f of o.fileArray) {
          this.flash.set(f.data, f.address);
          this.writes.push({
            addr: f.address,
            len: f.data.length,
            md5: o.calculateMD5Hash ? o.calculateMD5Hash(f.data) : null,
          });
          if (this.corruptAfterWrite) this.flash[f.address] = (this.flash[f.address] ?? 0) ^ 1;
        }
        o.reportProgress?.(0, 1, 1);
        return Promise.resolve();
      },
      eraseFlash: () => {
        this.erased++;
        this.flash.fill(0xff);
        return Promise.resolve(0);
      },
      readReg: (addr) => {
        this.regReads.push(addr);
        const v = this.regs.get(addr);
        return v instanceof Error ? Promise.reject(v) : Promise.resolve(v);
      },
      after: (...a) => {
        this.resets++;
        this.resetModes.push(a);
        this.onReset();
        return Promise.resolve();
      },
    };
    const session: EspSession = {
      loader,
      transport: {
        disconnect: () => {
          this.disconnects++;
          return Promise.resolve();
        },
      },
    };
    return Promise.resolve(session);
  };
}

function sha(b: Uint8Array): string {
  return createHash("sha256").update(b).digest("hex");
}

function setup(kind: TableKind = { kind: "ours" }): {
  hw: Hw;
  drv: Esp32s3;
  serial: FakeSerial;
  port: FakePort;
  ctx: RunCtx;
  ac: AbortController;
  progress: { step: string; done: number; total: number }[];
  logs: string[];
  hook: { fn: ((p: { step: string; done: number; total: number }) => void) | null };
} {
  const hw = new Hw();
  const serial = new FakeSerial();
  const port = serial.add(0x303a, 0x1001);
  const ac = new AbortController();
  const progress: { step: string; done: number; total: number }[] = [];
  const hook: { fn: ((p: { step: string; done: number; total: number }) => void) | null } = {
    fn: null,
  };
  const logs: string[] = [];
  const ctx: RunCtx = {
    signal: ac.signal,
    progress: (p) => {
      progress.push(p);
      hook.fn?.(p);
    },
    log: (_l, t) => logs.push(t),
    ui: {
      pickPort: () => Promise.reject(new Error("no picker in this test")),
      pickDrive: () => Promise.reject(new Error("unused")),
      instruct: () => Promise.reject(new Error("unused")),
      confirm: () => Promise.reject(new Error("unused")),
      chooseData: () => Promise.reject(new Error("unused")),
    },
  };
  const drv = new Esp32s3(
    board,
    { boards: () => [board], espTableKind: () => kind, espChecks: null },
    { broker: new PortBroker(asSerial(serial)), session: hw.factory, reacquireGraceMs: 50 },
  );
  return { hw, drv, serial, port, ctx, ac, progress, logs, hook };
}

async function fails(p: Promise<unknown>): Promise<DeviceError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DeviceError) return e;
    throw e;
  }
  throw new Error("expected a DeviceError");
}

describe("helpers", () => {
  it("md5Hex matches node:crypto across padding boundaries", () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 1000]) {
      const b = new Uint8Array(n).map((_, i) => (i * 7 + 3) & 0xff);
      expect(md5Hex(b)).toBe(createHash("md5").update(b).digest("hex"));
    }
  });
  it("changedRuns merges adjacent sectors and splits at gaps", () => {
    const have = new Uint8Array(0x5000);
    const want = have.slice();
    want[0x1000] = 1;
    want[0x2000] = 1;
    want[0x4fff] = 1;
    expect(changedRuns(have, want)).toEqual([
      { start: 0x1000, end: 0x3000 },
      { start: 0x4000, end: 0x5000 },
    ]);
    expect(changedRuns(have, have)).toEqual([]);
  });
});

describe("identify", () => {
  it("reports an EmberMesh device without writing", async () => {
    const { hw, drv, ctx } = setup({ kind: "ours" });
    const id = await drv.identify(ctx);
    expect(id.deviceId).toBe("3CDC75AABB01");
    expect(id.firmware).toBe("embermesh");
    expect(id.chip).toBe("ESP32-S3");
    expect(id.facts.find((f) => f.label === "MAC")?.value).toBe("3C:DC:75:AA:BB:01");
    expect(id.facts.find((f) => f.label === "Flash")?.value).toBe("4 MB");
    expect(hw.writes).toEqual([]);
    expect(hw.reads).toEqual([{ addr: 0x8000, size: 0x1000 }]);
  });
  it("classifies blank and foreign tables", async () => {
    const blank = await setup({ kind: "blank" }).drv.identify(setup().ctx);
    expect(blank.firmware).toBe("blank");
    const f = setup({ kind: "foreign", why: "no ota" });
    const id = await f.drv.identify(f.ctx);
    expect(id.firmware).toBe("foreign");
    expect(id.facts.find((x) => x.label === "Partition table")?.value).toContain("no ota");
  });
  it("refuses a different chip and releases the port", async () => {
    const { hw, drv, ctx } = setup();
    hw.chipName = "ESP32-C3";
    const e = await fails(drv.identify(ctx));
    expect(e.code).toBe("ESP_WRONG_CHIP");
    expect(e.state).toBe("untouched");
    expect(hw.disconnects).toBe(1);
  });
  it("refuses a flash size mismatch", async () => {
    const { hw, drv, ctx } = setup();
    hw.sizeText = "8MB";
    const e = await fails(drv.identify(ctx));
    expect(e.code).toBe("ESP_FLASH_SIZE_MISMATCH");
    expect(e.state).toBe("untouched");
  });
  it("refuses an undetectable flash size", async () => {
    const { hw, drv, ctx } = setup();
    hw.sizeText = undefined;
    expect((await fails(drv.identify(ctx))).code).toBe("ESP_FLASH_SIZE_UNKNOWN");
  });
  it("maps a connect failure to ESP_CONNECT_FAILED, untouched", async () => {
    const { hw, drv, ctx } = setup();
    hw.connectError = new Error("Failed to connect");
    const e = await fails(drv.identify(ctx));
    expect(e.code).toBe("ESP_CONNECT_FAILED");
    expect(e.state).toBe("untouched");
  });
});

describe("connect", () => {
  it("reads like identify, then hard-resets so the node runs its app again", async () => {
    const { hw, drv, ctx } = setup();
    const id = await drv.connect(ctx);
    expect(id.firmware).toBe("embermesh");
    expect(id.deviceId).not.toBeNull();
    expect(hw.resets).toBe(1);
    expect(hw.disconnects).toBe(1);
    // The next action connects again (and checks the MAC).
    await drv.identify(ctx);
    expect(hw.sessions).toBe(2);
  });

  it("reads the booted slot's app descriptor before the one reset, and writes nothing", async () => {
    const { hw, drv, ctx } = setup();
    hw.flash.set(emberTable(), 0x8000);
    hw.flash.set(otaEntry(1), 0xd000);
    hw.flash.set(otaEntry(2), 0xe000); // ota_1 boots
    hw.flash.set(appDesc("1.19.0.1", "embermesh-repeater"), 0x1e0000 + 0x20);
    hw.flash.set(appDesc("1.18.0.1", "embermesh-companion"), 0x10000 + 0x20);
    const id = await drv.connect(ctx);
    expect(id.version).toEqual({
      product: "EmberMesh",
      version: "1.19.0.1",
      build: "2026-12-07",
      role: "repeater",
    });
    expect(id.facts).toContainEqual({ label: "Firmware", value: "EmberMesh 1.19.0.1 (repeater)" });
    expect(hw.reads).toEqual([
      { addr: 0x8000, size: 0x1000 },
      { addr: 0xd000, size: 32 },
      { addr: 0xe000, size: 32 },
      { addr: 0x1e0020, size: 0x70 },
    ]);
    expect(hw.writes).toEqual([]);
    expect(hw.resets).toBe(1);
  });

  it("says the version was not reported for today's images (cargo defaults)", async () => {
    const { hw, drv, ctx } = setup();
    hw.flash.set(emberTable(), 0x8000);
    hw.flash.set(appDesc("0.1.0", "fw-esp"), 0x10020);
    const id = await drv.connect(ctx);
    expect(id.version).toBeNull();
    expect(id.facts).toContainEqual({
      label: "Firmware",
      value: "EmberMesh, version not reported",
    });
    expect(hw.resets).toBe(1);
  });

  it("a failed descriptor read is not a failed Connect", async () => {
    const { hw, drv, ctx } = setup();
    hw.flash.set(emberTable(), 0x8000);
    const read = hw.factory;
    hw.factory = async (port, link) => {
      const s = await read(port, link);
      const inner = s.loader.readFlash.bind(s.loader);
      s.loader.readFlash = (addr, size, cb) =>
        addr === 0x8000 ? inner(addr, size, cb) : Promise.reject(new Error("timeout"));
      return s;
    };
    const id = await drv.connect(ctx);
    expect(id.version).toBeNull();
    expect(id.firmware).toBe("embermesh");
    expect(hw.resets).toBe(1);
  });

  it("names blank and foreign firmware without reading a descriptor of a blank chip", async () => {
    const b = setup({ kind: "blank" });
    const blank = await b.drv.connect(b.ctx);
    expect(blank.facts).toContainEqual({ label: "Firmware", value: "Nothing installed (blank)" });
    expect(b.hw.reads).toEqual([{ addr: 0x8000, size: 0x1000 }]);
    const f = setup({ kind: "foreign", why: "no ota" });
    const foreign = await f.drv.connect(f.ctx);
    expect(foreign.facts).toContainEqual({
      label: "Firmware",
      value: "Other firmware (not EmberMesh)",
    });
  });
});

describe("read", () => {
  it("returns exact bytes in 1 MiB windows with progress", async () => {
    const { hw, drv, ctx, progress } = setup();
    for (let i = 0; i < FLASH; i += 4093) hw.flash[i] = i & 0xff;
    const out = await drv.read(["full.bin", "bond.bin"], ctx);
    expect(out.get("full.bin")).toEqual(hw.flash);
    expect(out.get("bond.bin")).toEqual(hw.flash.slice(0x380000, 0x388000));
    expect(hw.reads.filter((r) => r.size === MIB)).toHaveLength(4);
    expect(progress.at(-1)).toMatchObject({ done: FLASH + 0x8000, total: FLASH + 0x8000 });
  });
  it("aborts between windows", async () => {
    const { hw, drv, ctx, ac, hook } = setup();
    hook.fn = (p) => {
      if (p.done >= MIB) ac.abort();
    };
    const e = await fails(drv.read(["full.bin"], ctx));
    expect(e.code).toBe("ABORTED");
    expect(e.state).toBe("untouched");
    expect(hw.reads).toHaveLength(1);
  });
  it("rejects a file that is not an ESP flash file", async () => {
    const { drv, ctx, hw } = setup();
    expect((await fails(drv.read(["ext.bin"], ctx))).code).toBe("BAD_FILE");
    expect(hw.sessions).toBe(0);
  });
});

describe("writeData", () => {
  const bond = 0x380000;
  it("writes only changed sectors, with MD5, and verifies", async () => {
    const { hw, drv, ctx, logs } = setup();
    const data = new Uint8Array(0x8000).fill(0x11);
    hw.flash.set(data, bond);
    const next = data.slice();
    next[0x1000] = 2; // sector 1
    next[0x2000] = 2; // sector 2 (adjacent: one run)
    next[0x5fff] = 2; // sector 5
    await drv.writeData([{ file: "bond.bin", data: next }], ctx);
    expect(hw.writes.map((w) => [w.addr - bond, w.len])).toEqual([
      [0x1000, 0x2000],
      [0x5000, 0x1000],
    ]);
    expect(hw.writes[0]?.md5).toMatch(/^[0-9a-f]{32}$/);
    expect(sha(hw.flash.slice(bond, bond + 0x8000))).toBe(sha(next));
    expect(logs.join("\n")).not.toContain("22");
  });
  it("writes nothing when the flash already matches", async () => {
    const { hw, drv, ctx } = setup();
    await drv.writeData([{ file: "bond.bin", data: new Uint8Array(0x8000).fill(0xff) }], ctx);
    expect(hw.writes).toEqual([]);
  });
  it("keeps the given file order", async () => {
    const { hw, drv, ctx } = setup();
    await drv.writeData(
      [
        { file: "lfs.bin", data: new Uint8Array(0x20000).fill(1) },
        { file: "bond.bin", data: new Uint8Array(0x8000).fill(2) },
      ],
      ctx,
    );
    expect(hw.writes.map((w) => w.addr)).toEqual([0x390000, 0x380000]);
  });
  it("fails with interrupted when the read-back differs", async () => {
    const { hw, drv, ctx } = setup();
    hw.corruptAfterWrite = true;
    const e = await fails(drv.writeData([{ file: "bond.bin", data: new Uint8Array(0x8000) }], ctx));
    expect(e.code).toBe("ESP_VERIFY_FAILED");
    expect(e.state).toBe("interrupted");
  });
  it("maps the chip's MD5 failure to ESP_VERIFY_FAILED, interrupted", async () => {
    const { hw, drv, ctx } = setup();
    hw.writeError = new Error("MD5 of file does not match data in flash!");
    const e = await fails(drv.writeData([{ file: "bond.bin", data: new Uint8Array(0x8000) }], ctx));
    expect(e.code).toBe("ESP_VERIFY_FAILED");
    expect(e.state).toBe("interrupted");
  });
  it("maps a timeout and a lost device", async () => {
    const a = setup();
    a.hw.writeError = Object.assign(new Error("slow"), { name: "TimeoutError" });
    const d = new Uint8Array(0x8000);
    expect((await fails(a.drv.writeData([{ file: "bond.bin", data: d }], a.ctx))).code).toBe(
      "ESP_TIMEOUT",
    );
    const b = setup();
    b.hw.writeError = new DOMException("The device has been lost.", "NetworkError");
    const e = await fails(b.drv.writeData([{ file: "bond.bin", data: d }], b.ctx));
    expect(e.code).toBe("SERIAL_LOST");
    expect(e.state).toBe("interrupted");
  });
  it("refuses a wrong size before touching the device", async () => {
    const { hw, drv, ctx } = setup();
    const e = await fails(drv.writeData([{ file: "bond.bin", data: new Uint8Array(10) }], ctx));
    expect(e.code).toBe("BAD_SIZE");
    expect(e.state).toBe("untouched");
    expect(hw.sessions).toBe(0);
  });
  it("aborts between runs and reports interrupted", async () => {
    const { hw, drv, ctx, ac, hook } = setup();
    const next = new Uint8Array(0x8000);
    next[0] = 1;
    next[0x3000] = 1;
    hook.fn = (p) => {
      if (p.step.startsWith("Writing") && hw.writes.length === 1) ac.abort();
    };
    const e = await fails(drv.writeData([{ file: "bond.bin", data: next }], ctx));
    expect(e.code).toBe("ABORTED");
    expect(e.state).toBe("interrupted");
    expect(hw.writes).toHaveLength(1);
  });
});

describe("eraseData", () => {
  it("writes 0xFF over non-blank sectors only and verifies blank", async () => {
    const { hw, drv, ctx } = setup();
    hw.flash.fill(0x33, 0x390000 + 0x2000, 0x390000 + 0x3000);
    await drv.eraseData(["lfs.bin"], ctx);
    expect(hw.writes.map((w) => [w.addr, w.len])).toEqual([[0x392000, 0x1000]]);
    expect(hw.flash.slice(0x390000, 0x3b0000).every((b) => b === 0xff)).toBe(true);
  });
  it("fails interrupted when the region does not read back blank", async () => {
    const { hw, drv, ctx } = setup();
    hw.flash[0x380000] = 0;
    hw.corruptAfterWrite = true;
    const e = await fails(drv.eraseData(["bond.bin"], ctx));
    expect(e.code).toBe("ESP_VERIFY_FAILED");
    expect(e.state).toBe("interrupted");
  });
});

describe("install", () => {
  it("writes in order, then blank otadata, verifying each", async () => {
    const { hw, drv, ctx } = setup();
    const boot = new Uint8Array(0x9000).fill(0x42);
    const app = new Uint8Array(2 * MIB + 100).fill(0x24); // not sector aligned, > 1 MiB
    hw.flash.fill(0x77, 0xe000, 0x10000);
    await drv.install(
      {
        kind: "esp",
        writes: [
          { addr: 0, data: boot },
          { addr: 0x10000, data: app },
        ],
        blankOtadata: { addr: 0xe000, len: 0x2000 },
      },
      ctx,
    );
    expect(hw.writes.map((w) => [w.addr, w.len])).toEqual([
      [0, 0x9000],
      [0x10000, MIB],
      [0x10000 + MIB, MIB],
      [0x10000 + 2 * MIB, 100],
      [0xe000, 0x2000],
    ]);
    expect(hw.flash.slice(0, 0x9000)).toEqual(boot);
    expect(hw.flash.slice(0x10000, 0x10000 + app.length)).toEqual(app);
    expect(hw.flash.slice(0xe000, 0x10000).every((b) => b === 0xff)).toBe(true);
  });
  it("fails interrupted on a bad read-back", async () => {
    const { hw, drv, ctx } = setup();
    hw.corruptAfterWrite = true;
    const e = await fails(
      drv.install(
        { kind: "esp", writes: [{ addr: 0, data: new Uint8Array(0x1000) }], blankOtadata: null },
        ctx,
      ),
    );
    expect(e.code).toBe("ESP_VERIFY_FAILED");
    expect(e.state).toBe("interrupted");
  });
  it("refuses unaligned or out-of-range writes and other image kinds up front", async () => {
    const { hw, drv, ctx } = setup();
    const w = (addr: number): Promise<void> =>
      drv.install(
        { kind: "esp", writes: [{ addr, data: new Uint8Array(16) }], blankOtadata: null },
        ctx,
      );
    expect((await fails(w(0x10))).code).toBe("BAD_RANGE");
    expect((await fails(w(FLASH))).code).toBe("BAD_RANGE");
    const e = await fails(drv.install({ kind: "nrf54", spans: [] }, ctx));
    expect(e.code).toBe("BAD_IMAGE");
    expect(hw.sessions).toBe(0);
  });
});

describe("eraseChip", () => {
  it("calls the stub's chip erase and marks the device interrupted afterwards", async () => {
    const { hw, drv, ctx } = setup();
    hw.flash.fill(1);
    await drv.eraseChip(ctx);
    expect(hw.erased).toBe(1);
    // later failures now report interrupted
    hw.writeError = new Error("boom");
    const e = await fails(drv.writeData([{ file: "bond.bin", data: new Uint8Array(0x8000) }], ctx));
    expect(e.state).toBe("interrupted");
  });
});

describe("reset and re-acquire", () => {
  it("hard-resets, re-acquires the port and checks the MAC on the next operation", async () => {
    const { hw, drv, ctx, port } = setup();
    await drv.identify(ctx);
    hw.onReset = () => {
      port.unplug();
      setTimeout(() => {
        port.replug();
      }, 20);
    };
    await drv.reset(ctx);
    expect(hw.resets).toBe(1);
    expect(hw.disconnects).toBe(1);
    await drv.read(["bond.bin"], ctx);
    expect(hw.sessions).toBe(2);
  });
  it("refuses to continue when a different device answers after the reset", async () => {
    const { hw, drv, ctx } = setup();
    await drv.identify(ctx);
    await drv.reset(ctx);
    hw.mac = "3c:dc:75:aa:bb:02";
    const e = await fails(drv.read(["bond.bin"], ctx));
    expect(e.code).toBe("DEVICE_CHANGED");
    expect(hw.disconnects).toBeGreaterThanOrEqual(2);
  });
  it("falls back to the picker when the port does not come back by itself", async () => {
    const { hw, drv, ctx, port, serial } = setup();
    await drv.identify(ctx);
    hw.onReset = () => {
      serial.granted.delete(port);
      port.unplug();
    };
    let asked = 0;
    ctx.ui.pickPort = (r) => {
      asked++;
      expect(r.filters).toEqual([{ usbVendorId: 0x303a, usbProductId: 0x1001 }]);
      return Promise.resolve(asPort(port));
    };
    await drv.reset(ctx);
    expect(asked).toBe(1);
  });
  it("close releases the session", async () => {
    const { hw, drv, ctx } = setup();
    await drv.identify(ctx);
    await drv.close();
    expect(hw.disconnects).toBe(1);
    await drv.close();
    expect(hw.disconnects).toBe(1);
  });
});

// ---- the board checks --------------------------------------------------------------------------

const WORD4 = 0x60007054;
const WORD5 = 0x60007058;
const MAC1 = "3c:dc:75:aa:bb:01";

/** A `b` as chosen, on hardware whose flash holds `flash` and whose eFuses say `psram`. */
function checked(
  b: BoardInfo,
  o: {
    flash?: Uint8Array;
    psram?: keyof typeof PSRAM_WORDS;
    em?: Partial<EspEm>;
  } = {},
): {
  hw: Hw;
  drv: Esp32s3;
  ctx: RunCtx;
  ac: AbortController;
  serial: FakeSerial;
  port: FakePort;
  picks: { purpose: string; filters: SerialPortFilter[] }[];
  logs: string[];
} {
  const boards = [...CHECKED, RAK3112];
  const hw = new Hw();
  hw.flash = o.flash ?? nodeFlash(b.flashSize, appFor(projectOf(b)));
  hw.sizeText = `${String(b.flashSize / MIB)}MB`;
  const size = b.embeddedPsram ?? 0;
  const [w4, w5] =
    PSRAM_WORDS[o.psram ?? (size === 0 ? "none" : size === 2 * MIB ? "2 MB" : "8 MB")];
  hw.regs.set(WORD4, w4);
  hw.regs.set(WORD5, w5);
  const id = b.usbIds?.[0] ?? { vid: 0x303a, pid: 0x1001 };
  const serial = new FakeSerial();
  const port = serial.add(id.vid, id.pid);
  const picks: { purpose: string; filters: SerialPortFilter[] }[] = [];
  const logs: string[] = [];
  const ac = new AbortController();
  const ctx: RunCtx = {
    signal: ac.signal,
    progress: () => undefined,
    log: (level, t) => logs.push(`${level}: ${t}`),
    ui: {
      pickPort: (r) => {
        picks.push(r);
        return Promise.resolve(asPort(port));
      },
      pickDrive: () => Promise.reject(new Error("unused")),
      instruct: () => Promise.reject(new Error("unused")),
      confirm: () => Promise.reject(new Error("unused")),
      chooseData: () => Promise.reject(new Error("unused")),
    },
  };
  const drv = new Esp32s3(
    b,
    {
      boards: () => boards,
      espTableKind: standInTableKind(boards),
      espChecks: standInChecks,
      ...o.em,
    },
    { broker: new PortBroker(asSerial(serial)), session: hw.factory, reacquireGraceMs: 20 },
  );
  return { hw, drv, ctx, ac, serial, port, picks, logs };
}

describe("PSRAM check", () => {
  it("matches each board's own chip and shows it", async () => {
    for (const b of CHECKED) {
      const { drv, ctx, hw } = checked(b);
      const id = await drv.identify(ctx);
      expect(
        id.facts.map((f) => f.label),
        b.name,
      ).toContain("PSRAM");
      expect(hw.regReads).toEqual([WORD4, WORD5]);
    }
  });
  it("refuses a contradiction before any flash is read, naming both look-alikes", async () => {
    const { drv, ctx, hw } = checked(V4, { psram: "none" });
    const e = await fails(drv.identify(ctx));
    expect(e.code).toBe("ESP_PSRAM_MISMATCH");
    expect(e.state).toBe("untouched");
    expect(e.message).toContain("Heltec WiFi LoRa 32 V3 or LilyGo T-Beam Supreme (SX1262)");
    expect(hw.reads).toEqual([]);
    expect(hw.writes).toEqual([]);
  });
  it("refuses a V4 image's board on a V4-R8 and the reverse", async () => {
    for (const [b, psram, name] of [
      [V4, "8 MB", "V4-R8"],
      [V4R8, "2 MB", "LoRa 32 V4,"],
    ] as const) {
      const { drv, ctx } = checked(b, { psram });
      const e = await fails(drv.connect(ctx));
      expect(e.code).toBe("ESP_PSRAM_MISMATCH");
      expect(e.message).toContain(name);
    }
  });
  it("takes a word with the top bit set, which esptool-js gives as a negative number", async () => {
    const seen: (number | undefined)[] = [];
    const { drv, ctx, hw } = checked(G2, {
      em: {
        espChecks: {
          ...standInChecks,
          espPsramCheck: (b, w4, w5) => {
            seen.push(w4, w5);
            return standInChecks.espPsramCheck(b, w4, w5);
          },
        },
      },
    });
    hw.regs.set(WORD4, 0x80000000 | (1 << 3) | 0);
    hw.regs.set(WORD5, -1);
    await drv.identify(ctx);
    expect(seen).toEqual([0x80000008, 0xffffffff]);
  });
  it("a word that cannot be read warns and goes on, and is never taken for zero", async () => {
    for (const [addr, bad] of [
      [WORD4, new Error("timeout")],
      [WORD5, new Error("timeout")],
      [WORD4, undefined],
      [WORD5, undefined],
      [WORD5, Number.NaN],
    ] as const) {
      // Read as zero, these would be a contradiction (or, on a V3, a false match).
      for (const b of [V4, V3]) {
        const { drv, ctx, hw, logs } = checked(b);
        hw.regs.set(addr, bad);
        const id = await drv.identify(ctx);
        expect(id.facts.find((f) => f.label === "PSRAM")?.value).toContain("Not read");
        expect(logs.some((l) => l.startsWith("warn: The chip's PSRAM could not be read"))).toBe(
          true,
        );
      }
    }
  });
  it("a cancel during the read cancels", async () => {
    const { drv, ctx, hw, ac } = checked(V4);
    hw.regs.set(WORD4, new Error("aborted"));
    const get = hw.regs.get.bind(hw.regs);
    hw.regs.get = (k) => {
      ac.abort();
      return get(k);
    };
    expect((await fails(drv.identify(ctx))).code).toBe("ABORTED");
  });
  it("reads no eFuse for a board without a known PSRAM, or with an em-web without the checks", async () => {
    const rak = checked(RAK3112);
    await rak.drv.identify(rak.ctx);
    expect(rak.hw.regReads).toEqual([]);
    const old = checked(asOldEm(RAK3112), { em: { espChecks: null } });
    const id = await old.drv.identify(old.ctx);
    expect(old.hw.regReads).toEqual([]);
    expect(id.espNode).toBeNull();
    expect(old.hw.reads).toEqual([{ addr: 0x8000, size: 0x1000 }]);
  });
});

describe("board gate at identify", () => {
  it("refuses to connect to a board that needs the checks when em-web has none", async () => {
    for (const b of [...CHECKED, ...CHECKED.map(asOldEm)]) {
      const { drv, ctx, hw } = checked(b, { em: { espChecks: null } });
      expect((await fails(drv.identify(ctx))).code, b.name).toBe("ESP_BOARD_UNCHECKED");
      expect(hw.sessions).toBe(0);
    }
  });
  it("reads the app otadata selects and says whose it is", async () => {
    const flash = nodeFlash(V3.flashSize, appFor(projectOf(V3)));
    flash.set(otaEntry(1), 0xd000);
    flash.set(otaEntry(2), 0xe000);
    flash.set(appFor(projectOf(SUPREME)), 0x3e0000); // ota_1 boots
    const { drv, ctx, hw } = checked(V3, { flash });
    const id = await drv.identify(ctx);
    expect(id.espNode).toMatchObject({
      layout: "ours",
      app: { kind: "marked", board: "lilygo-tbeam-supreme" },
      gate: "E_ESP_OTHER_BOARD",
    });
    expect(id.facts).toContainEqual({
      label: "Firmware made for",
      value: "LilyGo T-Beam Supreme (SX1262)",
    });
    expect(hw.reads.map((r) => r.addr)).toEqual([0x8000, 0xd000, 0xe000, 0x3e0000]);
  });
  it("a node marked for the board needs no look-alike warning; another does", async () => {
    const own = checked(V3);
    const labels = (await own.drv.identify(own.ctx)).facts.map((f) => f.label);
    expect(labels).not.toContain("Check the board");
    const foreign = checked(V3, { flash: new Uint8Array(V3.flashSize).fill(0xff) });
    const id = await foreign.drv.identify(foreign.ctx);
    expect(id.espNode?.layout).toBe("none");
    expect(id.facts.find((f) => f.label === "Check the board")?.value).toContain("Supreme");
  });
  it("a failed read of otadata or the app fails identify; the gate is not skipped", async () => {
    for (const at of [0xd000, 0x10000]) {
      const { hw, ctx, port, serial } = checked(V4);
      const inner = await hw.factory(asPort(port), { bridge: false });
      const read = inner.loader.readFlash.bind(inner.loader);
      inner.loader.readFlash = (addr, size, cb) =>
        addr === at ? Promise.reject(new Error("read failed")) : read(addr, size, cb);
      const drv = new Esp32s3(
        V4,
        { boards: () => [V4], espTableKind: standInTableKind([V4]), espChecks: standInChecks },
        {
          broker: new PortBroker(asSerial(serial)),
          session: () => Promise.resolve(inner),
        },
      );
      expect((await fails(drv.identify(ctx))).code).toBe("ESP_IDENTIFY_FAILED");
    }
  });
  it("connect shows the version from the same read", async () => {
    const { hw, drv, ctx } = checked(V4);
    const id = await drv.connect(ctx);
    expect(id.version).toMatchObject({ version: "1.19.0.1" });
    expect(hw.reads.map((r) => r.addr)).toEqual([0x8000, 0xd000, 0xe000, 0x10000]);
  });
});

describe("register reads", () => {
  /** esptool-js's own loader, answering each command with this value and status. */
  async function loader(value: number, status: number[]) {
    const m = await import("esptool-js");
    const l = new (checkedLoader(m))({
      transport: new m.Transport(asPort(new FakeSerial().add(0x303a, 0x1001))),
      baudrate: 115200,
      terminal: { clean: () => undefined, write: () => undefined, writeLine: () => undefined },
    });
    const ops: (number | null | undefined)[] = [];
    l.command = (op) => {
      ops.push(op);
      return Promise.resolve([value, Uint8Array.from(status)]);
    };
    return { l, ops };
  }
  it("give the value when the chip says the read worked", async () => {
    const { l, ops } = await loader(0x18, [0, 0]);
    await expect(l.readReg(WORD4)).resolves.toBe(0x18);
    expect(ops).toEqual([0x0a]);
  });
  it("fail when the chip says the read failed, or says nothing: never a 0", async () => {
    for (const status of [[1, 5], []]) {
      const { l } = await loader(0, status);
      await expect(l.readReg(WORD4)).rejects.toThrow();
    }
  });
});

describe("a session that broke", () => {
  it("is let go of after a timeout or a lost port, and the next try connects and compares the MAC", async () => {
    for (const [error, code] of [
      [Object.assign(new Error("slow"), { name: "TimeoutError" }), "ESP_TIMEOUT"],
      [new Error("Serial data stream stopped: Possible serial noise."), "SERIAL_LOST"],
      [new Error("boom"), "ESP_READ_FAILED"],
      [new DOMException("The device has been lost.", "NetworkError"), "SERIAL_LOST"],
    ] as const) {
      const { hw, drv, ctx } = setup();
      await drv.identify(ctx);
      hw.readError = error;
      expect((await fails(drv.read(["bond.bin"], ctx))).code).toBe(code);
      expect(hw.disconnects).toBe(1);
      await drv.read(["bond.bin"], ctx);
      expect(hw.sessions).toBe(2);
      hw.readError = error;
      await fails(drv.read(["bond.bin"], ctx));
      hw.mac = "3c:dc:75:aa:bb:02";
      expect((await fails(drv.read(["bond.bin"], ctx))).code).toBe("DEVICE_CHANGED");
    }
  });
  it("a Stop keeps the session: the link is fine", async () => {
    const { hw, drv, ctx, ac } = setup();
    await drv.identify(ctx);
    ac.abort();
    expect((await fails(drv.read(["bond.bin"], ctx))).code).toBe("ABORTED");
    expect(hw.disconnects).toBe(0);
  });
});

describe("an unplug", () => {
  it("drops the dead port after a failed connect on USB-Serial-JTAG", async () => {
    const hw = new Hw();
    const serial = new FakeSerial();
    const first = serial.add(0x303a, 0x1001);
    const used: unknown[] = [];
    const drv = new Esp32s3(
      board,
      { boards: () => [board], espTableKind: () => ({ kind: "ours" }), espChecks: null },
      {
        broker: new PortBroker(asSerial(serial)),
        session: (p, link) => {
          used.push(p);
          return hw.factory(p, link);
        },
      },
    );
    const { ctx } = setup();
    hw.connectError = new Error("The port is closed.");
    await fails(drv.identify(ctx));
    first.unplug();
    serial.granted.delete(first);
    const again = serial.add(0x303a, 0x1001);
    hw.connectError = null;
    await drv.identify(ctx);
    expect(used).toEqual([asPort(first), asPort(again)]);
  });
});

describe("behind a USB-UART bridge (Heltec V3)", () => {
  const EN = ["custom_reset", undefined, "D0|R1|W100|R0"];
  const RST = "Press RST to start its firmware again.";
  it("says to press RST when a broken link leaves the board in its loader", async () => {
    const a = checked(V3);
    await a.drv.identify(a.ctx);
    a.hw.readError = Object.assign(new Error("slow"), { name: "TimeoutError" });
    const e = await fails(a.drv.read(["bond.bin"], a.ctx));
    expect(e.message).toContain(`stopped answering. ${RST}`);
    a.hw.connectError = new Error("no answer");
    expect((await fails(a.drv.read(["bond.bin"], a.ctx))).message).toContain(`no answer. ${RST}`);
    const b = checked(G2);
    await b.drv.identify(b.ctx);
    b.hw.readError = new Error("boom");
    expect((await fails(b.drv.read(["bond.bin"], b.ctx))).message).not.toContain(RST);
  });
  it("does not say so when the flash may be partly written", async () => {
    const { drv, ctx, hw } = checked(V3);
    await drv.identify(ctx);
    hw.writeError = new Error("boom");
    const data = new Uint8Array(0x4000);
    const e = await fails(drv.writeData([{ file: "bond.bin", data }], ctx));
    expect(e.state).toBe("interrupted");
    expect(e.message).not.toContain(RST);
    hw.connectError = new Error("no sync");
    expect((await fails(drv.identify(ctx))).message).not.toContain(RST);
  });
  it("a refused board is started again; on USB-Serial-JTAG it is left as it is", async () => {
    const v3 = checked(V3, { psram: "8 MB" });
    const e = await fails(v3.drv.identify(v3.ctx));
    expect(e.code).toBe("ESP_PSRAM_MISMATCH");
    expect(e.message).toContain("told to start its firmware again");
    expect(v3.hw.resetModes).toEqual([EN]);
    expect(v3.hw.disconnects).toBe(1);
    const size = checked(V3);
    size.hw.sizeText = "16MB";
    expect((await fails(size.drv.identify(size.ctx))).code).toBe("ESP_FLASH_SIZE_MISMATCH");
    expect(size.hw.resetModes).toEqual([EN]);
    const chip = checked(V3);
    chip.hw.chipName = "ESP32";
    expect((await fails(chip.drv.identify(chip.ctx))).code).toBe("ESP_WRONG_CHIP");
    expect(chip.hw.resetModes).toEqual([EN]);
    const v4 = checked(V4, { psram: "none" });
    await fails(v4.drv.identify(v4.ctx));
    await v4.drv.startApp();
    expect(v4.hw.resetModes).toEqual([]);
  });
  it("startApp and close start the app, once, but not after a write that did not finish", async () => {
    const a = checked(V3);
    await a.drv.identify(a.ctx);
    await a.drv.startApp();
    await a.drv.close();
    expect(a.hw.resetModes).toEqual([EN]);
    const b = checked(V3);
    await b.drv.identify(b.ctx);
    await b.drv.close();
    expect(b.hw.resetModes).toEqual([EN]);
    const c = checked(V3);
    c.hw.corruptAfterWrite = true;
    const data = new Uint8Array(0x4000);
    await fails(c.drv.writeData([{ file: "bond.bin", data }], c.ctx));
    await c.drv.startApp();
    await c.drv.close();
    expect(c.hw.resetModes).toEqual([]);
  });
  it("reading for a backup does not start the app, so its data stays as backed up", async () => {
    const { drv, ctx, hw } = checked(V3);
    await drv.identify(ctx);
    await drv.read(["full.bin", "bond.bin", "lfs.bin"], ctx);
    await drv.identify(ctx);
    expect(hw.resetModes).toEqual([]);
    expect(hw.sessions).toBe(1);
  });
  it("asks for the CP2102, even with one remembered, and raises the baud after the stub", async () => {
    const { drv, ctx, picks, hw } = checked(V3);
    await drv.identify(ctx);
    expect(picks).toHaveLength(1);
    expect(picks[0]?.filters).toEqual([{ usbVendorId: 0x10c4, usbProductId: 0xea60 }]);
    expect(picks[0]?.purpose).toContain("CP2102 USB to UART Bridge");
    expect(hw.links).toEqual([{ bridge: true }]);
    expect(espLinkOptions({ bridge: true })).toEqual({
      baudrate: 460800,
      romBaudrate: 115200,
      serialOptions: { bufferSize: 16384 },
    });
    expect(espLinkOptions({ bridge: false })).toEqual({ baudrate: 115200, romBaudrate: 115200 });
  });
  it("resets through RTS and keeps the port: no wait, no second question", async () => {
    const { drv, ctx, picks, hw } = checked(V3);
    await drv.connect(ctx);
    expect(hw.resetModes).toEqual([["custom_reset", undefined, "D0|R1|W100|R0"]]);
    await drv.read(["bond.bin"], ctx);
    expect(picks).toHaveLength(1);
    expect(hw.sessions).toBe(2);
    expect(hw.disconnects).toBe(1);
  });
  it("still compares the MAC at every reconnect", async () => {
    const { drv, ctx, hw } = checked(V3);
    await drv.connect(ctx);
    hw.mac = "3c:dc:75:aa:bb:02";
    const e = await fails(drv.writeData([{ file: "bond.bin", data: new Uint8Array(0x4000) }], ctx));
    expect(e.code).toBe("DEVICE_CHANGED");
    expect(hw.writes).toEqual([]);
    // The next try may choose another port, and the first device is taken again.
    hw.mac = MAC1;
    await drv.read(["bond.bin"], ctx);
  });
  it("a failed connect gives the board's own way into download mode", async () => {
    const { drv, ctx, hw } = checked(G2);
    hw.connectError = new Error("no sync");
    expect((await fails(drv.identify(ctx))).message).toContain("press RESET, then release BOOT");
  });
  it("asks again after a failed connect", async () => {
    const { drv, ctx, hw, picks } = checked(V3);
    hw.connectError = new Error("no sync");
    const e = await fails(drv.identify(ctx));
    expect(e.code).toBe("ESP_CONNECT_FAILED");
    expect(e.message).toContain("hold BOOT while plugging in");
    hw.connectError = null;
    await drv.identify(ctx);
    expect(picks).toHaveLength(2);
  });
  it("USB-Serial-JTAG boards keep the hard reset and the port search", async () => {
    const { drv, ctx, hw, picks } = checked(G2);
    await drv.connect(ctx);
    expect(hw.resetModes).toEqual([["hard_reset"]]);
    expect(hw.links).toEqual([{ bridge: false }]);
    expect(picks).toEqual([]);
  });
});
