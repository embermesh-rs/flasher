import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useFastClock } from "../../fast-clock";
import { setBoardData } from "../../../src/catalog/board-data";
import type { VerifiedImage } from "../../../src/catalog/manifest";
import {
  Nrf52,
  WIPE_EXT_TEXT,
  type Nrf52Options,
  type Nrf52Tools,
} from "../../../src/drivers/nrf52/driver";
import { crc16, makeInitPacket, parseInitPacket } from "../../../src/drivers/nrf52/dfupkg";
import {
  UNPLUG_OTHERS_TEXT,
  driveText,
  waitingInBootloaderText,
} from "../../../src/drivers/nrf52/hints";
import { DeviceError, type DeviceState, type RunCtx } from "../../../src/drivers/types";
import { putBackAfter } from "../../../src/ops/flash";
import { boardUsb } from "../../../src/transport/usb-ids";
import { loadBoardData } from "../../../src/wasm/em";
import type { BoardInfo } from "../../../src/wasm/types";
import * as em from "../../../vendor/em-web/em_web.js";
import { NRF_BOARD } from "../../board-pages";
import { loadEm } from "../../load-em";
import { verified } from "../../ops/verified";
import { asPort, asSerial } from "../../transport/fake-serial";
import { DEVICE_HEX, FakeBoard, dfuZip, type BoardOptions } from "./fake-nrf";
import { APP_TEXT, MESHCORE_TEXT, ZEPHCORE_TEXT, emImage, foreignImage, putImage } from "./images";

vi.mock("../../../src/config/keys", async () => (await import("../../ops/keys-mock")).mock);

beforeAll(() => {
  loadEm();
});

useFastClock();

function boardInfo(name: string): BoardInfo {
  const b = em.boards().find((x) => x.name === name);
  if (b === undefined) throw new Error(`no ${name}`);
  return b;
}

const RAK = "rak3401-1w";
const XIAO = "xiao-nrf52840";
const RAK_BOOT = { bootVid: 0x239a, bootPid: 0x00b3 };
const XIAO_BOOT = { bootVid: 0x2886, bootPid: 0x0044 };
const XIAO_INFO =
  "UF2 Bootloader 0.6.1 lib/nrfx (v2.0.0)\nModel: Seeed XIAO nRF52840\nBoard-ID: Seeed_XIAO_nRF52840\n";

const OPTS = (b: FakeBoard): Nrf52Options => ({
  serial: asSerial(b.serial),
  dfuTiming: {
    ackTimeoutMs: 40,
    startAckTimeoutMs: 40,
    pageWriteMs: 0,
    pageEraseMs: 0,
    minEraseWaitMs: 0,
    frameGapMs: 0,
  },
  maintTimeouts: { replyMs: 150, writeMs: 150, extShaMs: 400, tries: 3, gapMs: 5 },
  touch: { holdMs: 0, settleMs: 0 },
  portGraceMs: 60,
  goneMs: 60,
  versionQuery: { budgetMs: 150, quietMs: 0 },
});

async function maintTool(fb: FakeBoard, board = fb.board.name): Promise<Nrf52Tools> {
  const [img] = await verified([
    {
      path: `tools/${board}_maint-ota.zip`,
      bytes: dfuZip(fb.maintBin),
      kind: "maint-dfu",
      board,
      role: null,
    },
  ]);
  if (!img) throw new Error("no image");
  return { maint: () => Promise.resolve(img) };
}

async function setup(
  name = RAK,
  o: Partial<BoardOptions> = {},
): Promise<{ fb: FakeBoard; d: Nrf52; ctx: RunCtx; t: ReturnType<FakeBoard["ctx"]> }> {
  const fb = new FakeBoard(boardInfo(name), { ...(name === XIAO ? XIAO_BOOT : RAK_BOOT), ...o });
  if (name === XIAO) {
    fb.infoText = XIAO_INFO;
    fb.maintBoard = "xiao";
  }
  const d = new Nrf52(fb.board, em, await maintTool(fb), OPTS(fb));
  const t = fb.ctx();
  return { fb, d, ctx: t.ctx, t };
}

async function failure(p: Promise<unknown>): Promise<DeviceError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DeviceError) return e;
    throw e;
  }
  throw new Error("expected a DeviceError");
}

function expectState(e: DeviceError, state: DeviceState): void {
  expect(e.state, `${e.code}: ${e.message}`).toBe(state);
}

function flip(b: Uint8Array, i: number): void {
  b[i] = (b[i] ?? 0) ^ 0xff;
}

const writes = (fb: FakeBoard): number => fb.requests.filter((r) => r.cmd === 3).length;

// The RAK's OTAFIX ids: UF2 mode 239a:0029, serial-only mode 239a:002a (usb-ids.ts).
const MESHCORE = {
  appVid: 0x239a,
  appPid: 0x8029,
  appGranted: false,
  bootPid: 0x0029,
  serialOnlyPid: 0x002a,
  touchTo: "serial" as const,
};

