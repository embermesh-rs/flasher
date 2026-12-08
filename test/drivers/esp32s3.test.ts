import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  Esp32s3,
  changedRuns,
  type EspLoaderLike,
  type EspSession,
  type EspSessionFactory,
} from "../../src/drivers/esp32s3";
import { md5Hex } from "../../src/drivers/md5";
import { DeviceError, type RunCtx } from "../../src/drivers/types";
import { PortBroker } from "../../src/transport/serial";
import type { BoardInfo, TableKind } from "../../src/wasm/types";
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
  flash = new Uint8Array(FLASH).fill(0xff);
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
  corruptAfterWrite = false;
  onReset: () => void = () => undefined;

  factory: EspSessionFactory = () => {
    this.sessions++;
    const loader: EspLoaderLike = {
      chip: { CHIP_NAME: this.chipName, readMac: () => Promise.resolve(this.mac) },
      main: () => {
        return this.connectError ? Promise.reject(this.connectError) : Promise.resolve("ok");
      },
      detectFlashSize: () => Promise.resolve(this.sizeText),
      readFlash: (addr, size, onPacket) => {
        this.reads.push({ addr, size });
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
      after: () => {
        this.resets++;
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
    },
  };
  const drv = new Esp32s3(
    board,
    { espTableKind: () => kind },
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
    hw.factory = async (port) => {
      const s = await read(port);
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
