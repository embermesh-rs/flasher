import { describe, expect, it } from "vitest";
import { MEM_AP, Swd, dapjsFactory } from "../../../src/drivers/nrf54/swd";
import { DapUsbTransport, ProbeError, findDapInterface } from "../../../src/drivers/nrf54/usb";
import { FakeProbe, FakeTarget } from "./fake-dap";

async function open(t = new FakeTarget(), o: ConstructorParameters<typeof FakeProbe>[1] = {}) {
  const probe = new FakeProbe(t, o);
  const transport = new DapUsbTransport(probe);
  await transport.open();
  const dap = await dapjsFactory(transport);
  await dap.connect();
  const swd = new Swd(dap, transport.packetSize);
  return { t, probe, transport, dap, swd, idr: await swd.powerUp() };
}

describe("DapUsbTransport", () => {
  it("finds the v2 bulk interface among HID and CDC", async () => {
    const probe = new FakeProbe();
    expect(findDapInterface(probe.config)).toEqual({ interfaceNumber: 1, epOut: 3, epIn: 4 });
    const t = new DapUsbTransport(probe);
    await t.open();
    expect(t.packetSize).toBe(64);
    expect(t.packetCount).toBe(2);
    await t.close();
    expect(probe.opened).toBe(false);
  });

  it("refuses commands longer than a packet", async () => {
    const t = new DapUsbTransport(new FakeProbe());
    await t.open();
    await expect(t.write(new Uint8Array(65))).rejects.toBeInstanceOf(ProbeError);
  });

  it("refuses a probe without a v2 interface", async () => {
    const probe = new FakeProbe();
    probe.configuration = { ...probe.config, interfaces: probe.config.interfaces.slice(0, 1) };
    const t = new DapUsbTransport(probe);
    await expect(t.open()).rejects.toMatchObject({ code: "NRF54_NO_DAP" });
  });
});

describe("Swd", () => {
  it("powers up and reads DP IDR", async () => {
    const { idr } = await open();
    expect(idr).toBe(0x6ba0_2477);
  });

  it("selects the AP bank by hand for banked registers", async () => {
    const { swd } = await open();
    expect(await swd.readAp(2, 0xfc)).toBe(0x3288_0000); // CTRL-AP IDR, bank 0xF0
    expect(await swd.readAp(MEM_AP, 0xfc)).toBe(0x8477_0001);
    expect(await swd.readAp(2, 0x018)).toBe(0); // bank 0x10
    expect((await swd.readAp(MEM_AP, 0x00)) & 0x40).toBe(0x40); // CSW DeviceEn, bank 0
  });

  it("splits block reads and writes on 1 KiB TAR boundaries", async () => {
    const { t, swd } = await open();
    const start = 0x3f0; // 4 words before the first page boundary
    const n = 600; // runs across 0x400, 0x800 and 0xC00
    const words = new Uint32Array(n).map((_, i) => (i * 0x01010101 + 7) >>> 0);
    await swd.write32(0x5004_b500, 1); // RRAMC CONFIG: WEN, unbuffered
    await swd.writeWords(start, words);
    await swd.write32(0x5004_b500, 0);
    expect(await swd.readWords(start, n)).toEqual(words);
    expect(t.log.wraps).toBe(0);
    expect(t.log.tarWrites).toEqual(expect.arrayContaining([0x3f0, 0x400, 0x800, 0xc00]));
    for (const b of t.log.blocks) {
      expect((b.addr % 0x400) / 4 + b.count).toBeLessThanOrEqual(256);
      expect(b.count).toBeLessThanOrEqual(swd.blockWords);
    }
    expect(swd.blockWords).toBe(14);
  });

  it("models the 1 KiB wrap that an unsplit block would hit", async () => {
    const t = new FakeTarget();
    const { dap, swd } = await open(t);
    await swd.write32(0x5004_b500, 1); // RRAMC CONFIG: WEN, unbuffered; CSW is now set
    await dap.transfer([{ ap: true, read: false, reg: 0x04, value: 0x3f8 }]); // TAR
    await dap.writeDrw(new Uint32Array([1, 2, 3, 4])); // one block across 0x400, TAR set once
    expect(t.log.wraps).toBe(2);
    expect([...t.rram.subarray(0, 8)]).toEqual([3, 0, 0, 0, 4, 0, 0, 0]); // landed at 0x000
    expect([...t.rram.subarray(0x400, 0x404)]).toEqual([0xff, 0xff, 0xff, 0xff]);
  });

  it("drops its caches after a fault and recovers", async () => {
    const t = new FakeTarget();
    const { swd } = await open(t);
    t.locked = true;
    await expect(swd.read32(0)).rejects.toThrow(/Transfer/);
    t.locked = false;
    t.rram.set([1, 2, 3, 4], 0);
    expect(await swd.read32(0)).toBe(0x0403_0201);
  });
});