describe("identify", () => {
  it("touches an EmberMesh app, reads the drive, and writes nothing", async () => {
    const { fb, d, ctx } = await setup();
    const seen: { current: Uint8Array | null } = { current: null };
    const pick = fb.ui.pickDrive.bind(fb.ui);
    fb.ui.pickDrive = async (r) => {
      const got = await pick(r);
      seen.current = got.currentUf2;
      return got;
    };
    const id = await d.identify(ctx);
    expect(id.firmware).toBe("embermesh");
    expect(id.deviceId).toBeNull();
    expect(id.facts).toContainEqual({ label: "Board-ID", value: "RAK4631-R" });
    expect(id.facts).toContainEqual({ label: "App", value: "EmberMesh (USB 2fe3:0006)" });
    expect(id.source).toBe(
      "web flasher; bootloader=UF2 Bootloader 0.9.2; board-id=RAK4631-R; model=RAK4631",
    );
    expect(fb.touches).toBe(1);
    // The app port was granted already: one picker for the bootloader port, one for the drive.
    expect(fb.picks.map((p) => p.got)).toEqual(["boot"]);
    expect(fb.drives).toBe(1);
    expect(fb.dfus).toHaveLength(0);
    expect(fb.requests).toHaveLength(0);
    expect(seen.current).not.toBeNull();
    expect((seen.current ?? new Uint8Array(1)).every((b) => b === 0)).toBe(true);
    // A second identify while in the bootloader reads the drive again (a board swapped while
    // connected must be seen), without touching anything.
    await d.identify(ctx);
    expect(fb.touches).toBe(1);
    expect(fb.drives).toBe(2);
  });

  it("offers only the board's app and bootloader ports when it has to ask", async () => {
    const seen: SerialPortFilter[][] = [];
    const { fb, d, ctx } = await setup(XIAO, { appGranted: false });
    const pick = fb.ui.pickPort.bind(fb.ui);
    fb.ui.pickPort = (r) => {
      seen.push(r.filters);
      return pick(r);
    };
    const id = await d.identify(ctx);
    expect(id.firmware).toBe("embermesh");
    const usb = boardUsb(XIAO);
    expect(seen[0]).toEqual([...(usb?.app ?? []), ...(usb?.bootloader ?? [])]);
    expect(fb.picks[0]?.purpose).toContain("double-press");
  });

  it("says to unplug other nodes at the first port chooser and at the drive", async () => {
    const { fb, d, ctx } = await setup(XIAO, { appGranted: false });
    const drive = fb.ui.pickDrive.bind(fb.ui);
    let atDrive = "";
    fb.ui.pickDrive = (r) => {
      atDrive = r.purpose;
      return drive(r);
    };
    await d.identify(ctx);
    const says =
      "Unplug other nodes of the same kind first: the browser cannot tell them apart.\n\n";
    expect(fb.picks[0]?.purpose).toContain(`then press Connect. ${says}If it runs`);
    expect(atDrive).toContain(`to confirm the board.\n\n${says}No drive?`);
  });

  it("does not offer a foreign app's port: its bootloader (double-tap) is the way in", async () => {
    const { fb, d, ctx } = await setup(XIAO, { appVid: 0x1234, appPid: 0x8044, appGranted: false });
    const e = await failure(d.identify(ctx));
    expectState(e, "untouched");
    expect(fb.touches).toBe(0);
    fb.doubleTap();
    const id = await d.identify(ctx);
    expect(id.firmware).toBe("unknown");
  });

  it("refuses a drive that names another board, in the bootloader with nothing written", async () => {
    const { fb, d, ctx } = await setup();
    fb.infoText = XIAO_INFO;
    const e = await failure(d.identify(ctx));
    expect(e.code).toBe("E_BOOT_OTHER_BOARD");
    expectState(e, "in-bootloader");
    expect(fb.dfus).toHaveLength(0);
  });

  it("accepts an unknown Board-ID with a warning and says so in the facts", async () => {
    const { fb, d, ctx, t } = await setup();
    fb.infoText = "UF2 Bootloader 0.9.2\nModel: Tracker 9000\nBoard-ID: Tracker-9000\n";
    const id = await d.identify(ctx);
    expect(id.facts).toContainEqual({
      label: "Board-ID",
      value: "Tracker-9000 (not one known for this board)",
    });
    expect(t.logs.some((l) => l.level === "warn" && l.text.includes("Tracker-9000"))).toBe(true);
  });

  it("still knows the EmberMesh app on a re-identify in the bootloader when the drive is unchanged", async () => {
    // Connect leaves the board in its bootloader; the next run's identify sees no app port.
    const { d, ctx } = await setup(XIAO);
    expect((await d.identify(ctx)).firmware).toBe("embermesh");
    const again = await d.identify(ctx);
    expect(again.firmware).toBe("embermesh");
  });

  it("forgets the EmberMesh app when the drive changed between identifies", async () => {
    const { fb, d, ctx } = await setup(XIAO);
    expect((await d.identify(ctx)).firmware).toBe("embermesh");
    const at = fb.appArea.findIndex((b) => b !== 0xff);
    fb.appArea[at] = (fb.appArea[at] ?? 0) ^ 0x01;
    expect((await d.identify(ctx)).firmware).toBe("unknown");
  });

  it("says whether the app area proves an app, from the bytes and from what it saw running", async () => {
    const mesh = { ...MESHCORE, appGranted: true };
    const { fb, d, ctx } = await setup(RAK, mesh);
    putImage(fb.appArea, foreignImage(fb.board.app.addr, 70_000, 9, MESHCORE_TEXT));
    const proven = { proven: true, name: "MeshCore" };
    expect((await d.identify(ctx)).app).toEqual(proven);
    // Left in the bootloader by this driver: the very bytes it saw running are still there.
    expect((await d.identify(ctx)).app).toEqual(proven);
    // A new connection has not seen them run.
    const later = new Nrf52(fb.board, em, await maintTool(fb), OPTS(fb));
    expect((await later.identify(ctx)).app).toEqual({
      proven: false,
      why: "not-seen-running",
      name: "MeshCore",
    });
    // Nor has this one, once they changed.
    fb.appArea[60_000] = (fb.appArea[60_000] ?? 0) ^ 1;
    expect((await d.identify(ctx)).app).toMatchObject({ proven: false });
  });

  it("proves nothing while the maint tool runs, though it remembers the app it replaced", async () => {
    const { fb, d, ctx } = await setup(XIAO);
    expect((await d.identify(ctx)).app).toMatchObject({ proven: true });
    await d.read(["bond.bin"], ctx);
    expect(fb.now).toBe("maint");
    expect((await d.identify(ctx)).app).toEqual({ proven: false, why: "maint" });
    const later = new Nrf52(fb.board, em, await maintTool(fb), OPTS(fb));
    expect((await later.identify(ctx)).app).toEqual({ proven: false, why: "maint" });
  });

  it("names half an app as that, and never puts it back", async () => {
    const { fb, d, ctx, t } = await setup(XIAO, { start: "boot", bootGranted: true });
    fb.appArea.fill(0xff, 20_000, 53_248);
    const id = await d.identify(ctx);
    expect(id.app).toEqual({ proven: false, why: "cut-off" });
    expect(id.facts).toContainEqual({
      label: "App",
      value: "Only half written (an earlier run did not finish)",
    });
    await d.read(["bond.bin"], ctx);
    await d.reset(ctx);
    expect(d.leftWithoutApp).toBe("maint");
    expect(t.logs.some((l) => l.text.includes("There is no app to put back"))).toBe(true);
    expect(fb.dfus).toHaveLength(1);
  });

  it("does not touch a board already in its bootloader, and cannot name its app", async () => {
    const { fb, d, ctx } = await setup(XIAO, { start: "boot", bootGranted: true });
    const id = await d.identify(ctx);
    expect(id.firmware).toBe("unknown");
    expect(fb.touches).toBe(0);
    expect(fb.picks).toHaveLength(0);
  });

  it("asks whether a vendor-only match is the bootloader before treating it as one", async () => {
    const { fb, d, ctx } = await setup(RAK, { start: "boot" });
    const id = await d.identify(ctx);
    expect(fb.confirms).toEqual(["Is the board in its bootloader?"]);
    // Its no is an answer, not a cancel.
    expect(fb.confirmButtons).toEqual([["No", "Yes, in its bootloader"]]);
    expect(fb.touches).toBe(0);
    expect(id.firmware).toBe("unknown");
  });

  it("calls an erased app area blank", async () => {
    const { fb, d, ctx } = await setup();
    fb.appArea.fill(0xff);
    expect((await d.identify(ctx)).firmware).toBe("blank");
  });

  it("reports the maint tool when the board was left running it", async () => {
    const { fb, d, ctx } = await setup(RAK, { start: "maint", maintGranted: true });
    fb.appArea.set(fb.maintBin, 0);
    const id = await d.identify(ctx);
    expect(id.firmware).toBe("maint");
    expect(fb.requests.map((r) => r.cmd)).toEqual([5]);
    expect(fb.touches).toBe(0);
  });

  it("is untouched when cancelled before it starts or when the user cancels a picker", async () => {
    const { fb, d } = await setup();
    const ac = new AbortController();
    ac.abort();
    const e = await failure(d.identify(fb.ctx(ac.signal).ctx));
    expectState(e, "untouched");
    expect(fb.touches).toBe(0);

    // Cancelled at the bootloader port picker: the touch already sent the board there.
    const s = await setup();
    s.fb.cancelPick = true;
    const e2 = await failure(s.d.identify(s.ctx));
    expectState(e2, "in-bootloader");
    expect(s.fb.now).toBe("boot");
    // Cancelled at the first picker (nothing granted): untouched.
    const u = await setup(XIAO, { appGranted: false });
    u.fb.cancelPick = true;
    expectState(await failure(u.d.identify(u.ctx)), "untouched");
  });
});

