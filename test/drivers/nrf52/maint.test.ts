import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { useFastClock } from "../../fast-clock";
import {
  MAINT_TIMEOUTS,
  MaintClient,
  REGION,
  SECTOR,
  syncRegion,
  writeDisabledText,
  type MaintTimeouts,
} from "../../../src/drivers/nrf52/maint";
import { DeviceError } from "../../../src/drivers/types";
import type { PortIO } from "../../../src/transport/serial";
import * as em from "../../../vendor/em-web/em_web.js";
import { loadEm } from "../../load-em";
import { parseReq, respFrame, type Req } from "./fake-nrf";

beforeAll(() => {
  loadEm();
});

useFastClock();

const FAST: Partial<MaintTimeouts> = {
  replyMs: 60,
  writeMs: 60,
  extShaMs: 400,
  tries: 3,
  gapMs: 5,
};

const sha = (b: Uint8Array): Uint8Array => new Uint8Array(createHash("sha256").update(b).digest());

type Handler = (req: Req, link: FakeLink) => void;

/** A PortIO whose device side is `handler`; replies are handed out in small pieces. */
class FakeLink {
  readonly sent: Req[] = [];
  readonly #queue: Uint8Array[] = [];
  #wake: (() => void) | null = null;
  piece = 7;
  constructor(readonly handler: Handler) {}

  reply(b: Uint8Array, delayMs = 0): void {
    const go = (): void => {
      for (let i = 0; i < b.length; i += this.piece) this.#queue.push(b.slice(i, i + this.piece));
      this.#wake?.();
    };
    if (delayMs > 0) setTimeout(go, delayMs);
    else go();
  }

  readonly io: PortIO = {
    read: async (o) => {
      const deadline = Date.now() + (o?.timeoutMs ?? 60_000);
      for (;;) {
        const c = this.#queue.shift();
        if (c) return c;
        const left = deadline - Date.now();
        if (left <= 0) throw new DeviceError("SERIAL_TIMEOUT", "in-maint", "quiet");
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, left);
          this.#wake = () => {
            clearTimeout(t);
            resolve();
          };
        });
        this.#wake = null;
      }
    },
    write: (data) => {
      const r = parseReq(data);
      if (r) {
        this.sent.push(r);
        this.handler(r, this);
      }
      return Promise.resolve();
    },
  };
}

/** A device with one 64 KiB lfs region and a 256 KiB ext region. */
function device(o: { lose?: (r: Req) => boolean; noWrite?: (r: Req) => boolean } = {}) {
  const lfs = Uint8Array.from({ length: 0x10000 }, (_, i) => (i * 3) & 0xff);
  const ext = new Uint8Array(0x40000).fill(0xff);
  const region = (c: number): Uint8Array | null => (c === 2 ? lfs : c === 3 ? ext : null);
  const handler: Handler = (req, link) => {
    const p = req.payload;
    const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
    const r = region(p[0] ?? 0);
    const ok = (payload: Uint8Array = new Uint8Array(0)): void => {
      if (o.lose?.(req) !== true) link.reply(respFrame(0, req.seq, payload));
    };
    if (req.cmd === 2 && r) {
      const off = v.getUint32(1, true);
      ok(r.slice(off, off + v.getUint16(5, true)));
    } else if (req.cmd === 3 && r) {
      if (o.noWrite?.(req) !== true) r.set(p.subarray(5), v.getUint32(1, true));
      ok();
    } else if (req.cmd === 4 && r) {
      const off = v.getUint32(1, true);
      ok(sha(r.subarray(off, off + v.getUint32(5, true))));
    } else if (req.cmd === 5) {
      ok();
    } else {
      link.reply(respFrame(3, req.seq, new Uint8Array(0)));
    }
  };
  return { lfs, ext, link: new FakeLink(handler) };
}

function flip(b: Uint8Array, i: number, mask = 1): void {
  b[i] = (b[i] ?? 0) ^ mask;
}

async function rejection(p: Promise<unknown>): Promise<DeviceError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DeviceError) return e;
    throw e;
  }
  throw new Error("expected a rejection");
}

