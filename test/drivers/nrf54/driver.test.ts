import { afterEach, describe, expect, it, vi } from "vitest";
import { Nrf54, SECTOR } from "../../../src/drivers/nrf54/driver";
import { parseIntelHex } from "../../../src/drivers/nrf54/hex";
import { DeviceError } from "../../../src/drivers/types";
import { FakeProbe, FakeTarget } from "./fake-dap";
import { board, hexOf, makeCtx, pattern } from "./helpers";

const GPREGRET1 = 0x5010_e504;
const MARKER = 0x2003_9fec;
const BOND = 0x14_a000;
const LFS = 0x14_e000;

function make(t = new FakeTarget(), o: ConstructorParameters<typeof FakeProbe>[1] = {}) {
  const probe = new FakeProbe(t, o);
  const d = new Nrf54(board, {
    getDevice: () => Promise.resolve(probe),
    timing: { pollMs: 1, eraseAllTimeoutMs: 50 },
    sleep: () => Promise.resolve(),
  });
  return { t, probe, d };
}

async function rejects(p: Promise<unknown>): Promise<DeviceError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DeviceError) return e;
    throw e;
  }
  throw new Error("expected a DeviceError");
}

/** No block transfer crossed a 1 KiB page and TAR never wrapped. */
function noPageCrossing(t: FakeTarget): void {
  expect(t.log.wraps).toBe(0);
  for (const b of t.log.blocks) expect((b.addr % 0x400) / 4 + b.count).toBeLessThanOrEqual(256);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("identify", () => {
  it("reads the FICR device ID without writing or halting", async () => {
    const { t, probe, d } = make();
    const before = t.rram.slice();
    const id = await d.identify(makeCtx());
    expect(id.chip).toBe("nRF54L15");
    expect(id.deviceId).toBe("0123456789ABCDEF");
    expect(id.firmware).toBe("blank");
    expect(id.facts).toContainEqual({ label: "Debug access", value: "Open" });
    expect(id.facts).toContainEqual({ label: "Probe", value: "CMSIS-DAP v2, 64-byte packets" });
    expect(t.rram).toEqual(before);
    expect(t.log.commits).toBe(0);
    expect(t.halted).toBe(false);
    // The probe was already configured: selectConfiguration is not called again.
    expect(t.log.selectConfiguration).toBe(0);
    expect(probe.claimed.has(1)).toBe(true);
    await d.close();
    expect(probe.opened).toBe(false);
  });

  it("selects the configuration only when none is active", async () => {
    const { t, d } = make(new FakeTarget(), { configured: false });
    await d.identify(makeCtx());
    expect(t.log.selectConfiguration).toBe(1);
  });

  it("reads the DAP packet size little-endian", async () => {
    const { t, d } = make(new FakeTarget(), { packet: 512 });
    t.rram.set(pattern(0x4000, 3), BOND);
    const id = await d.identify(makeCtx());
    expect(id.facts).toContainEqual({ label: "Probe", value: "CMSIS-DAP v2, 512-byte packets" });
    const got = await d.read(["bond.bin"], makeCtx());
    expect(got.get("bond.bin")).toEqual(pattern(0x4000, 3));
    expect(Math.max(...t.log.blocks.map((b) => b.count))).toBe(126);
    noPageCrossing(t);
  });

  it("calls a programmed app area unknown", async () => {
    const { t, d } = make();
    t.rram.set([0x00, 0x80, 0x04, 0x20, 0x01, 0x02, 0x00, 0x00], 0);
    expect((await d.identify(makeCtx())).firmware).toBe("unknown");
  });

  it("reports a locked chip without a device ID", async () => {
    const t = new FakeTarget();
    t.locked = true;
    const { d } = make(t);
    const id = await d.identify(makeCtx());
    expect(id.deviceId).toBeNull();
    expect(id.firmware).toBe("unknown");
    expect(id.facts.find((f) => f.label === "Debug access")?.value).toMatch(/Locked/);
    const e = await rejects(d.read(["bond.bin"], makeCtx()));
    expect(e.code).toBe("NRF54_LOCKED");
    expect(e.state).toBe("untouched");
  });

  it("refuses a locked chip with erase protection as a blocker", async () => {
    const t = new FakeTarget();
    t.locked = true;
    t.eraseProtect = true;
    const { d } = make(t);
    const e = await rejects(d.identify(makeCtx()));
    expect(e.code).toBe("NRF54_ERASEPROTECT");
    expect(e.state).toBe("untouched");
    expect(e.message).toMatch(/Nothing was changed/);
  });

  it("refuses another chip family, part or RRAM size", async () => {
    const a = new FakeTarget();
    a.ctrlApIdr = 0x1288_0000;
    expect((await rejects(make(a).d.identify(makeCtx()))).code).toBe("NRF54_WRONG_CHIP");
    const b = new FakeTarget();
    b.part = 0x0005_4b10;
    expect((await rejects(make(b).d.identify(makeCtx()))).code).toBe("NRF54_WRONG_CHIP");
    const c = new FakeTarget();
    c.rramKb = 1012;
    expect((await rejects(make(c).d.identify(makeCtx()))).code).toBe("NRF54_RRAM_MISMATCH");
  });

  it("refuses a USB device that is not the probe", async () => {
    const { d } = make(new FakeTarget(), { pid: 0x0044 });
    expect((await rejects(d.identify(makeCtx()))).code).toBe("NRF54_WRONG_PROBE");
  });

  it("notices a different device after a reconnect", async () => {
    const { t, d } = make();
    const c = makeCtx();
    await d.identify(c);
    await d.reset(c);
    t.deviceId = [1, 2];
    expect((await rejects(d.identify(c))).code).toBe("DEVICE_CHANGED");
  });
});

describe("getting the probe", () => {
  it("fails clearly without WebUSB", async () => {
    vi.stubGlobal("navigator", {});
    const d = new Nrf54(board);
    expect((await rejects(d.identify(makeCtx()))).code).toBe("WEBUSB_UNSUPPORTED");
  });

  it("uses the one granted probe", async () => {
    const probe = new FakeProbe();
    vi.stubGlobal("navigator", { usb: { getDevices: () => Promise.resolve([probe]) } });
    const d = new Nrf54(board);
    expect((await d.identify(makeCtx())).deviceId).toBe("0123456789ABCDEF");
    await d.close();
  });

  it("needs the UI picker when no probe was granted", async () => {
    vi.stubGlobal("navigator", { usb: { getDevices: () => Promise.resolve([]) } });
    const d = new Nrf54(board);
    expect((await rejects(d.identify(makeCtx()))).code).toBe("WEBUSB_NO_PICKER");
  });
});

describe("read", () => {
  it("reads the backup files from their windows and halts the core", async () => {
    const { t, d } = make();
    const bond = pattern(0x4000, 1);
    const lfs = pattern(0x1_7000, 2);
    t.rram.set(bond, BOND);
    t.rram.set(lfs, LFS);
    const c = makeCtx();
    const got = await d.read(["bond.bin", "lfs.bin"], c);
    expect(got.get("bond.bin")).toEqual(bond);
    expect(got.get("lfs.bin")).toEqual(lfs);
    expect(t.halted).toBe(true);
    const last = c.steps[c.steps.length - 1];
    expect(last?.done).toBe(0x1_b000);
    expect(last?.total).toBe(0x1_b000);
    expect(t.log.maxCommand).toBeLessThanOrEqual(64);
    noPageCrossing(t);
    // A read-only job lets the core run again on close.
    await d.close();
    expect(t.halted).toBe(false);
  });

  it("reads full.bin", async () => {
    const { t, d } = make();
    const img = pattern(0x16_5000, 9);
    t.rram.set(img, 0);
    const got = await d.read(["full.bin"], makeCtx());
    expect(got.get("full.bin")).toEqual(img);
    noPageCrossing(t);
  });

  it("stops between windows when aborted", async () => {
    const { t, d } = make();
    const c = makeCtx({
      onProgress: (x) => {
        x.ac.abort();
      },
    });
    const e = await rejects(d.read(["lfs.bin"], c));
    expect(e.code).toBe("ABORTED");
    expect(e.state).toBe("untouched");
    const words = t.log.blocks.filter((b) => b.dir === "r").reduce((a, b) => a + b.count, 0);
    expect(words * 4).toBeLessThan(0x1_7000);
  });

  it("refuses files the board does not have", async () => {
    const { d } = make();
    expect((await rejects(d.read(["app.bin"], makeCtx()))).code).toBe("BAD_FILE");
  });

  it("maps a vanished probe to USB_LOST", async () => {
    const { probe, d } = make();
    const c = makeCtx({
      onProgress: () => {
        probe.lost = true;
      },
    });
    expect((await rejects(d.read(["lfs.bin"], c))).code).toBe("USB_LOST");
  });
});

describe("writeData / eraseData", () => {
  it("writes only the changed sectors, buffered, and reads them back", async () => {
    const { t, d } = make();
    const old = pattern(0x4000, 4);
    t.rram.set(old, BOND);
    const want = old.slice();
    want[0x2004] = (want[0x2004] ?? 0) ^ 0xff;
    const c = makeCtx();
    await d.writeData([{ file: "bond.bin", data: want }], c);
    expect(t.rram.subarray(BOND, BOND + 0x4000)).toEqual(want);
    expect(t.log.commits).toBe(1);
    expect(t.rramWriteEnabled).toBe(false);
    expect(c.logs).toContainEqual({ level: "info", text: "bond.bin: 1 of 4 sectors differed." });
    const writes = t.log.blocks.filter((b) => b.dir === "w");
    expect(writes.every((b) => b.addr >= BOND + 0x2000 && b.addr < BOND + 0x3000)).toBe(true);
    noPageCrossing(t);
  });

  it("writes files in the given order", async () => {
    const { t, d } = make();
    await d.writeData(
      [
        { file: "lfs.bin", data: pattern(0x1_7000, 5) },
        { file: "bond.bin", data: pattern(0x4000, 6) },
      ],
      makeCtx(),
    );
    const firstWrite = t.log.blocks.find((b) => b.dir === "w");
    expect(firstWrite?.addr).toBe(LFS);
    expect(t.rram.subarray(BOND, BOND + 0x4000)).toEqual(pattern(0x4000, 6));
  });

  it("fails the read-back check and leaves RRAMC writes disabled", async () => {
    const { t, d } = make();
    t.corruptNextCommit = true;
    const e = await rejects(
      d.writeData([{ file: "bond.bin", data: pattern(0x4000, 7) }], makeCtx()),
    );
    expect(e.code).toBe("NRF54_VERIFY_FAILED");
    expect(e.state).toBe("interrupted");
    expect(t.rramWriteEnabled).toBe(false);
    // After writes the core stays halted on close.
    await d.close();
    expect(t.halted).toBe(true);
  });

  it("checks sizes before connecting", async () => {
    const { t, d } = make();
    const e = await rejects(
      d.writeData([{ file: "bond.bin", data: new Uint8Array(10) }], makeCtx()),
    );
    expect(e.code).toBe("BAD_SIZE");
    expect(e.state).toBe("untouched");
    expect(t.log.tarWrites).toHaveLength(0);
  });

  it("erases by writing 0xFF and skips blank sectors", async () => {
    const { t, d } = make();
    t.rram.set(pattern(0x2000, 8), LFS + 0x1000);
    t.rram.set(pattern(0x1000, 8), BOND);
    await d.eraseData(["lfs.bin"], makeCtx());
    expect(t.rram.subarray(LFS, LFS + 0x1_7000).every((b) => b === 0xff)).toBe(true);
    expect(t.log.commits).toBe(2);
    expect(t.rram.subarray(BOND, BOND + 0x1000)).toEqual(pattern(0x1000, 8));
  });

  it("clears the boot marker after restoring full.bin", async () => {
    const { t, d } = make();
    t.mem.set(GPREGRET1, 0x5a);
    t.mem.set(MARKER, 0x1234);
    const img = new Uint8Array(0x16_5000).fill(0xff);
    img.set(pattern(0x3000, 10), 0x1000);
    await d.writeData([{ file: "full.bin", data: img }], makeCtx());
    expect(t.rram.subarray(0, 0x16_5000)).toEqual(img);
    expect(t.log.commits).toBe(3);
    expect(t.mem.get(GPREGRET1)).toBe(0);
    expect(t.mem.get(MARKER)).toBe(0);
  });
});

describe("install", () => {
  it("writes a release hex into the app area with padding, verify and marker clear", async () => {
    const { t, d } = make();
    t.rram.fill(0x11, 0, 0x6000); // an old image
    t.rram.set(pattern(0x4000, 12), BOND);
    t.mem.set(GPREGRET1, 0x5a);
    t.mem.set(MARKER, 0x1234);
    const a = pattern(0x1810, 13); // 0x0..0x1810: two sectors
    const b = pattern(0x20, 14); // inside the fourth sector
    const spans = parseIntelHex(
      hexOf([
        { addr: 0, data: a },
        { addr: 0x3100, data: b },
      ]),
    );
    expect(spans.map((s) => [s.addr, s.data.length])).toEqual([
      [0, 0x1810],
      [0x3100, 0x20],
    ]);
    const c = makeCtx();
    await d.install({ kind: "nrf54", spans }, c);
    expect(t.rram.subarray(0, 0x1810)).toEqual(a);
    expect(t.rram.subarray(0x1810, 0x2000).every((x) => x === 0xff)).toBe(true);
    expect(t.rram.subarray(0x2000, 0x3000).every((x) => x === 0x11)).toBe(true); // untouched sector
    expect(t.rram.subarray(0x3000, 0x3100).every((x) => x === 0xff)).toBe(true);
    expect(t.rram.subarray(0x3100, 0x3120)).toEqual(b);
    expect(t.rram.subarray(0x3120, 0x4000).every((x) => x === 0xff)).toBe(true);
    expect(t.rram.subarray(0x4000, 0x6000).every((x) => x === 0x11)).toBe(true);
    expect(t.rram.subarray(BOND, BOND + 0x4000)).toEqual(pattern(0x4000, 12));
    expect(t.mem.get(GPREGRET1)).toBe(0);
    expect(t.mem.get(MARKER)).toBe(0);
    expect(t.log.commits).toBe(3);
    expect(c.logs).toContainEqual({ level: "info", text: "Firmware: 3 of 3 sectors differed." });
    noPageCrossing(t);
  });

  it("refuses data outside the app area before touching the chip", async () => {
    const { t, d } = make();
    const e = await rejects(
      d.install({ kind: "nrf54", spans: [{ addr: BOND - 4, data: new Uint8Array(8) }] }, makeCtx()),
    );
    expect(e.code).toBe("BAD_IMAGE");
    expect(t.log.tarWrites).toHaveLength(0);
    const e2 = await rejects(
      d.install(
        {
          kind: "nrf54",
          spans: [
            { addr: 0, data: new Uint8Array(8) },
            { addr: 4, data: new Uint8Array(8) },
          ],
        },
        makeCtx(),
      ),
    );
    expect(e2.code).toBe("BAD_IMAGE");
  });

  it("refuses other image kinds", async () => {
    const { d } = make();
    const e = await rejects(d.install({ kind: "esp", writes: [], blankOtadata: null }, makeCtx()));
    expect(e.code).toBe("BAD_IMAGE");
  });

  it("refuses a locked chip", async () => {
    const t = new FakeTarget();
    t.locked = true;
    const { d } = make(t);
    const e = await rejects(
      d.install({ kind: "nrf54", spans: [{ addr: 0, data: new Uint8Array(SECTOR) }] }, makeCtx()),
    );
    expect(e.code).toBe("NRF54_LOCKED");
  });
});

describe("eraseChip", () => {
  it("unlocks a locked chip with ERASEALL and a hard reset", async () => {
    const t = new FakeTarget();
    t.locked = true;
    t.rram.fill(0x22, 0, 0x1000);
    const { d } = make(t);
    const c = makeCtx();
    await d.eraseChip(c);
    expect(t.log.eraseAllStarts).toBe(1);
    expect(t.log.ctrlResets).toEqual([2, 0]);
    expect(t.locked).toBe(false);
    expect(t.rram.subarray(0, 0x1000).every((x) => x === 0xff)).toBe(true);
    const id = await d.identify(c);
    expect(id.deviceId).toBe("0123456789ABCDEF");
    expect(id.firmware).toBe("blank");
  });

  it("pin-resets and retries after a failed attempt", async () => {
    const t = new FakeTarget();
    t.eraseAllPlan = [3, 1];
    const { d } = make(t);
    const c = makeCtx();
    await d.eraseChip(c);
    expect(t.log.eraseAllStarts).toBe(2);
    expect(t.log.ctrlResets).toEqual([4, 0, 2, 0]);
    expect(c.logs.some((l) => l.level === "warn" && /attempt 1/.test(l.text))).toBe(true);
  });

  it("gives up after three failed attempts", async () => {
    const t = new FakeTarget();
    t.eraseAllPlan = [3, 0, 3];
    const { d } = make(t);
    const e = await rejects(d.eraseChip(makeCtx()));
    expect(e.code).toBe("NRF54_ERASEALL_FAILED");
    expect(e.state).toBe("interrupted");
    expect(t.log.eraseAllStarts).toBe(3);
  });

  it("times out when the erase stays busy", async () => {
    const t = new FakeTarget();
    t.eraseAllBusyPolls = 1_000_000;
    const { d } = make(t);
    expect((await rejects(d.eraseChip(makeCtx()))).code).toBe("NRF54_TIMEOUT");
  });

  it("refuses with erase protection on and starts nothing", async () => {
    const t = new FakeTarget();
    t.eraseProtect = true;
    const { d } = make(t);
    const e = await rejects(d.eraseChip(makeCtx()));
    expect(e.code).toBe("NRF54_ERASEPROTECT");
    expect(e.state).toBe("untouched");
    expect(t.log.eraseAllStarts).toBe(0);
  });
});

describe("reset", () => {
  it("requests a system reset while still halted, then releases debug and the probe", async () => {
    const { t, probe, d } = make();
    const c = makeCtx();
    await d.writeData([{ file: "bond.bin", data: pattern(0x4000, 5) }], c);
    expect(t.halted).toBe(true);
    await d.reset(c);
    expect(t.halted).toBe(false);
    // The old image must not run between the RRAM writes and the reset.
    expect(t.log.debugEvents).toEqual(["dhcsr:a05f0003", "sysreset", "dhcsr:a05f0000"]);
    expect(t.log.sysResets).toBe(1);
    expect(probe.opened).toBe(false);
  });

  it("resets a running core without halting it first", async () => {
    const { t, d } = make();
    await d.reset(makeCtx());
    expect(t.log.debugEvents).toEqual(["sysreset", "dhcsr:a05f0000"]);
  });

  it("times out when the core never shows a reset", async () => {
    const t = new FakeTarget();
    const probe = new FakeProbe(t);
    const d = new Nrf54(board, {
      getDevice: () => Promise.resolve(probe),
      timing: { pollMs: 1, eraseAllTimeoutMs: 50, busPolls: 5 },
      sleep: () => Promise.resolve(),
    });
    // AIRCR writes that do nothing: S_RESET_ST never sets.
    const writeMem = t.writeMem.bind(t);
    t.writeMem = (a, v) => {
      if (a !== 0xe000_ed0c) writeMem(a, v);
    };
    const e = await rejects(d.reset(makeCtx()));
    expect(e.code).toBe("NRF54_TIMEOUT");
    expect(t.log.dhcsrWrites).toEqual([]);
  });

  it("tolerates an unacknowledged reset write when the debug port still answers", async () => {
    const t = new FakeTarget();
    t.aircrNoAck = true;
    const { d } = make(t);
    const c = makeCtx();
    await d.reset(c);
    expect(t.log.sysResets).toBe(1);
    expect(c.logs.some((l) => /not acknowledged/.test(l.text))).toBe(true);
  });

  it("resets a locked chip through the CTRL-AP", async () => {
    const t = new FakeTarget();
    t.locked = true;
    const { d } = make(t);
    await d.reset(makeCtx());
    expect(t.log.ctrlResets).toEqual([2, 0]);
  });
});

describe("SWD errors", () => {
  it("names a FAULT as a refused debug access", async () => {
    const { t, d } = make();
    const c = makeCtx();
    await d.identify(c);
    t.locked = true;
    const e = await rejects(d.read(["bond.bin"], c));
    expect(e.code).toBe("NRF54_READ_FAILED");
    expect(e.message).toMatch(/SWD FAULT/);
    expect(e.message).not.toMatch(/Clearing/);
  });
});