describe("connect", () => {
  it("reads the app port's USB ids only: no touch, no drive, no DFU, no maint", async () => {
    const { fb, d, ctx } = await setup();
    const id = await d.connect(ctx);
    expect(id.firmware).toBe("embermesh");
    expect(id.deviceId).toBeNull();
    expect(id.facts).toContainEqual({ label: "Port", value: "USB 2fe3:0006" });
    expect(id.facts).toContainEqual({ label: "Board-ID", value: "Checked when an action starts" });
    expect(id.facts).toContainEqual({ label: "Device ID", value: "Checked when an action starts" });
    // The app port was granted already: nothing to pick.
    expect(fb.picks).toEqual([]);
    expect(fb.touches).toBe(0);
    expect(fb.drives).toBe(0);
    expect(fb.dfus).toHaveLength(0);
    expect(fb.requests).toHaveLength(0);
    expect(fb.now).toBe("app");
    expect(d.identity).toBeNull();
    // This fake app never answers the CLI: the version is not reported, Connect still works.
    expect(id.version).toBeNull();
    expect(id.facts).toContainEqual({
      label: "Firmware",
      value: "EmberMesh, version not reported",
    });
  });

  it("shows the version the app reports, opening the app port at 115200 only", async () => {
    const { fb, d, ctx } = await setup(RAK, { appPid: 0x0004 });
    const got: string[] = [];
    let line = "";
    fb.appPort.onBytes = (b) => {
      for (const c of b) {
        if (c !== 0x0d) {
          line += String.fromCharCode(c);
          continue;
        }
        got.push(line);
        if (line === "ver") {
          fb.appPort.send(
            new TextEncoder().encode("ver\r\n  -> EmberMesh v1.19.0.1 (Build: 7 Dec 2026)\r\n"),
          );
        }
        line = "";
      }
    };
    const id = await d.connect(ctx);
    expect(id.firmware).toBe("embermesh");
    expect(id.version).toEqual({
      product: "EmberMesh",
      version: "1.19.0.1",
      build: "7 Dec 2026",
      role: "repeater",
    });
    expect(id.facts).toContainEqual({ label: "Firmware", value: "EmberMesh 1.19.0.1 (repeater)" });
    expect(id.facts.filter((f) => f.label === "Firmware" || f.label === "App")).toHaveLength(1);
    // PID 0x0004 is the repeater: only `ver` was sent. The node stayed in its app.
    expect(got).toEqual(["ver"]);
    expect(fb.appPort.openCalls.map((o) => o.baudRate)).toEqual([115200]);
    expect(fb.appPort.opened).toBe(false);
    expect(fb.touches).toBe(0);
    expect(fb.now).toBe("app");
  });

  it("skips the query when it is switched off", async () => {
    const { fb } = await setup();
    const d = new Nrf52(fb.board, em, await maintTool(fb), {
      ...OPTS(fb),
      versionQuery: false,
    });
    const id = await d.connect(fb.ctx().ctx);
    expect(id.version).toBeNull();
    expect(fb.appPort.openCalls).toEqual([]);
  });

  it("asks for the port once when none is granted, with the app, maint and bootloader filters", async () => {
    const seen: SerialPortFilter[][] = [];
    const { fb, d, ctx } = await setup(XIAO, { appGranted: false });
    const pick = fb.ui.pickPort.bind(fb.ui);
    fb.ui.pickPort = (r) => {
      seen.push(r.filters);
      return pick(r);
    };
    const id = await d.connect(ctx);
    expect(fb.picks[0]?.purpose).toContain(UNPLUG_OTHERS_TEXT);
    expect(id.firmware).toBe("embermesh");
    expect(seen).toHaveLength(1);
    const usb = boardUsb(XIAO);
    if (usb === null) throw new Error("no usb ids");
    expect(seen[0]).toEqual([...usb.app, ...usb.maint, ...usb.bootloader]);
    expect(fb.touches).toBe(0);
    expect(fb.drives).toBe(0);
  });

  it("says so when the board is already in its bootloader, still without reading the drive", async () => {
    const { fb, d, ctx } = await setup(RAK, {
      start: "boot",
      bootGranted: true,
      appGranted: false,
    });
    const id = await d.connect(ctx);
    expect(id.firmware).toBe("unknown");
    expect(id.facts).toContainEqual({
      label: "Firmware",
      value: "Not running: the board is in its bootloader",
    });
    // Nothing is asked of a bootloader port.
    expect(id.version).toBeUndefined();
    expect(fb.bootPort.openCalls).toEqual([]);
    expect(fb.drives).toBe(0);
    expect(fb.touches).toBe(0);
  });

  it("the full identify after Connect sees the app's USB ids and touches the node then", async () => {
    const { fb, d, ctx } = await setup();
    await d.connect(ctx);
    const id = await d.identify(ctx);
    expect(id.firmware).toBe("embermesh");
    expect(id.facts).toContainEqual({ label: "App", value: "EmberMesh (USB 2fe3:0006)" });
    expect(fb.touches).toBe(1);
    expect(fb.drives).toBe(1);
    expect(d.identity?.firmware).toBe("embermesh");
  });

  it("a closed chooser is a cancel, and nothing was touched", async () => {
    const { fb, d, ctx } = await setup(XIAO, { appGranted: false });
    fb.ui.pickPort = () => Promise.reject(new Error("closed"));
    await expect(d.connect(ctx)).rejects.toMatchObject({ code: "CONNECT_FAILED" });
    expect(fb.touches).toBe(0);
  });
});

describe("read", () => {
  it("reads every file once through maint and app.bin from the drive", async () => {
    const { fb, d, ctx, t } = await setup();
    const id = await d.identify(ctx);
    const app = fb.appArea.slice();
    const lfs = fb.regions.get(2)?.slice();
    const bond = fb.regions.get(1)?.slice();
    const got = await d.read(["lfs.bin", "bond.bin", "app.bin"], ctx);
    expect([...got.keys()]).toEqual(["lfs.bin", "bond.bin", "app.bin"]);
    expect(got.get("lfs.bin")).toEqual(lfs);
    expect(got.get("bond.bin")).toEqual(bond);
    expect(got.get("app.bin")).toEqual(app);
    expect(d.deviceId).toBe(DEVICE_HEX);
    expect((await d.identify(ctx)).deviceId).toBe(DEVICE_HEX);
    expect(id.deviceId).toBeNull();
    expect(fb.dfus).toHaveLength(1);
    expect(fb.dfus[0]?.bin).toEqual(fb.maintBin);
    // One SHA-256 per file, over the whole file.
    expect(fb.requests.filter((r) => r.cmd === 4).map((r) => [r.region, r.len])).toEqual([
      [2, 0x20000],
      [1, 0x4000],
    ]);
    expect(t.progress.some((p) => p.step === "Reading lfs.bin")).toBe(true);

    // The second read reuses maint: no DFU, no picker.
    const picks = fb.picks.length;
    const again = await d.read(["lfs.bin", "bond.bin"], ctx);
    expect(again.get("lfs.bin")).toEqual(lfs);
    expect(fb.dfus).toHaveLength(1);
    expect(fb.picks.length).toBe(picks);
    expect(fb.picks.map((p) => p.got)).toEqual(["boot", "maint"]);
    expect(writes(fb)).toBe(0);
  });

  it("reads the external flash of a board that has one", async () => {
    const { fb, d, ctx } = await setup(XIAO, { appGranted: true });
    await d.identify(ctx);
    const got = await d.read(["ext.bin"], ctx);
    expect(got.get("ext.bin")).toEqual(fb.regions.get(3));
    expect(fb.requests.filter((r) => r.cmd === 4).map((r) => r.region)).toEqual([3]);
  });

  it("reads app.bin alone without starting maint, and wants identify first", async () => {
    const { fb, d, ctx } = await setup();
    expect((await failure(d.read(["app.bin"], ctx))).code).toBe("NOT_IDENTIFIED");
    await d.identify(ctx);
    await d.read(["app.bin"], ctx);
    expect(fb.dfus).toHaveLength(0);
    await d.close();
    expect((await failure(d.read(["app.bin"], ctx))).code).toBe("NOT_IDENTIFIED");
  });

  it("stops between frames when cancelled, in maint", async () => {
    const { fb, d } = await setup();
    const ac = new AbortController();
    const t = fb.ctx(ac.signal);
    const ctx: RunCtx = {
      ...t.ctx,
      progress: (p) => {
        if (p.step === "Reading lfs.bin" && p.done >= 0x4000) ac.abort();
      },
    };
    await d.identify(ctx);
    const e = await failure(d.read(["lfs.bin"], ctx));
    expect(e.code).toBe("ABORTED");
    expectState(e, "in-maint");
    expect(fb.requests.filter((r) => r.cmd === 2).length).toBeLessThan(10);
  });

  it("refuses a maint that reports another device than the one it read before", async () => {
    const { fb, d, ctx } = await setup();
    await d.identify(ctx);
    await d.read(["bond.bin"], ctx);
    fb.deviceId = Uint8Array.of(1, 1, 1, 1, 1, 1, 1, 1);
    const e = await failure(d.read(["bond.bin"], ctx));
    expect(e.code).toBe("DEVICE_CHANGED");
    expect(e.message).toContain("0101010101010101");
    expectState(e, "in-maint");
    expect(d.deviceId).toBeNull();
  });

  it("expectDevice: maint INFO refuses another chip before anything is read", async () => {
    const { fb, d, ctx } = await setup();
    await d.identify(ctx);
    d.expectDevice("FEDCBA9876543210");
    const e = await failure(d.read(["bond.bin"], ctx));
    expect(e.code).toBe("DEVICE_CHANGED");
    expect(fb.requests.map((r) => r.cmd)).toEqual([1]);
    expect(d.deviceId).toBeNull();
  });

  it("expectDevice of the right chip: learnDeviceId confirms it", async () => {
    const { d, ctx } = await setup();
    await d.identify(ctx);
    d.expectDevice("0123456789abcdef");
    expect(d.deviceId).toBeNull();
    expect(await d.learnDeviceId(ctx)).toBe("0123456789ABCDEF");
    expect(d.deviceId).toBe("0123456789ABCDEF");
  });

  it("drops the device id when the drive is read again, and warns when it shows another board", async () => {
    const { fb, d, ctx, t } = await setup();
    await d.identify(ctx);
    await d.read(["bond.bin"], ctx);
    expect(d.deviceId).toBe("0123456789ABCDEF");
    await d.reset(ctx);
    // Another board with another app is plugged in, in its bootloader.
    fb.appArea.fill(0x5a, 0, 4096);
    fb.deviceId = Uint8Array.of(9, 9, 9, 9, 9, 9, 9, 9);
    fb.doubleTap();
    const id = await d.identify(ctx);
    expect(id.deviceId).toBeNull();
    expect(d.deviceId).toBeNull();
    expect(await d.learnDeviceId(ctx)).toBe("0909090909090909");

    // Without a write of its own in between, a drive that differs is called out.
    const s = await setup();
    await s.d.identify(s.ctx);
    s.fb.appArea.fill(0x5a, 0, 4096);
    await s.d.identify(s.ctx);
    expect(s.t.logs.some((l) => l.level === "warn" && l.text.includes("different board"))).toBe(
      true,
    );
    expect(t.logs.some((l) => l.text.includes("different board"))).toBe(false);
  });

  it("refuses a maint image that is not this board's", async () => {
    const fb = new FakeBoard(boardInfo(RAK), RAK_BOOT);
    const d = new Nrf52(fb.board, em, await maintTool(fb, XIAO), OPTS(fb));
    const { ctx } = fb.ctx();
    await d.identify(ctx);
    const e = await failure(d.read(["bond.bin"], ctx));
    expect(e.code).toBe("MAINT_IMAGE");
    expectState(e, "in-bootloader");
    expect(fb.dfus).toHaveLength(0);

    const lookalike: unknown = { verified: true, entry: {}, bytes: new Uint8Array(0) };
    const fake: Nrf52Tools = { maint: () => Promise.resolve(lookalike as VerifiedImage) };
    const d2 = new Nrf52(fb.board, em, fake, OPTS(fb));
    const e2 = await failure(d2.read(["bond.bin"], fb.ctx().ctx));
    expect(e2.code).toBe("MAINT_IMAGE");
  });
});