describe("MaintClient", () => {
  it("reads a region frame by frame through the real em-web codec", async () => {
    const d = device();
    const c = new MaintClient(d.link.io, em, { timeouts: FAST });
    const done: number[] = [];
    const got = await c.readRegion(REGION.lfs, 0x10000, { progress: (n) => done.push(n) });
    expect(got).toEqual(d.lfs);
    expect(done).toHaveLength(16);
    expect(d.link.sent.map((r) => r.seq)).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
    expect(await c.sha(REGION.lfs, 0, 0x10000)).toBe(
      createHash("sha256").update(d.lfs).digest("hex"),
    );
    c.dispose();
  });

  it("skips replies with another sequence number and recovers from a damaged frame", async () => {
    const link = new FakeLink((req, l) => {
      l.reply(respFrame(0, (req.seq + 9) & 0xff, Uint8Array.of(1))); // a stale reply
      const bad = respFrame(0, req.seq, Uint8Array.of(2));
      flip(bad, 5, 0xff); // CRC no longer matches
      l.reply(bad);
      l.reply(respFrame(0, req.seq, Uint8Array.of(9, 9, 9, 9)), 20); // after a quiet gap
    });
    const c = new MaintClient(link.io, em, { timeouts: FAST });
    expect(Array.from(await c.read(REGION.lfs, 0, 4))).toEqual([9, 9, 9, 9]);
    expect(link.sent).toHaveLength(1);
  });

  it("drops stale bytes from an earlier call before asking", async () => {
    const d = device();
    d.link.reply(respFrame(0, 1, Uint8Array.of(7))); // queued before the request with seq 1
    const c = new MaintClient(d.link.io, em, { timeouts: FAST });
    expect(await c.read(REGION.lfs, 0, 2)).toEqual(d.lfs.slice(0, 2));
  });

  it("asks an idempotent request again after no reply, then gives up with MAINT_NO_REPLY", async () => {
    let n = 0;
    const d = device({ lose: () => n++ === 0 });
    const c = new MaintClient(d.link.io, em, { timeouts: FAST });
    expect(await c.read(REGION.lfs, 0, 16)).toEqual(d.lfs.slice(0, 16));
    expect(d.link.sent).toHaveLength(2);

    const silent = new FakeLink(() => undefined);
    const s = new MaintClient(silent.io, em, { timeouts: FAST });
    const e = await rejection(s.info());
    expect(e.code).toBe("MAINT_NO_REPLY");
    expect(e.state).toBe("in-maint");
    expect(silent.sent).toHaveLength(3);
  });

  it("turns statuses and wrong lengths into errors", async () => {
    const d = device();
    const c = new MaintClient(d.link.io, em, { timeouts: FAST, state: "in-maint" });
    const e = await rejection(c.read(REGION.bond, 0, 16)); // the device has no bond region
    expect(e.code).toBe("MAINT_STATUS");
    expect(e.message).toContain("BadRegion");

    const short = new FakeLink((req, l) => {
      l.reply(respFrame(0, req.seq, Uint8Array.of(1, 2, 3)));
    });
    const s = new MaintClient(short.io, em, { timeouts: FAST });
    expect((await rejection(s.read(REGION.lfs, 0, 16))).message).toContain("3 bytes came back");
    expect((await rejection(s.sha(REGION.lfs, 0, 16))).message).toContain("want 32");
  });

  it("cannot be held by a device that never stops sending", async () => {
    const flood: PortIO = {
      read: () => Promise.resolve(new Uint8Array(512).fill(0xa5)),
      write: () => Promise.resolve(),
    };
    const c = new MaintClient(flood, em, { timeouts: FAST });
    const t = Date.now();
    expect((await rejection(c.info())).code).toBe("MAINT_FLOOD");
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it("waits longer for the SHA-256 of the external flash", async () => {
    expect(MAINT_TIMEOUTS.extShaMs).toBeGreaterThanOrEqual(10_000);
    const ext = new Uint8Array(0x40000).fill(0xff);
    const link = new FakeLink((req, l) => {
      l.reply(respFrame(0, req.seq, sha(ext)), 150); // slower than replyMs (60)
    });
    const c = new MaintClient(link.io, em, { timeouts: { ...FAST, tries: 1 } });
    expect(await c.sha(REGION.ext, 0, ext.length)).toBe(
      createHash("sha256").update(ext).digest("hex"),
    );
    // The same delay on an internal region is no reply.
    const e = await rejection(c.sha(REGION.lfs, 0, ext.length));
    expect(e.code).toBe("MAINT_NO_REPLY");
  });

  it("rewrites a sector whose WRITE_SECTOR reply was lost, then confirms it by SHA-256", async () => {
    let writes = 0;
    const d = device({ lose: (r) => r.cmd === 3 && writes++ === 0 });
    const logs: string[] = [];
    const c = new MaintClient(d.link.io, em, {
      timeouts: FAST,
      log: (_l, t) => logs.push(t),
    });
    const data = new Uint8Array(SECTOR).fill(0x42);
    await c.writeSector(REGION.lfs, 0x2000, data);
    expect(d.link.sent.map((r) => r.cmd)).toEqual([3, 3, 4]);
    expect(d.lfs.subarray(0x2000, 0x3000)).toEqual(data);
    expect(logs.join("\n")).toContain("writing it again");
    expect(logs.join("\n")).not.toMatch(/42424242/);
  });

  it("confirms by SHA-256 when every try went unanswered, and fails when the sector differs", async () => {
    const d = device({ lose: (r) => r.cmd === 3 });
    const c = new MaintClient(d.link.io, em, { timeouts: FAST });
    const data = new Uint8Array(SECTOR).fill(0x17);
    await c.writeSector(REGION.lfs, 0, data);
    expect(d.link.sent.map((r) => r.cmd)).toEqual([3, 3, 3, 4]);

    const lost = device({ lose: (r) => r.cmd === 3, noWrite: (r) => r.cmd === 3 });
    const l = new MaintClient(lost.link.io, em, { timeouts: FAST });
    const e = await rejection(l.writeSector(REGION.lfs, 0, data));
    expect(e.code).toBe("MAINT_VERIFY");
  });

  it("retries a Verify status and stops at once on a refusal", async () => {
    let n = 0;
    const flaky = new FakeLink((req, link) => {
      if (req.cmd === 3) link.reply(respFrame(n++ === 0 ? 6 : 0, req.seq, new Uint8Array(0)));
      else link.reply(respFrame(0, req.seq, sha(new Uint8Array(SECTOR).fill(1))));
    });
    const c = new MaintClient(flaky.io, em, { timeouts: FAST });
    await c.writeSector(REGION.lfs, 0, new Uint8Array(SECTOR).fill(1));
    expect(flaky.sent.map((r) => r.cmd)).toEqual([3, 3, 4]);

    const refuse = new FakeLink((req, link) => {
      link.reply(respFrame(4, req.seq, new Uint8Array(0)));
    });
    const r = new MaintClient(refuse.io, em, { timeouts: FAST });
    const e = await rejection(r.writeSector(REGION.lfs, 0, new Uint8Array(SECTOR)));
    expect(e.code).toBe("MAINT_STATUS");
    expect(e.message).toContain("Range");
    expect(refuse.sent).toHaveLength(1);
    await expect(r.writeSector(REGION.lfs, 0, new Uint8Array(10))).rejects.toThrow(/4096/);
  });

  it("treats a missing reply to TO_BOOTLOADER as done, but not a refusal", async () => {
    const silent = new FakeLink(() => undefined);
    await new MaintClient(silent.io, em, { timeouts: FAST }).requestBootloader();
    expect(silent.sent.map((r) => r.cmd)).toEqual([5]);
    const gone: PortIO = {
      read: () => Promise.reject(new DeviceError("SERIAL_LOST", "in-maint", "gone")),
      write: () => Promise.resolve(),
    };
    await new MaintClient(gone, em, { timeouts: FAST }).requestBootloader();
    // Any link error counts as the reset (the CLI client does the same), SERIAL_IO included.
    for (const code of ["SERIAL_IO", "MAINT_LINK"]) {
      const io: PortIO = {
        read: () => Promise.reject(new DeviceError("SERIAL_TIMEOUT", "in-maint", "quiet")),
        write: () => Promise.reject(new DeviceError(code, "in-maint", "write failed")),
      };
      await new MaintClient(io, em, { timeouts: FAST }).requestBootloader();
    }
    // A Stop is not a reset.
    const stopped: PortIO = {
      read: () => Promise.reject(new DeviceError("SERIAL_ABORTED", "in-maint", "stop")),
      write: () => Promise.resolve(),
    };
    expect(
      (await rejection(new MaintClient(stopped, em, { timeouts: FAST }).requestBootloader())).code,
    ).toBe("SERIAL_ABORTED");
    const refuse = new FakeLink((req, link) => {
      link.reply(respFrame(1, req.seq, new Uint8Array(0)));
    });
    const e = await rejection(
      new MaintClient(refuse.io, em, { timeouts: FAST }).requestBootloader(),
    );
    expect(e.code).toBe("MAINT_STATUS");
  });
});

describe("syncRegion", () => {
  it("writes only the sectors that differ and checks the whole region", async () => {
    const d = device();
    const c = new MaintClient(d.link.io, em, { timeouts: FAST });
    const target = d.lfs.slice();
    flip(target, 5);
    flip(target, 0x3000 + 9);
    const r = await syncRegion(c, REGION.lfs, target, d.lfs.slice());
    expect(r).toEqual({ written: 2, sectors: 16 });
    expect(d.lfs).toEqual(target);
    const writes = d.link.sent.filter((x) => x.cmd === 3);
    expect(writes).toHaveLength(2);
  });

  it("reads the region and repairs it once when the assumed contents were wrong", async () => {
    const d = device();
    const c = new MaintClient(d.link.io, em, { timeouts: FAST });
    const target = d.lfs.slice();
    const stale = d.lfs.slice();
    flip(d.lfs, 0x5000, 0xff); // the device changed behind our back
    const r = await syncRegion(c, REGION.lfs, target, stale);
    expect(r.written).toBe(1);
    expect(d.lfs).toEqual(target);
    expect(d.link.sent.filter((x) => x.cmd === 4)).toHaveLength(2);
  });

  it("fails when the region will not take the data", async () => {
    const d = device({ noWrite: () => true });
    const c = new MaintClient(d.link.io, em, { timeouts: FAST });
    const target = new Uint8Array(0x10000).fill(0xff);
    const e = await rejection(syncRegion(c, REGION.lfs, target, d.lfs.slice()));
    expect(e.code).toBe("MAINT_VERIFY");
    expect(e.state).toBe("in-maint");
    await expect(syncRegion(c, REGION.lfs, target, new Uint8Array(10))).rejects.toThrow(/layout/);
  });

  it("stops between sectors when asked", async () => {
    const d = device();
    const c = new MaintClient(d.link.io, em, { timeouts: FAST });
    const target = new Uint8Array(0x10000).fill(0);
    let n = 0;
    await expect(
      syncRegion(c, REGION.lfs, target, d.lfs.slice(), {
        between: () => {
          if (n++ === 2) throw new DeviceError("ABORTED", "in-maint", "Cancelled.");
        },
      }),
    ).rejects.toThrow("Cancelled.");
    expect(d.link.sent.filter((x) => x.cmd === 3)).toHaveLength(2);
  });
});

it("the write-disabled text gives the restart of a board without a reset button", () => {
  const t = writeDisabledText(100, "Hold the button, then connect the cable");
  expect(t).toContain("(hold the button, then connect the cable)");
  expect(t).not.toContain("unplug it and plug it back in");
});

it("the write-disabled text names the watchdog and the power cycle", () => {
  const t = writeDisabledText(100);
  expect(t).toContain("100 ms");
  expect(t).toContain("Power-cycle");
});
