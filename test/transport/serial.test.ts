import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeviceError } from "../../src/drivers/types";
import {
  PortBroker,
  matchesFilters,
  openPort,
  touch1200,
  waitBack,
  waitGone,
  withPort,
} from "../../src/transport/serial";
import { BOARD_USB, USB_IDS, boardUsb } from "../../src/transport/usb-ids";
import { FakeSerial, asPort, asSerial, makeCtx } from "./fake-serial";

const APP = [{ usbVendorId: 0x2fe3, usbProductId: 0x0006 }];
const BOOT = [{ usbVendorId: 0x239a, usbProductId: 0x0029 }];

function codeOf(p: Promise<unknown>): Promise<string> {
  return p.then(
    () => "resolved",
    (e: unknown) => (e instanceof DeviceError ? e.code : `other:${String(e)}`),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("matchesFilters", () => {
  it("matches by vid/pid, vid only, and empty list", () => {
    const s = new FakeSerial();
    const p = asPort(s.add(0x239a, 0x0029));
    expect(matchesFilters(p, BOOT)).toBe(true);
    expect(matchesFilters(p, [{ usbVendorId: 0x239a }])).toBe(true);
    expect(matchesFilters(p, [{ usbVendorId: 0x239a, usbProductId: 1 }])).toBe(false);
    expect(matchesFilters(p, [])).toBe(true);
  });
});

describe("PortBroker.get", () => {
  it("reuses a granted port without the picker", async () => {
    const s = new FakeSerial();
    const port = s.add(0x2fe3, 0x0006);
    const pick = vi.fn();
    const got = await new PortBroker(asSerial(s)).get(APP, makeCtx(pick));
    expect(got).toBe(asPort(port));
    expect(pick).not.toHaveBeenCalled();
  });

  it("falls back to pickPort with the bootloader filter after a PID change", async () => {
    const s = new FakeSerial();
    const old = s.add(0x2fe3, 0x0006);
    const boot = s.add(0x239a, 0x0029, false); // new PID: not granted, so not in getPorts()
    const pick = vi.fn(() => Promise.resolve(asPort(boot)));
    const ctx = makeCtx(pick);
    old.unplug();
    const p = new PortBroker(asSerial(s)).get(BOOT, ctx, { purpose: "bootloader" });
    await vi.advanceTimersByTimeAsync(1500);
    expect(await p).toBe(asPort(boot));
    expect(pick).toHaveBeenCalledExactlyOnceWith({ purpose: "bootloader", filters: BOOT });
  });

  it("takes a port that connects within the grace period without asking", async () => {
    const s = new FakeSerial();
    const port = s.add(0x239a, 0x0029);
    port.unplug();
    const pick = vi.fn();
    const p = new PortBroker(asSerial(s)).get(BOOT, makeCtx(pick));
    await vi.advanceTimersByTimeAsync(300);
    port.replug();
    expect(await p).toBe(asPort(port));
    expect(pick).not.toHaveBeenCalled();
  });

  it("asks when several granted ports match and cannot be told apart", async () => {
    const s = new FakeSerial();
    s.add(0x239a, 0x0029);
    s.add(0x239a, 0x0029);
    const chosen = s.add(0x239a, 0x0029, false);
    const pick = vi.fn(() => Promise.resolve(asPort(chosen)));
    const p = new PortBroker(asSerial(s)).get(BOOT, makeCtx(pick));
    await vi.advanceTimersByTimeAsync(1500);
    expect(await p).toBe(asPort(chosen));
  });

  it("uses the USB serial number to pick among identical boards when getInfo offers it", async () => {
    const s = new FakeSerial();
    const a = s.add(0x239a, 0x0029);
    const b = s.add(0x239a, 0x0029);
    a.serialNumber = "AAAA";
    b.serialNumber = "BBBB";
    const pick = vi.fn();
    const got = await new PortBroker(asSerial(s)).get(BOOT, makeCtx(pick), {
      serialNumber: "BBBB",
    });
    expect(got).toBe(asPort(b));
    expect(pick).not.toHaveBeenCalled();
  });

  it("excludes the stale pre-reset port object", async () => {
    const s = new FakeSerial();
    const stale = s.add(0x239a, 0x0029);
    const chosen = s.add(0x239a, 0x0029, false);
    const pick = vi.fn(() => Promise.resolve(asPort(chosen)));
    const p = new PortBroker(asSerial(s)).get(BOOT, makeCtx(pick), { exclude: [asPort(stale)] });
    await vi.advanceTimersByTimeAsync(1500);
    expect(await p).toBe(asPort(chosen));
  });

  it("propagates a cancelled picker", async () => {
    const s = new FakeSerial();
    const p = new PortBroker(asSerial(s)).get(
      BOOT,
      makeCtx(() => Promise.reject(new Error("NotFoundError"))),
    );
    const settled = p.then(
      () => "ok",
      (e: unknown) => (e instanceof Error ? e.message : "?"),
    );
    await vi.advanceTimersByTimeAsync(1500);
    expect(await settled).toBe("NotFoundError");
  });

  it("aborts before looking, and during the grace wait without asking", async () => {
    const s = new FakeSerial();
    const ac = new AbortController();
    const pick = vi.fn();
    ac.abort();
    expect(await codeOf(new PortBroker(asSerial(s)).get(BOOT, makeCtx(pick, ac.signal)))).toBe(
      "SERIAL_ABORTED",
    );

    const ac2 = new AbortController();
    const p = codeOf(new PortBroker(asSerial(s)).get(BOOT, makeCtx(pick, ac2.signal)));
    await vi.advanceTimersByTimeAsync(200);
    ac2.abort();
    expect(await p).toBe("SERIAL_ABORTED");
    expect(pick).not.toHaveBeenCalled();
  });

  it("reports unsupported browsers clearly", async () => {
    const p = codeOf(new PortBroker().get(BOOT, makeCtx(vi.fn())));
    expect(await p).toBe("SERIAL_UNSUPPORTED");
  });
});

describe("waitBack", () => {
  it("resolves on a connect event", async () => {
    const s = new FakeSerial();
    const port = s.add(0x239a, 0x0029);
    port.unplug();
    const p = waitBack(BOOT, 5000, { serial: asSerial(s) });
    await vi.advanceTimersByTimeAsync(100);
    port.replug();
    expect(await p).toBe(asPort(port));
  });

  it("times out, and stops listening", async () => {
    const s = new FakeSerial();
    const p = codeOf(waitBack(BOOT, 1000, { serial: asSerial(s) }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await p).toBe("SERIAL_TIMEOUT");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores a connecting port that does not match", async () => {
    const s = new FakeSerial();
    const other = s.add(0x1234, 0x5678);
    other.unplug();
    const p = codeOf(waitBack(BOOT, 1000, { serial: asSerial(s) }));
    other.replug();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await p).toBe("SERIAL_TIMEOUT");
  });

  it("aborts", async () => {
    const s = new FakeSerial();
    const ac = new AbortController();
    const p = codeOf(waitBack(BOOT, 5000, { serial: asSerial(s), signal: ac.signal }));
    await vi.advanceTimersByTimeAsync(10);
    ac.abort();
    expect(await p).toBe("SERIAL_ABORTED");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("waitGone", () => {
  it("resolves at once if already gone", async () => {
    const s = new FakeSerial();
    const port = s.add(0x2fe3, 0x0006);
    port.unplug();
    await waitGone(asPort(port), 1000, { serial: asSerial(s) });
  });

  it("resolves on disconnect", async () => {
    const s = new FakeSerial();
    const port = s.add(0x2fe3, 0x0006);
    const p = waitGone(asPort(port), 5000, { serial: asSerial(s) });
    await vi.advanceTimersByTimeAsync(300);
    port.unplug();
    await p;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("times out when the port stays, and aborts", async () => {
    const s = new FakeSerial();
    const port = s.add(0x2fe3, 0x0006);
    const p = codeOf(waitGone(asPort(port), 1000, { serial: asSerial(s) }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await p).toBe("SERIAL_TIMEOUT");

    const ac = new AbortController();
    const q = codeOf(waitGone(asPort(port), 1000, { serial: asSerial(s), signal: ac.signal }));
    await vi.advanceTimersByTimeAsync(10);
    ac.abort();
    expect(await q).toBe("SERIAL_ABORTED");
  });
});

describe("touch1200", () => {
  it("opens at 1200, holds 100 ms, closes, then settles 1500 ms", async () => {
    const s = new FakeSerial();
    const port = s.add(0x2fe3, 0x0006);
    let done = false;
    const p = touch1200(asPort(port)).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(port.openCalls).toEqual([{ baudRate: 1200 }]);
    expect(port.closeCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(99);
    expect(port.closeCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(port.closeCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(1499);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(done).toBe(true);
  });

  it("tolerates close() failing because the board already left", async () => {
    const s = new FakeSerial();
    const port = s.add(0x2fe3, 0x0006);
    port.closeError = new DOMException("gone", "NetworkError");
    const p = touch1200(asPort(port));
    await vi.advanceTimersByTimeAsync(1600);
    await p;
  });

  it("closes the port if cancelled during the hold", async () => {
    const s = new FakeSerial();
    const port = s.add(0x2fe3, 0x0006);
    const ac = new AbortController();
    const p = codeOf(touch1200(asPort(port), { signal: ac.signal }));
    await vi.advanceTimersByTimeAsync(50);
    ac.abort();
    expect(await p).toBe("SERIAL_ABORTED");
    expect(port.closeCalls).toBe(1);
  });

  it("says so when another tab holds the port", async () => {
    const s = new FakeSerial();
    const port = s.add(0x2fe3, 0x0006);
    port.openError = new DOMException("Failed to open serial port.", "NetworkError");
    const e = await touch1200(asPort(port)).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DeviceError);
    expect(e).toMatchObject({ code: "SERIAL_BUSY", state: "untouched" });
    expect((e as DeviceError).message).toMatch(/another tab/i);
  });
});

describe("openPort", () => {
  it("maps already-open and other failures", async () => {
    const s = new FakeSerial();
    const port = s.add(0x2fe3, 0x0006);
    port.openError = new DOMException("open", "InvalidStateError");
    expect(await codeOf(openPort(asPort(port), { baudRate: 115200 }))).toBe("SERIAL_BUSY");
    port.openError = new Error("boom");
    expect(await codeOf(openPort(asPort(port), { baudRate: 115200 }, "interrupted"))).toBe(
      "SERIAL_OPEN_FAILED",
    );
  });
});

describe("busy retry", () => {
  it("retries a first open that reports busy after re-enumeration, then runs", async () => {
    const s = new FakeSerial();
    const port = s.add(0x239a, 0x0029);
    port.busyOpens = 1;
    const fn = vi.fn(() => Promise.resolve(7));
    const p = withPort(asPort(port), { baudRate: 115200, busyRetryMs: 3000 }, fn);
    await vi.advanceTimersByTimeAsync(300);
    expect(await p).toBe(7);
    expect(port.openCalls).toHaveLength(2);
    expect(port.closeCalls).toBe(1);
  });

  it("closes a stale open handle (InvalidStateError) before the retry", async () => {
    const s = new FakeSerial();
    const port = s.add(0x239a, 0x0029);
    port.busyOpens = 1;
    port.busyError = new DOMException("open", "InvalidStateError");
    const p = openPort(asPort(port), { baudRate: 115200 }, undefined, { ms: 3000 });
    await vi.advanceTimersByTimeAsync(300);
    await p;
    expect(port.closeCalls).toBe(1);
    expect(port.opened).toBe(true);
  });

  it("gives up with SERIAL_BUSY after the time is spent", async () => {
    const s = new FakeSerial();
    const port = s.add(0x239a, 0x0029);
    port.busyOpens = 1000;
    const p = codeOf(openPort(asPort(port), { baudRate: 115200 }, undefined, { ms: 3000 }));
    await vi.advanceTimersByTimeAsync(3500);
    expect(await p).toBe("SERIAL_BUSY");
    expect(port.openCalls.length).toBeGreaterThan(5);
  });

  it("does not retry other failures", async () => {
    const s = new FakeSerial();
    const port = s.add(0x239a, 0x0029);
    port.openError = new Error("boom");
    expect(await codeOf(openPort(asPort(port), { baudRate: 1 }, undefined, { ms: 3000 }))).toBe(
      "SERIAL_OPEN_FAILED",
    );
    expect(port.openCalls).toHaveLength(1);
  });
});

describe("withPort", () => {
  it("releases the port without waiting for a write the device never takes", async () => {
    vi.useFakeTimers();
    try {
      const s = new FakeSerial();
      const port = s.add(0x239a, 0x0029);
      port.stallWrites = true;
      port.closeHangs = true;
      const run = withPort(asPort(port), { baudRate: 115200 }, async (io) => {
        // The caller bounds its write, as dfuSend does, and gives up on it.
        await Promise.race([
          io.write(new Uint8Array([1])),
          new Promise<never>((_, reject) =>
            setTimeout(() => {
              reject(new Error("write timed out"));
            }, 50),
          ),
        ]);
      });
      const outcome = run.then(
        () => "resolved",
        (e: unknown) => (e instanceof Error ? e.message : "?"),
      );
      await vi.advanceTimersByTimeAsync(50 + 2000 + 2000);
      expect(await outcome).toBe("write timed out");
      expect(port.closeCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads, writes, then releases locks and closes", async () => {
    const s = new FakeSerial();
    const port = s.add(0x2fe3, 0x0006);
    const out = await withPort(asPort(port), { baudRate: 115200 }, async (io) => {
      port.push(new Uint8Array([1, 2]));
      await io.write(new Uint8Array([9]));
      return io.read();
    });
    expect([...out]).toEqual([1, 2]);
    expect(port.written).toEqual([new Uint8Array([9])]);
    expect(port.closeCalls).toBe(1);
    expect(port.opened).toBe(false);
  });

  it("releases locks when the callback throws (stream objects are reusable)", async () => {
    const s = new FakeSerial();
    const port = s.add(0x2fe3, 0x0006);
    const readable = (): ReadableStream<Uint8Array> | null => port.readable;
    let seen: ReadableStream<Uint8Array> | null = null;
    const r = withPort(asPort(port), { baudRate: 115200 }, (): Promise<void> => {
      seen = readable();
      return Promise.reject(new Error("driver bug"));
    });
    await expect(r).rejects.toThrow("driver bug");
    expect(seen).not.toBeNull();
    expect(port.closeCalls).toBe(1);
  });

  it("reports SERIAL_LOST when the device vanishes mid-read, and still closes", async () => {
    const s = new FakeSerial();
    const port = s.add(0x2fe3, 0x0006);
    const r = codeOf(
      withPort(asPort(port), { baudRate: 115200 }, async (io) => {
        const pending = io.read();
        port.unplug();
        return pending;
      }),
    );
    expect(await r).toBe("SERIAL_LOST");
    expect(port.closeCalls).toBe(1);
  });

  it("times out a read without losing the data that arrives later", async () => {
    const s = new FakeSerial();
    const port = s.add(0x2fe3, 0x0006);
    const result = withPort(asPort(port), { baudRate: 115200 }, async (io) => {
      const first = await io.read({ timeoutMs: 500 }).catch((e: unknown) => e);
      port.push(new Uint8Array([7]));
      const second = await io.read({ timeoutMs: 500 });
      return { first, second };
    });
    await vi.advanceTimersByTimeAsync(500);
    const { first, second } = await result;
    expect(first).toMatchObject({ code: "SERIAL_TIMEOUT" });
    expect([...second]).toEqual([7]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts a pending read and releases everything", async () => {
    const s = new FakeSerial();
    const port = s.add(0x2fe3, 0x0006);
    const ac = new AbortController();
    const r = codeOf(
      withPort(asPort(port), { baudRate: 115200, signal: ac.signal }, (io) => {
        const p = io.read();
        ac.abort();
        return p;
      }),
    );
    expect(await r).toBe("SERIAL_ABORTED");
    expect(port.closeCalls).toBe(1);
  });

  it("does not hide the original error when close fails on a vanished device", async () => {
    const s = new FakeSerial();
    const port = s.add(0x2fe3, 0x0006);
    port.closeError = new DOMException("gone", "NetworkError");
    const r = withPort(asPort(port), { baudRate: 115200 }, (): Promise<void> => {
      port.unplug();
      return Promise.reject(new Error("first failure"));
    });
    await expect(r).rejects.toThrow("first failure");
  });

  it("reports a close failure when the callback succeeded and the device is still there", async () => {
    const s = new FakeSerial();
    const port = s.add(0x2fe3, 0x0006);
    port.closeError = new Error("stuck");
    expect(
      await codeOf(withPort(asPort(port), { baudRate: 115200 }, () => Promise.resolve(1))),
    ).toBe("SERIAL_IO");
  });

  it("is a clear SERIAL_BUSY when the port is held elsewhere", async () => {
    const s = new FakeSerial();
    const port = s.add(0x2fe3, 0x0006);
    port.openError = new DOMException("Failed to open serial port.", "NetworkError");
    const fn = vi.fn(() => Promise.resolve(1));
    expect(await codeOf(withPort(asPort(port), { baudRate: 115200 }, fn))).toBe("SERIAL_BUSY");
    expect(fn).not.toHaveBeenCalled();
  });
});

describe("usb-ids", () => {
  it("has the verified ids", () => {
    expect(USB_IDS.nrfMaint).toEqual({ vid: 0x2fe3, pid: 0x0008 });
    expect(USB_IDS.esp32s3UsbJtag).toEqual({ vid: 0x303a, pid: 0x1001 });
    // UF2 mode 0x0029, then the serial-only mode 0x002A (lilygo_techo/board.h).
    expect(boardUsb("lilygo-techo")?.bootloader).toEqual([
      ...BOOT,
      { usbVendorId: 0x239a, usbProductId: 0x002a },
    ]);
    expect(boardUsb("nope")).toBeNull();
    expect(boardUsb("toString")).toBeNull();
    expect(Object.keys(BOARD_USB).length).toBeGreaterThan(4);
  });
});