describe("writeData and eraseData", () => {
  it("writes changed sectors only, rewrites after a lost WRITE_SECTOR reply, and verifies", async () => {
    const { fb, d, ctx, t } = await setup();
    await d.identify(ctx);
    const lfs = (fb.regions.get(2) ?? new Uint8Array(0)).slice();
    const bond = (fb.regions.get(1) ?? new Uint8Array(0)).slice();
    flip(lfs, 0x2000 + 3);
    flip(bond, 0);
    flip(bond, 0x3fff);
    fb.dropWriteReplies = 1;
    await d.writeData(
      [
        { file: "bond.bin", data: bond },
        { file: "lfs.bin", data: lfs },
      ],
      ctx,
    );
    expect(fb.regions.get(1)).toEqual(bond);
    expect(fb.regions.get(2)).toEqual(lfs);
    const w = fb.requests.filter((r) => r.cmd === 3).map((r) => [r.region, r.offset]);
    // bond sector 0 twice (its reply was lost), bond sector 3, lfs sector 2.
    expect(w).toEqual([
      [1, 0],
      [1, 0],
      [1, 0x3000],
      [2, 0x2000],
    ]);
    // The rewritten sector was confirmed on its own.
    expect(fb.requests).toContainEqual({ cmd: 4, region: 1, offset: 0, len: 4096 });
    expect(t.logs.some((l) => l.text.includes("writing it again"))).toBe(true);
  });

  it("erases with 0xFF sectors and checks the region is blank", async () => {
    const { fb, d, ctx } = await setup();
    await d.identify(ctx);
    await d.eraseData(["bond.bin", "lfs.bin"], ctx);
    expect(fb.regions.get(1)?.every((b) => b === 0xff)).toBe(true);
    expect(fb.regions.get(2)?.every((b) => b === 0xff)).toBe(true);
    // 9000 bytes of data at the start of each region: 3 sectors each.
    expect(writes(fb)).toBe(6);
    expect(fb.requests).toContainEqual({ cmd: 4, region: 2, offset: 0, len: 0x20000 });
  });

  it("asks for a power cycle when maint refuses writes, then writes", async () => {
    const { fb, d, ctx } = await setup();
    await d.identify(ctx);
    fb.wdtMs = 100;
    fb.writeDisabled = true;
    await d.eraseData(["bond.bin"], ctx);
    expect(fb.instructions).toEqual(["Power-cycle the board"]);
    expect(fb.regions.get(1)?.every((b) => b === 0xff)).toBe(true);
  });

  it("stops with the power-cycle hint when the refusal stays, before any write", async () => {
    const { fb, d, ctx } = await setup();
    await d.identify(ctx);
    fb.wdtMs = 100;
    fb.writeDisabled = true;
    fb.powerCycleClears = false;
    const e = await failure(d.eraseData(["bond.bin"], ctx));
    expect(e.code).toBe("MAINT_WRITE_DISABLED");
    expect(e.message).toContain("100 ms");
    expect(e.message).toContain("Power-cycle");
    expectState(e, "in-maint");
    expect(writes(fb)).toBe(0);
  });

  it("refuses app.bin, unknown files and wrong sizes before touching the board", async () => {
    const { fb, d, ctx } = await setup();
    const app = await failure(d.writeData([{ file: "app.bin", data: new Uint8Array(4096) }], ctx));
    expect(app.code).toBe("APP_NOT_WRITABLE");
    expectState(app, "untouched");
    expect((await failure(d.eraseData(["app.bin"], ctx))).code).toBe("APP_NOT_WRITABLE");
    expect((await failure(d.eraseData(["ext.bin"], ctx))).code).toBe("BAD_FILE");
    expect(
      (await failure(d.writeData([{ file: "bond.bin", data: new Uint8Array(10) }], ctx))).code,
    ).toBe("BAD_SIZE");
    expect(fb.touches).toBe(0);
  });

  it("cancels between sectors, in maint", async () => {
    const { fb, d } = await setup();
    const ac = new AbortController();
    const t = fb.ctx(ac.signal);
    const ctx: RunCtx = {
      ...t.ctx,
      progress: (p) => {
        if (p.step === "Erasing lfs.bin" && p.done === 1) ac.abort();
      },
    };
    await d.identify(ctx);
    const e = await failure(d.eraseData(["lfs.bin"], ctx));
    expect(e.code).toBe("ABORTED");
    expectState(e, "in-maint");
    expect(writes(fb)).toBe(1);
  });
});

describe("install and reset", () => {
  const app = (): { bin: Uint8Array; dat: Uint8Array } => {
    const bin = Uint8Array.from({ length: 20_000 }, (_, i) => (i * 11) & 0xff);
    return {
      bin,
      dat: Uint8Array.of(0x52, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 1, 0, 0xb6, 0, 0, 0),
    };
  };

  it("installs from the running app: touch, DFU, back in the app", async () => {
    const { fb, d, ctx } = await setup();
    const a = app();
    await d.install({ kind: "nrf-dfu", ...a, label: "app" }, ctx);
    expect(fb.touches).toBe(1);
    expect(fb.dfus[0]?.bin).toEqual(a.bin);
    expect(fb.now).toBe("app");
    await d.reset(ctx); // already in the app: nothing to do
    expect(fb.dfus).toHaveLength(1);
    expect(
      (await failure(d.install({ kind: "esp", writes: [], blankOtadata: null }, ctx))).code,
    ).toBe("BAD_IMAGE");
  });

  it("installs from maint through TO_BOOTLOADER", async () => {
    const { fb, d, ctx } = await setup();
    await d.identify(ctx);
    await d.read(["bond.bin"], ctx);
    expect(fb.now).toBe("maint");
    const a = app();
    await d.install({ kind: "nrf-dfu", ...a, label: "app" }, ctx);
    expect(fb.requests.at(-1)).toEqual({ cmd: 5 });
    expect(fb.touches).toBe(1);
    // Padded over the 50000-byte app the drive showed (13 pages), as xtask does.
    expect(fb.dfus.at(-1)?.bin.length).toBe(53_248);
    expect(fb.dfus.at(-1)?.bin.subarray(0, a.bin.length)).toEqual(a.bin);
    expect(fb.now).toBe("app");
  });

  it("clears the tail of a longer app it installs over (xtask's cover rule)", async () => {
    const { fb, d, ctx, t } = await setup();
    await d.identify(ctx); // the drive shows a 50000-byte app
    const a = app(); // 20000 bytes
    await d.install({ kind: "nrf-dfu", ...a, label: "app" }, ctx);
    const sent = fb.dfus.at(-1);
    expect(sent?.bin.length).toBe(53_248);
    expect(sent?.bin.subarray(a.bin.length).every((b) => b === 0xff)).toBe(true);
    // The init packet was made again for the longer image (the bootloader checks its CRC).
    expect(parseInitPacket(sent?.dat ?? new Uint8Array(0)).crc16).toBe(
      crc16(sent?.bin ?? new Uint8Array(0)),
    );
    expect(parseInitPacket(sent?.dat ?? new Uint8Array(0)).sdReq).toEqual(
      parseInitPacket(a.dat).sdReq,
    );
    // Nothing of the old app is left past the new one.
    expect(fb.appArea.subarray(a.bin.length).every((b) => b === 0xff)).toBe(true);
    expect(t.logs.some((l) => l.text.includes("also clears"))).toBe(true);
    // A second install of the same app has nothing longer to cover.
    await d.identify(ctx);
    await d.install({ kind: "nrf-dfu", ...a, label: "app" }, ctx);
    expect(fb.dfus.at(-1)?.bin.length).toBe(a.bin.length);
  });

  it("asks for a double-tap when maint does not go to the bootloader", async () => {
    const { fb, d, ctx } = await setup();
    await d.identify(ctx);
    await d.read(["bond.bin"], ctx);
    fb.ignoreToBootloader = true;
    await d.install({ kind: "nrf-dfu", ...app(), label: "app" }, ctx);
    expect(fb.instructions).toEqual(["Put the board in its bootloader"]);
    expect(fb.now).toBe("app");
  });

  it("puts the app read from the drive back after maint", async () => {
    const { fb, d, ctx } = await setup();
    const original = fb.appArea.slice();
    await d.identify(ctx);
    await d.read(["bond.bin"], ctx);
    expect(fb.runsMaint()).toBe(true);
    await d.reset(ctx);
    expect(fb.now).toBe("app");
    expect(fb.appArea).toEqual(original);
    const back = fb.dfus[1];
    expect(back?.bin.length).toBe(53_248); // 50000 bytes of app, rounded up to whole pages
    expect(parseInitPacket(back?.dat ?? new Uint8Array(0)).sdReq).toEqual([0xb6]);
    await d.reset(ctx);
    expect(fb.dfus).toHaveLength(2);
  });

  it("puts back the app installed this session, after erasing data in maint", async () => {
    const { fb, d, ctx } = await setup();
    await d.identify(ctx);
    const a = app();
    await d.install({ kind: "nrf-dfu", ...a, label: "app" }, ctx);
    await d.eraseData(["bond.bin"], ctx);
    expect(fb.touches).toBe(2); // the new app was touched to reach maint again
    await d.reset(ctx);
    // The install covers the 50000-byte app the drive showed (13 pages); the put back is padded
    // with 0xFF over every page maint (30000 bytes) used: 8 pages.
    expect(fb.dfus.map((x) => x.bin.length)).toEqual([53_248, 30_000, 32_768]);
    expect(fb.dfus[2]?.bin.subarray(0, 20_000)).toEqual(a.bin);
    expect(fb.dfus[2]?.bin.subarray(20_000).every((b) => b === 0xff)).toBe(true);
    expect(fb.now).toBe("app");
  });

  it("only asks for a reset button press when nothing was written", async () => {
    const { fb, d, ctx } = await setup();
    await d.identify(ctx);
    await d.reset(ctx);
    expect(fb.instructions).toEqual(["Restart the board"]);
    expect(fb.dfus).toHaveLength(0);
  });

  it("leaves a blank board where it is: there is no app to put back", async () => {
    const { fb, d, ctx, t } = await setup();
    fb.appArea.fill(0xff);
    await d.identify(ctx);
    await d.read(["bond.bin"], ctx);
    await d.reset(ctx);
    expect(fb.dfus).toHaveLength(1);
    expect(t.logs.some((l) => l.level === "warn" && l.text.includes("no app to put back"))).toBe(
      true,
    );
  });

  it("reports an interrupted DFU as interrupted until a later DFU completes", async () => {
    const { fb, d, ctx } = await setup();
    await d.identify(ctx);
    fb.dfuSilentAfterData = 2;
    const e = await failure(d.install({ kind: "nrf-dfu", ...app(), label: "app" }, ctx));
    expect(e.code).toBe("DFU_TIMEOUT");
    expectState(e, "interrupted");
    // Later failures carry the same state.
    expectState(await failure(d.eraseData(["app.bin"], ctx)), "interrupted");
    // The user double-taps; the next install starts afresh and completes.
    fb.dfuSilentAfterData = null;
    fb.doubleTap();
    await d.install({ kind: "nrf-dfu", ...app(), label: "app" }, ctx);
    expect(fb.now).toBe("app");
    expectState(await failure(d.eraseData(["app.bin"], ctx)), "untouched");
  });

  it("is in the bootloader when a DFU fails before START", async () => {
    const { fb, d, ctx } = await setup();
    await d.identify(ctx);
    const e = await failure(
      d.install(
        { kind: "nrf-dfu", bin: new Uint8Array(0), dat: new Uint8Array(14), label: "app" },
        ctx,
      ),
    );
    expect(e.code).toBe("DFU_PACKAGE");
    expectState(e, "in-bootloader");
    expect(fb.dfus).toHaveLength(0);
  });

  it("starts maint from an install labelled maint without sending it again", async () => {
    const { fb, d, ctx } = await setup();
    await d.identify(ctx);
    await d.install(
      { kind: "nrf-dfu", bin: fb.maintBin, dat: new Uint8Array(14), label: "maint" },
      ctx,
    );
    expect(fb.now).toBe("maint");
    await d.read(["bond.bin"], ctx);
    expect(fb.dfus).toHaveLength(1);
  });
});

describe("data that a run left unfinished", () => {
  /** Restore-like: both data files, stopped after the first sector of the second. */
  async function stopped(): Promise<Awaited<ReturnType<typeof setup>> & { data: FileData[] }> {
    const s = await setup(RAK, { bootGranted: true, maintGranted: true });
    await s.d.identify(s.ctx);
    const data = [...(await s.d.read(["bond.bin", "lfs.bin"], s.ctx))].map(([file, b]) => ({
      file,
      data: b.map((x) => (x === 0xff ? x : x ^ 1)),
    }));
    const ac = new AbortController();
    const t = s.fb.ctx(ac.signal);
    const ctx: RunCtx = {
      ...t.ctx,
      progress: (p) => {
        if (p.step === "Writing lfs.bin" && p.done === 1) ac.abort();
      },
    };
    expect((await failure(s.d.writeData(data, ctx))).code).toBe("ABORTED");
    s.fb.dfus.length = 0;
    return { ...s, data };
  }
  type FileData = Parameters<Nrf52["writeData"]>[0][number];
  const image = (): { bin: Uint8Array; dat: Uint8Array } => app(20_000);
  /** Images sent since the Stop, other than the maint tool. */
  const sent = (fb: FakeBoard): number => fb.dfus.filter((x) => x.bin.length !== 30_000).length;

  it("reset puts no app back, and says why and what to do", async () => {
    const { fb, d, ctx, t } = await stopped();
    await d.reset(ctx);
    expect(d.dataUnfinished).toBe(true);
    expect(d.leftWithoutApp).toBe("maint");
    expect(fb.now).toBe("maint");
    expect(sent(fb)).toBe(0);
    expect(t.logs.at(-1)).toEqual({
      level: "warn",
      text: 'The data on the node is only partly written or erased. With an app the node would look complete, so none was put back. The node stays in the maint tool. To finish a bootloader update, choose "Finish bootloader update" on the Bootloader tab. After anything else, run the same action again, or use Restore with your backup file. If another tool has put the node right since, choose Disconnect, then Connect, and start again.',
    });
  });

  it("nor after a new identify, a read, or an erase of another part", async () => {
    const { fb, d, ctx } = await stopped();
    expect((await d.identify(ctx)).app).toEqual({ proven: false, why: "maint" });
    await d.read(["bond.bin"], ctx);
    await d.eraseData(["bond.bin"], ctx);
    await d.reset(ctx);
    expect(sent(fb)).toBe(0);
    const later = d.install({ kind: "nrf-dfu", ...image(), label: "app" }, ctx);
    expect((await failure(later)).code).toBe("DATA_UNFINISHED");
    expect(sent(fb)).toBe(0);
  });

  it("an app goes on once all of the data is there, or the caller settled it", async () => {
    const whole = await stopped();
    await whole.d.writeData(whole.data, whole.ctx);
    expect(whole.d.dataUnfinished).toBe(false);
    await whole.d.reset(whole.ctx);
    expect(whole.fb.now).toBe("app");

    const part = await stopped();
    await part.d.writeData(part.data.slice(1), part.ctx);
    expect(part.d.dataUnfinished).toBe(true);
    await part.d.writeData(part.data.slice(1), part.ctx, { settled: true });
    expect(part.d.dataUnfinished).toBe(false);

    const asked = await stopped();
    asked.fb.onStep = () => "cut";
    const cut = asked.d.install({ kind: "nrf-dfu", ...image(), label: "app" }, asked.ctx, {
      settled: true,
    });
    await failure(cut);
    // It did not go on, so the user's word is used up.
    expect(asked.d.dataUnfinished).toBe(true);
    asked.fb.onStep = () => undefined;
    asked.fb.doubleTap();
    await asked.d.install({ kind: "nrf-dfu", ...image(), label: "app" }, asked.ctx, {
      settled: true,
    });
    expect(asked.d.dataUnfinished).toBe(false);
    expect(asked.fb.now).toBe("app");
  });

  it("the wipe tool leaves it unfinished, also when only its last answer was lost", async () => {
    for (const lost of [false, true]) {
      const { fb, d, ctx } = await setup(RAK, { bootGranted: true });
      await d.identify(ctx);
      if (lost) fb.onStep = (step) => (step === "dfu stop" ? "cut" : undefined);
      const wipe = d.install({ kind: "nrf-dfu", ...image(), label: "wipe" }, ctx);
      if (lost) await failure(wipe);
      else await wipe;
      expect(d.dataUnfinished).toBe(true);
    }
  });

  it("does not follow to another node: that one's app goes back", async () => {
    const { fb, d, ctx } = await stopped();
    fb.deviceId = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
    expect((await failure(d.identify(ctx))).code).toBe("DEVICE_CHANGED");
    await d.identify(ctx);
    // It has firmware that the page does not know, so nothing on it proves its data.
    const theirs = foreignImage(fb.board.app.addr, 70_000, 9);
    fb.appArea.fill(0xff);
    fb.appArea.set(theirs);
    expect((await d.identify(ctx)).app).toMatchObject({ proven: false, why: "unknown" });
    expect(d.dataUnfinished).toBe(true);
    await d.read(["bond.bin"], ctx);
    expect(d.dataUnfinished).toBe(false);
    await d.reset(ctx);
    expect(fb.now).toBe("app");
    expect(fb.appArea.subarray(0, theirs.length)).toEqual(theirs);
  });

  it("is not over by a complete app on the drive alone: that may be another node's", async () => {
    const { fb, d, ctx } = await stopped();
    fb.deviceId = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
    await failure(d.identify(ctx));
    fb.deviceId = Uint8Array.from(Buffer.from(DEVICE_HEX, "hex"));
    await d.identify(ctx);
    putImage(fb.appArea, emImage(fb.board.app.addr, 50_000, 13, APP_TEXT));
    expect((await d.identify(ctx)).app).toMatchObject({ proven: true });
    // This drive file does not reach the data, so there is nothing to compare with the port
    // (test/ops/unproven-ties.test.ts has the drives that do), and nothing is sent for it.
    const later = d.install({ kind: "nrf-dfu", ...image(), label: "app" }, ctx);
    expect((await failure(later)).code).toBe("DATA_UNFINISHED");
    expect(d.dataUnfinished).toBe(true);
    expect(fb.dfus).toEqual([]);
    // A new connection starts afresh.
    await d.close();
    expect(d.dataUnfinished).toBe(false);
  });
});

describe("a board without a reset button", () => {
  const ZED = NRF_BOARD.name;
  const restart = "old the Zed's button for 3 seconds";
  afterEach(loadBoardData);

  // An invented board with a fixed page: a RAK3401 stands in for every board check.
  async function zed(): Promise<{ fb: FakeBoard; d: Nrf52; ctx: RunCtx; bodies: string[] }> {
    const rak = boardInfo(RAK);
    setBoardData([NRF_BOARD]);
    const [usb] = boardUsb(ZED)?.bootloader ?? [];
    if (usb?.usbVendorId === undefined || usb.usbProductId === undefined)
      throw new Error("no usb id");
    const fb = new FakeBoard(rak, { bootVid: usb.usbVendorId, bootPid: usb.usbProductId });
    const as =
      <A extends unknown[], R>(f: (board: string, ...rest: A) => R) =>
      (_board: string, ...rest: A): R =>
        f(RAK, ...rest);
    const stand = {
      ...em,
      checkBootInfo: as(em.checkBootInfo),
      appFromCurrentUf2: as(em.appFromCurrentUf2),
      maintCheckInfo: as(em.maintCheckInfo),
    };
    const d = new Nrf52({ ...rak, name: ZED }, stand, await maintTool(fb, ZED), OPTS(fb));
    const t = fb.ctx();
    const bodies: string[] = [];
    const instruct = fb.ui.instruct.bind(fb.ui);
    t.ctx.ui.instruct = (r) => {
      bodies.push(r.body);
      return instruct(r);
    };
    return { fb, d, ctx: t.ctx, bodies };
  }

  it("says how to restart it when the bootloader stops taking data", async () => {
    const { fb, d, ctx } = await zed();
    const open = fb.bootPort.open.bind(fb.bootPort);
    fb.bootPort.open = async (o) => {
      await open(o);
      fb.bootPort.writable = new WritableStream({
        write: () => new Promise<void>(() => undefined),
      });
    };
    const bin = new Uint8Array(4096).fill(1);
    const dat = Uint8Array.of(0x52, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 1, 0, 0xb6, 0, 0, 0);
    const e = await failure(d.install({ kind: "nrf-dfu", bin, dat, label: "app" }, ctx));
    expect(e.code).toBe("DFU_TIMEOUT");
    expect(e.message).toContain(restart);
    expect(e.message).toContain("old the Zed's button for 7 seconds");
    expect(e.message).not.toMatch(/double-press|press reset/i);
  });

  it("asks for a forced restart, not a replug, when maint refuses writes", async () => {
    const { fb, d, ctx, bodies } = await zed();
    await d.identify(ctx);
    fb.wdtMs = 100;
    fb.writeDisabled = true;
    await d.eraseData(["bond.bin"], ctx);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(restart);
    expect(bodies[0]).toContain("Restart it that way");
    expect(bodies[0]).not.toContain("plug it back in");
  });

  it("reports nothing put back when nothing was written", async () => {
    const { d, ctx, bodies } = await zed();
    await d.identify(ctx);
    const e = await putBackAfter(d, new Error("boom"), "Its data was not touched.", ctx).catch(
      (x: unknown) => x,
    );
    expect(bodies[0]).toContain(restart);
    expect(d.leftUnwritten).toBe(true);
    expect(String(e)).toContain("boom Nothing was written to the board");
    expect(String(e)).not.toContain("The app was put back");
  });
});

describe("after the wipe tool", () => {
  const WIPE_BIN = Uint8Array.from({ length: 12_000 }, (_, i) => (i * 29 + 11) & 0xff);
  const DAT = Uint8Array.of(0x52, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 1, 0, 0xb6, 0, 0, 0);

  /**
   * The board with the browser's default waits, after the wipe went on: the wipe runs off USB
   * (its erase) and drops to the bootloader only when the test says so.
   */
  async function wiped(name: string): Promise<{
    fb: FakeBoard;
    d: Nrf52;
    ctx: RunCtx;
    t: ReturnType<FakeBoard["ctx"]>;
  }> {
    const fb = new FakeBoard(boardInfo(name), name === XIAO ? XIAO_BOOT : RAK_BOOT);
    if (name === XIAO) {
      fb.infoText = XIAO_INFO;
      fb.maintBoard = "xiao";
    }
    const become = fb.become.bind(fb);
    fb.become = (p) => {
      become(p === "app" && WIPE_BIN.every((b, i) => fb.appArea[i] === b) ? "off" : p);
    };
    const o = OPTS(fb);
    delete o.portGraceMs;
    const d = new Nrf52(fb.board, em, await maintTool(fb), o);
    const t = fb.ctx();
    await d.identify(t.ctx);
    await d.install({ kind: "nrf-dfu", bin: WIPE_BIN, dat: DAT, label: "wipe" }, t.ctx);
    expect(fb.now).toBe("off");
    return { fb, d, ctx: t.ctx, t };
  }

  /** Wait for the bootloader with the clock run forward by `ms`; the board is back at `backAt`. */
  async function waitWith(
    fb: FakeBoard,
    d: Nrf52,
    ctx: RunCtx,
    backAt: number,
    ms: number,
  ): Promise<boolean> {
    vi.setTimerTickMode("manual");
    try {
      const back = setTimeout(() => {
        fb.become("boot");
      }, backAt);
      const got = d.waitBootloader(ctx, { pick: false });
      await vi.advanceTimersByTimeAsync(ms);
      clearTimeout(back);
      return await got;
    } finally {
      vi.setTimerTickMode("nextTimerAsync");
    }
  }

  it("waits out a 13 s external flash erase (past the 4 s grace) and says not to press anything", async () => {
    const { fb, d, ctx, t } = await wiped(XIAO);
    const instructions = fb.instructions.length;
    expect(await waitWith(fb, d, ctx, 13_000, 13_500)).toBe(true);
    expect(fb.now).toBe("boot");
    expect(fb.instructions).toHaveLength(instructions);
    expect(t.logs.filter((l) => l.text === WIPE_EXT_TEXT)).toHaveLength(1);
    expect(t.progress.some((p) => p.step === WIPE_EXT_TEXT)).toBe(true);
  });

  it("gives up after 30 s, and the next wait is the usual grace again", async () => {
    const { fb, d, ctx, t } = await wiped(XIAO);
    expect(await waitWith(fb, d, ctx, 60_000, 30_100)).toBe(false);
    expect(await waitWith(fb, d, ctx, 5_000, 4_100)).toBe(false);
    expect(t.logs.filter((l) => l.text === WIPE_EXT_TEXT)).toHaveLength(1);
  });

  it("keeps the 4 s grace on a board without external flash", async () => {
    const { fb, d, ctx, t } = await wiped(RAK);
    expect(await waitWith(fb, d, ctx, 13_000, 4_100)).toBe(false);
    expect(t.logs.some((l) => l.text === WIPE_EXT_TEXT)).toBe(false);
  });
});

describe("an app on Adafruit's Arduino core (stock MeshCore, 239a:8029)", () => {
  it("is touched as an app, not asked about, and the double press gives the drive", async () => {
    const { fb, d, ctx } = await setup(RAK, MESHCORE);
    const id = await d.identify(ctx);
    // Never "Is the board in its bootloader?": 0x8029 is an app id.
    expect(fb.confirms).toEqual([]);
    expect(fb.touches).toBe(1);
    expect(fb.instructions).toEqual(["Double-press reset to open the bootloader drive"]);
    expect(fb.picks[0]?.purpose).toContain("Adafruit's Arduino core");
    expect(fb.picks.map((p) => p.got)).toEqual(["app", "boot"]);
    expect(fb.drives).toBe(1);
    expect(id.firmware).toBe("foreign");
    expect(id.facts).toContainEqual({ label: "App", value: "Not EmberMesh (USB 239a:8029)" });
  });

  it("says what the double press does and which drive appears", async () => {
    const { fb, d, ctx } = await setup(RAK, MESHCORE);
    const bodies: string[] = [];
    const instruct = fb.ui.instruct.bind(fb.ui);
    fb.ui.instruct = (r) => {
      bodies.push(r.body);
      return instruct(r);
    };
    await d.identify(ctx);
    expect(bodies[0]).toContain("This firmware's reset only opens a serial updater");
    expect(bodies[0]).toContain(`${driveText(RAK)} will appear`);
  });

  it("refuses to ask for a drive's port when every bootloader id is a serial-only one", async () => {
    // em-web's pages are refused then (board-data.ts), so this takes a fallback entry gone wrong.
    setBoardData([]);
    const usb = boardUsb(RAK);
    if (usb === null) throw new Error("no usb ids");
    const real = usb.serialOnly.slice();
    usb.serialOnly.splice(0, real.length, ...usb.bootloader);
    try {
      const { fb, d, ctx } = await setup(RAK, MESHCORE);
      const e = await failure(d.identify(ctx));
      expect(e.code).toBe("NO_USB_ID");
      expect(fb.picks.map((p) => p.got)).toEqual(["app"]);
      expect(fb.dfus).toHaveLength(0);
    } finally {
      usb.serialOnly.splice(0, usb.serialOnly.length, ...real);
      loadBoardData();
    }
  });

  it("on Cancel at the double press, says the board waits in its bootloader and how to leave", async () => {
    const { fb, d, ctx } = await setup(RAK, MESHCORE);
    fb.ui.instruct = () => Promise.reject(new Error("Cancelled by the user"));
    const e = await failure(d.identify(ctx));
    expect(e.code).toBe("WAITING_IN_BOOTLOADER");
    expectState(e, "in-bootloader");
    expect(e.message).toContain("waiting in its bootloader");
    expect(e.message).toContain(waitingInBootloaderText(RAK));
    // Not a cancel underneath, so the page shows this text rather than a bare "Cancelled".
    expect(e.cause).toBeUndefined();
    expect(fb.now).toBe("serial");
    expect(fb.drives).toBe(0);
    expect(fb.dfus).toHaveLength(0);
    // One press of reset and it runs its app again (the Adafruit bootloader boots a valid app).
    fb.resetOnce();
    expect(fb.now).toBe("app");
  });

  it("on Cancel at the drive, says the same", async () => {
    const { fb, d, ctx } = await setup(RAK, MESHCORE);
    fb.ui.pickDrive = () => Promise.reject(new Error("Cancelled by the user"));
    const e = await failure(d.identify(ctx));
    expect(e.code).toBe("WAITING_IN_BOOTLOADER");
    expect(e.message).toContain("once to return to its app");
  });

  it("refuses the serial updater's port when the presses did not give the drive", async () => {
    const { fb, d, ctx } = await setup(RAK, MESHCORE);
    fb.onInstruct = () => undefined; // the user did not double-press
    const e = await failure(d.identify(ctx));
    expect(e.code).toBe("WAITING_IN_BOOTLOADER");
    expect(e.message).toContain("did not come back with its drive");
    expect(fb.drives).toBe(0);
  });

  it("takes a board left in the serial-only mode through the double press too", async () => {
    const { fb, d, ctx } = await setup(RAK, { ...MESHCORE, start: "serial" });
    const id = await d.identify(ctx);
    expect(fb.touches).toBe(0);
    expect(fb.confirms).toEqual([]);
    expect(fb.instructions).toEqual(["Double-press reset to open the bootloader drive"]);
    expect(id.firmware).toBe("unknown");
  });

  it("reuses the port Connect was given: no chooser for an app port already granted", async () => {
    const { fb, d, ctx } = await setup(RAK, { ...MESHCORE, appGranted: true });
    await d.identify(ctx);
    // Only the bootloader port (after the touch) is asked for; the app port is not.
    expect(fb.picks.map((p) => p.got)).toEqual(["boot"]);
  });

  it("Connect calls it other firmware, not a board in its bootloader", async () => {
    const { fb, d, ctx } = await setup(RAK, MESHCORE);
    const id = await d.connect(ctx);
    expect(id.firmware).toBe("foreign");
    expect(id.facts).toContainEqual({
      label: "Firmware",
      value: "Not EmberMesh: other firmware on Adafruit's Arduino core (such as MeshCore)",
    });
    expect(fb.picks[0]?.purpose).not.toContain("it is not listed");
    expect(fb.touches).toBe(0);
  });
});

describe("a second node of the same model, attached", () => {
  it("in the maint tool: the user chooses, and the node Connect read is the one worked on", async () => {
    const { fb, d, ctx } = await setup(XIAO, { bootGranted: true });
    const other = fb.serial.add(0x2fe3, 0x0008);
    expect((await d.connect(ctx)).firmware).toBe("embermesh");
    await d.identify(ctx);
    expect(fb.picks[0]?.got).toBe("app");
    expect(fb.picks[0]?.purpose).toContain("More than one node is attached");
    expect(fb.touches).toBe(1);
    expect(other.openCalls).toEqual([]);
  });
  it("running its app: the node in the maint tool can be chosen", async () => {
    const { fb, d, ctx } = await setup(XIAO, {
      start: "maint",
      maintGranted: true,
      bootGranted: true,
    });
    fb.appArea.set(fb.maintBin, 0);
    const other = fb.serial.add(0x2fe3, 0x0006);
    expect((await d.identify(ctx)).firmware).toBe("maint");
    expect(fb.picks.map((p) => p.got)).toEqual(["maint"]);
    expect(other.openCalls).toEqual([]);
  });
  it("refuses the other node's maint port picked after the maint DFU", async () => {
    const { fb, d, ctx } = await setup(XIAO, { bootGranted: true });
    const other = fb.serial.add(0x2fe3, 0x0008);
    await d.identify(ctx);
    const purposes: string[] = [];
    fb.ui.pickPort = (r) => {
      purposes.push(r.purpose);
      return Promise.resolve(asPort(other));
    };
    const e = await failure(d.learnDeviceId(ctx));
    expect(e.code).toBe("DEVICE_CHANGED");
    expect(e.message).toContain("another node that was already attached");
    expectState(e, "in-maint");
    expect(purposes.join()).toContain("Unplug other nodes of the same kind");
    expect(other.openCalls).toEqual([]);
  });
  it("takes a port noted as another's when its USB serial number is the device's", async () => {
    const { fb, d, ctx } = await setup(XIAO, { bootGranted: true });
    const own = fb.serial.add(0x2fe3, 0x0008);
    own.getInfo = () => ({ usbVendorId: 0x2fe3, usbProductId: 0x0008, serialNumber: DEVICE_HEX });
    await d.identify(ctx);
    d.expectDevice(DEVICE_HEX);
    fb.ui.pickPort = () => Promise.resolve(asPort(own));
    await d.learnDeviceId(ctx).catch(() => undefined);
    expect(own.openCalls).not.toEqual([]);
  });
  it("one node in the maint tool is taken without a question", async () => {
    const { fb, d, ctx } = await setup(XIAO, {
      start: "maint",
      maintGranted: true,
      bootGranted: true,
    });
    fb.appArea.set(fb.maintBin, 0);
    expect((await d.identify(ctx)).firmware).toBe("maint");
    expect(fb.picks).toEqual([]);
  });
});

describe("an app seen running proves only the drive of its own node", () => {
  const NOT_SEEN = { proven: false, why: "not-seen-running" };
  /** A node running MeshCore or ZephCore; its ports were used before. */
  async function node(text = MESHCORE_TEXT): Promise<Awaited<ReturnType<typeof setup>>> {
    const usb = text === MESHCORE_TEXT ? { ...MESHCORE, appGranted: true } : {};
    const s = await setup(RAK, { ...usb, bootGranted: true });
    putImage(s.fb.appArea, foreignImage(s.fb.board.app.addr, 70_000, 9, text));
    return s;
  }

  it("alone on USB, it does", async () => {
    const mesh = await node();
    expect((await mesh.d.identify(mesh.ctx)).app).toEqual({ proven: true, name: "MeshCore" });
    const zeph = await node(ZEPHCORE_TEXT);
    expect((await zeph.d.identify(zeph.ctx)).app).toEqual({ proven: true, name: "ZephCore" });
  });

  it.each([
    ["in its bootloader", 0x239a, 0x0029],
    ["in the bootloader's serial-only mode", 0x239a, 0x002a],
    ["in the maint tool", 0x2fe3, 0x0008],
    ["running EmberMesh", 0x2fe3, 0x0006],
    ["running MeshCore", 0x239a, 0x8029],
  ])("not with a second node attached, %s", async (_, vid, pid) => {
    const { fb, d, ctx } = await node(ZEPHCORE_TEXT);
    const other = fb.serial.add(vid, pid);
    // The user says which node to work on, and then which drive: it may be the other one's.
    expect((await d.identify(ctx)).app).toMatchObject(NOT_SEEN);
    // Unplugged after the restart: too late to tell whose drive that was.
    other.unplug();
    expect((await d.identify(ctx)).app).toMatchObject(NOT_SEEN);
  });

  it("not when a second node was plugged in before the drive was opened", async () => {
    const { fb, d, ctx } = await node();
    const drive = fb.ui.pickDrive.bind(fb.ui);
    fb.ui.pickDrive = (r) => {
      fb.serial.add(0x239a, 0x0029);
      return drive(r);
    };
    expect((await d.identify(ctx)).app).toMatchObject(NOT_SEEN);
  });

  it("not when the node that ran the app never restarted", async () => {
    const { fb, d, ctx } = await node();
    const instruct = fb.ui.instruct.bind(fb.ui);
    fb.ui.instruct = async (r) => {
      await instruct(r);
      // Another node was double-pressed; the first still runs its app.
      fb.serial.attached.add(fb.appPort);
    };
    expect((await d.identify(ctx)).app).toMatchObject(NOT_SEEN);
  });

  it("not when the bootloader's USB serial number is another node's", async () => {
    const { fb, d, ctx } = await node();
    fb.appPort.serialNumber = DEVICE_HEX.toLowerCase();
    fb.bootPort.serialNumber = DEVICE_HEX;
    expect((await d.identify(ctx)).app).toMatchObject({ proven: true });

    const swapped = await node();
    swapped.fb.appPort.serialNumber = DEVICE_HEX;
    swapped.fb.bootPort.serialNumber = "FEDCBA9876543210";
    expect((await swapped.d.identify(swapped.ctx)).app).toMatchObject(NOT_SEEN);
  });

  it("an unrelated USB device does not count as a node", async () => {
    const { fb, d, ctx } = await node();
    fb.serial.add(0x303a, 0x1001);
    expect((await d.identify(ctx)).app).toMatchObject({ proven: true });
  });
});

describe("a second board of the same model, remembered and in its bootloader", () => {
  const wrote = (p: { written: Uint8Array[]; openCalls: unknown[] }): boolean =>
    p.written.length > 0 || p.openCalls.length > 0;

  it("is not taken for the board that runs its app: the user chooses, then its own port", async () => {
    const { fb, d, ctx } = await setup(XIAO);
    const other = fb.serial.add(0x2886, 0x0044);
    await d.identify(ctx);
    // The touched board's own bootloader port is not remembered: it is asked for as well.
    expect(fb.picks.map((p) => p.got)).toEqual(["app", "boot"]);
    expect(fb.touches).toBe(1);
    await d.learnDeviceId(ctx);
    expect(fb.dfus).toHaveLength(1);
    expect(wrote(other)).toBe(false);
  });

  it("is not taken for the board that comes back from maint", async () => {
    const { fb, d, ctx } = await setup(XIAO, { bootGranted: true });
    await d.identify(ctx);
    await d.learnDeviceId(ctx);
    fb.serial.granted.delete(fb.bootPort);
    const other = fb.serial.add(0x2886, 0x0044);
    fb.picks.length = 0;
    await d.install({ kind: "nrf-dfu", ...app(20_000), label: "app" }, ctx);
    expect(wrote(other)).toBe(false);
    expect(fb.dfus).toHaveLength(2);
  });

  it("is refused when the port was only found and a second one is there", async () => {
    const { fb, d, ctx } = await setup(XIAO, { start: "boot", bootGranted: true });
    await d.identify(ctx);
    const other = fb.serial.add(0x2886, 0x0044);
    const e = await failure(d.learnDeviceId(ctx));
    expect(e.code).toBe("DEVICE_AMBIGUOUS");
    expectState(e, "in-bootloader");
    expect(fb.dfus).toHaveLength(0);
    expect(wrote(other)).toBe(false);
    // Unplugged, the run goes on.
    other.unplug();
    await d.learnDeviceId(ctx);
    expect(fb.dfus).toHaveLength(1);
  });

  it("makes the user choose when both are there from the start", async () => {
    const { fb, d, ctx } = await setup(XIAO, { start: "boot", bootGranted: true });
    const other = fb.serial.add(0x2886, 0x0044);
    await d.identify(ctx);
    expect(fb.picks.map((p) => p.got)).toEqual(["boot"]);
    await d.learnDeviceId(ctx);
    expect(wrote(other)).toBe(false);
  });
});

function app(n: number): { bin: Uint8Array; dat: Uint8Array } {
  const bin = Uint8Array.from({ length: n }, (_, i) => (i * 3 + 9) & 0xff);
  return { bin, dat: makeInitPacket({ bin, sdReq: [0xb6], deviceRev: 0xffff }) };
}
