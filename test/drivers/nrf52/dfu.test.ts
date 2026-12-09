import { describe, expect, it } from "vitest";
import {
  DFU_TIMING,
  DFU_UPDATE_MODE_APP,
  DFU_UPDATE_MODE_BL,
  dfuSend,
  startPayload,
  eraseWaitMs,
  hciFrame,
  parseAck,
  slipDecode,
  slipEncode,
  type DfuTiming,
} from "../../../src/drivers/nrf52/dfu";
import { crc16 } from "../../../src/drivers/nrf52/dfupkg";
import { DeviceError, type RunCtx } from "../../../src/drivers/types";
import type { PortIO } from "../../../src/transport/serial";
import vectors from "./vectors.json";

const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, "hex"));
const toHex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

describe("framing against adafruit-nrfutil vectors", () => {
  it("crc16 matches calc_crc16 (init 0xFFFF)", () => {
    expect(vectors.crc.length).toBeGreaterThan(0);
    for (const v of vectors.crc) expect(crc16(hex(v.in))).toBe(v.crc);
  });
  it("slip encoding matches and round-trips", () => {
    for (const v of vectors.slip) {
      expect(toHex(slipEncode(hex(v.in)))).toBe(v.out);
      expect(slipDecode(hex(v.out))).toEqual(hex(v.in));
    }
  });
  it("HCI frames match, with the sequence counting 1,2,..,7,0,1,..", () => {
    expect(vectors.hci.length).toBe(12);
    vectors.hci.forEach((v, i) => {
      expect(toHex(hciFrame((i + 1) % 8, hex(v.payload)))).toBe(v.frame);
    });
  });
  it("slipDecode rejects a bad escape and an escape at the end", () => {
    expect(slipDecode(Uint8Array.of(0xdb, 0x01))).toBeNull();
    expect(slipDecode(Uint8Array.of(0x01, 0xdb))).toBeNull();
  });
  it("parseAck reads the ack number and checks the header sum and type", () => {
    const hdr = (b0: number, b1 = 0, b2 = 0): Uint8Array =>
      Uint8Array.of(b0, b1, b2, -(b0 + b1 + b2) & 0xff);
    expect(parseAck(hdr(5 << 3))).toBe(5);
    expect(parseAck(hdr(0x40))).toBe(0);
    expect(parseAck(Uint8Array.of(5 << 3, 0, 0, 0))).toBeNull(); // bad sum
    expect(parseAck(hdr(5 << 3, 0x0e))).toBeNull(); // not an ack
    expect(parseAck(Uint8Array.of(1, 2))).toBeNull();
    // a header whose checksum byte is 0xC0 travels escaped
    const esc = hdr(0x40);
    expect(esc[3]).toBe(0xc0);
    const dec = slipDecode(slipEncode(esc));
    expect(dec && parseAck(dec)).toBe(0);
  });
  it("erase wait: at least 0.5 s, else (size/4096 + 1) x 89.7 ms", () => {
    expect(eraseWaitMs(0)).toBe(500);
    expect(eraseWaitMs(4096 * 3)).toBe(500);
    expect(eraseWaitMs(1024 * 1024)).toBeCloseTo(257 * 89.7, 6);
  });
  it("uses the adafruit-nrfutil timing constants", () => {
    expect(DFU_TIMING.pageEraseMs).toBe(89.7);
    expect(DFU_TIMING.pageWriteMs).toBeCloseTo(102.4, 6);
  });
});

// --- A fake bootloader ----------------------------------------------------------------------

interface Behaviour {
  /** Called with the index of each received frame (0-based, counting retries); true: swallow it. */
  dropFrame?: (n: number) => boolean;
  /** true: accept the frame but lose the ack. */
  dropAck?: (n: number) => boolean;
  /** true: answer with the ack for the same seq (a refusal) and do not accept it. */
  nack?: (n: number) => boolean;
  /** Stop answering from this frame index on. */
  silentFrom?: number;
  /** Throw this from write() at this frame index. */
  failWriteAt?: { n: number; error: Error };
  /** Called after each frame. */
  onFrame?: (n: number) => void;
  /**
   * At this frame index the SLIP receiver overflows, as OTAFIX's does on more than 600 bytes
   * without a frame end (hci_transport.c, HCI_SLIP_RX_OVERFLOW: it then receives into the 5-byte
   * ack buffer). From then on every longer frame overflows again and is dropped without an ack,
   * until a frame of at most 5 bytes arrives (RX_RDY re-registers the 600-byte buffer).
   */
  overflowAt?: number;
}

interface Received {
  seq: number;
  op: number;
  payload: Uint8Array;
}

class FakeBootloader {
  readonly accepted: Received[] = [];
  frames = 0;
  #expected = 1;
  #queue: number[] = [];
  #deaf = false;
  #waiter: (() => void) | null = null;
  readonly #b: Behaviour;

  constructor(b: Behaviour = {}) {
    this.#b = b;
  }

  readonly io: PortIO = {
    read: async (o) => {
      const deadline = Date.now() + (o?.timeoutMs ?? 60_000);
      while (this.#queue.length === 0) {
        const left = deadline - Date.now();
        if (left <= 0) {
          throw new DeviceError("SERIAL_TIMEOUT", "untouched", "no data");
        }
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, left);
          this.#waiter = () => {
            clearTimeout(t);
            resolve();
          };
        });
      }
      // Hand data out in 1-3 byte pieces to exercise reassembly.
      const take = Math.min(this.#queue.length, 1 + (this.frames % 3));
      return Uint8Array.from(this.#queue.splice(0, take));
    },
    write: (data) => {
      const n = this.frames++;
      if (this.#b.failWriteAt?.n === n) return Promise.reject(this.#b.failWriteAt.error);
      this.#b.onFrame?.(n);
      if (this.#b.silentFrom !== undefined && n >= this.#b.silentFrom) return Promise.resolve();
      if (this.#b.dropFrame?.(n) === true) return Promise.resolve();
      if (n === this.#b.overflowAt) this.#deaf = true;
      if (this.#deaf) {
        if (data[0] === 0xc0 && data[data.length - 1] === 0xc0 && data.length - 2 <= 5) {
          this.#deaf = false;
        }
        return Promise.resolve();
      }
      const rx = this.#parse(data);
      if (rx === null) return Promise.resolve(); // corrupt: bootloader ignores it
      let ack = this.#expected;
      if (this.#b.nack?.(n) === true) {
        ack = rx.seq;
      } else if (rx.seq === this.#expected) {
        this.accepted.push(rx);
        this.#expected = (this.#expected + 1) % 8;
        ack = this.#expected;
      }
      if (this.#b.dropAck?.(n) !== true) this.#reply(ack);
      return Promise.resolve();
    },
  };

  #parse(data: Uint8Array): Received | null {
    if (data[0] !== 0xc0 || data[data.length - 1] !== 0xc0) return null;
    const dec = slipDecode(data.subarray(1, data.length - 1));
    if (dec === null || dec.length < 6) return null;
    const crc = crc16(dec.subarray(0, dec.length - 2));
    if (crc !== (dec[dec.length - 2] ?? 0) + ((dec[dec.length - 1] ?? 0) << 8)) return null;
    const len = ((dec[1] ?? 0) >> 4) + ((dec[2] ?? 0) << 4);
    if (len !== dec.length - 6) return null;
    const payload = dec.subarray(4, dec.length - 2);
    const op = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(
      0,
      true,
    );
    return { seq: (dec[0] ?? 0) & 7, op, payload: payload.slice() };
  }

  #reply(ack: number): void {
    const b0 = ack << 3;
    const hdr = Uint8Array.of(b0, 0, 0, -b0 & 0xff);
    this.#queue.push(0xc0, ...slipEncode(hdr), 0xc0);
    this.#waiter?.();
  }
}

function makeCtx(signal: AbortSignal = new AbortController().signal) {
  const progress: { step: string; done: number; total: number }[] = [];
  const logs: string[] = [];
  const ctx: RunCtx = {
    signal,
    progress: (p) => progress.push(p),
    log: (_l, text) => logs.push(text),
    ui: {
      pickPort: () => Promise.reject(new Error("unused")),
      pickDrive: () => Promise.reject(new Error("unused")),
      instruct: () => Promise.reject(new Error("unused")),
      confirm: () => Promise.reject(new Error("unused")),
    },
  };
  return { ctx, progress, logs };
}

const FAST: Partial<DfuTiming> = {
  ackTimeoutMs: 40,
  startAckTimeoutMs: 40,
  pageWriteMs: 0,
  pageEraseMs: 0,
  minEraseWaitMs: 0,
};

function pkg(size = 10_000): { bin: Uint8Array; dat: Uint8Array } {
  const bin = new Uint8Array(size);
  for (let i = 0; i < size; i++) bin[i] = (i * 7 + 3) & 0xff; // includes C0 and DB bytes
  return { bin, dat: Uint8Array.from({ length: 14 }, (_, i) => i + 1) };
}

async function failure(p: Promise<void>): Promise<DeviceError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DeviceError) return e;
    throw e;
  }
  throw new Error("expected a DeviceError");
}

describe("dfuSend", () => {
  it("runs START, INIT, DATA..., STOP with the right bytes and reports per page", async () => {
    const fake = new FakeBootloader();
    const { ctx, progress } = makeCtx();
    const p = pkg();
    await dfuSend(fake.io, p, ctx, FAST);
    const ops = fake.accepted.map((r) => r.op);
    expect(ops[0]).toBe(3);
    expect(ops[1]).toBe(1);
    expect(ops.slice(2, -1).every((o) => o === 4)).toBe(true);
    expect(ops.at(-1)).toBe(5);
    const start = fake.accepted[0]?.payload;
    expect(toHex(start ?? new Uint8Array())).toBe(
      "03000000" + "04000000" + "00000000" + "00000000" + "10270000",
    );
    const init = fake.accepted[1]?.payload.subarray(4);
    expect(init).toEqual(Uint8Array.of(...p.dat, 0, 0));
    const data = fake.accepted.slice(2, -1).map((r) => r.payload.subarray(4));
    expect(data.length).toBe(Math.ceil(10_000 / 512));
    expect(data.every((d, i) => d.length === (i === data.length - 1 ? 10_000 % 512 : 512))).toBe(
      true,
    );
    expect(Buffer.concat(data)).toEqual(Buffer.from(p.bin));
    // pages: after packets 8 and 16, and the final partial one
    expect(progress.map((x) => x.done)).toEqual([0, 4096, 8192, 10_000]);
    expect(progress.every((x) => x.total === 10_000)).toBe(true);
  });

  it("wraps the 3-bit sequence number over many packets", async () => {
    const fake = new FakeBootloader();
    await dfuSend(fake.io, pkg(512 * 20), makeCtx().ctx, FAST);
    expect(fake.accepted.length).toBe(23);
    expect(fake.accepted.map((r) => r.seq)).toEqual(
      Array.from({ length: 23 }, (_, i) => (i + 1) % 8),
    );
  });

  it("accepts the minimum image (one byte)", async () => {
    const fake = new FakeBootloader();
    await dfuSend(fake.io, pkg(1), makeCtx().ctx, FAST);
    expect(fake.accepted.length).toBe(4);
  });

  it("retries a dropped frame and delivers each packet once", async () => {
    const fake = new FakeBootloader({ dropFrame: (n) => n === 5 });
    const { ctx, logs } = makeCtx();
    const p = pkg();
    await dfuSend(fake.io, p, ctx, FAST);
    expect(fake.accepted.length).toBe(2 + 20 + 1);
    expect(Buffer.concat(fake.accepted.slice(2, -1).map((r) => r.payload.subarray(4)))).toEqual(
      Buffer.from(p.bin),
    );
    expect(logs.some((l) => l.includes("resending"))).toBe(true);
  });

  it("a lost ack makes a resend that the bootloader ignores as a duplicate", async () => {
    const fake = new FakeBootloader({ dropAck: (n) => n === 4 });
    await dfuSend(fake.io, pkg(), makeCtx().ctx, FAST);
    expect(fake.accepted.length).toBe(23);
    expect(fake.frames).toBe(24 + 1); // plus the 4-byte revive frame before the resend
  });

  it("revives a bootloader whose SLIP receiver overflowed before resending (OTAFIX deaf state)", async () => {
    // Bench, lab RAK3401, OTAFIX 0.9.2: after 700 bytes without C0 the bootloader acked none of 4
    // sends of the next data packet (1 s apart); one C0 00 00 00 00 C0 frame made it ack again.
    const fake = new FakeBootloader({ overflowAt: 10 });
    const p = pkg();
    await dfuSend(fake.io, p, makeCtx().ctx, FAST);
    expect(fake.accepted.length).toBe(2 + 20 + 1);
    expect(Buffer.concat(fake.accepted.slice(2, -1).map((r) => r.payload.subarray(4)))).toEqual(
      Buffer.from(p.bin),
    );
  });

  it("retries after a refusal (ack for the same seq)", async () => {
    const fake = new FakeBootloader({ nack: (n) => n === 3 || n === 4 });
    await dfuSend(fake.io, pkg(), makeCtx().ctx, FAST);
    expect(fake.accepted.length).toBe(23);
  });

  it("fails with DFU_NACK, state interrupted, when refusals outlast the retries", async () => {
    const fake = new FakeBootloader({ nack: (n) => n >= 3 });
    const e = await failure(dfuSend(fake.io, pkg(), makeCtx().ctx, FAST));
    expect(e.code).toBe("DFU_NACK");
    expect(e.state).toBe("interrupted");
    expect(fake.frames).toBe(3 + 4 + 3); // 3 good, then 1 + 3 retries, each retry after a revive frame
  });

  it("fails with DFU_TIMEOUT after the retries when the bootloader goes silent", async () => {
    const fake = new FakeBootloader({ silentFrom: 6 });
    const e = await failure(dfuSend(fake.io, pkg(), makeCtx().ctx, FAST));
    expect(e.code).toBe("DFU_TIMEOUT");
    expect(e.state).toBe("interrupted");
    expect(fake.frames).toBe(6 + 4 + 3); // each of the 3 retries follows a revive frame
  });

  it("a silent bootloader at START is DFU_TIMEOUT with state interrupted", async () => {
    const fake = new FakeBootloader({ silentFrom: 0 });
    const e = await failure(dfuSend(fake.io, pkg(), makeCtx().ctx, FAST));
    expect(e.code).toBe("DFU_TIMEOUT");
    expect(e.state).toBe("interrupted");
  });

  it("ignores noise and late acks of earlier packets", async () => {
    const fake = new FakeBootloader({ dropFrame: (n) => n === 2 });
    await dfuSend(fake.io, pkg(2000), makeCtx().ctx, FAST);
    expect(fake.accepted.length).toBe(2 + 4 + 1);
  });

  it("abort before START: DFU_ABORTED, in-bootloader, nothing written", async () => {
    const ac = new AbortController();
    ac.abort();
    const fake = new FakeBootloader();
    const e = await failure(dfuSend(fake.io, pkg(), makeCtx(ac.signal).ctx, FAST));
    expect(e.code).toBe("DFU_ABORTED");
    expect(e.state).toBe("in-bootloader");
    expect(fake.frames).toBe(0);
  });

  it("abort mid-transfer stops between packets: DFU_ABORTED, interrupted", async () => {
    const ac = new AbortController();
    const fake = new FakeBootloader({
      onFrame: (n) => {
        if (n === 6) ac.abort();
      },
    });
    const e = await failure(dfuSend(fake.io, pkg(), makeCtx(ac.signal).ctx, FAST));
    expect(e.code).toBe("DFU_ABORTED");
    expect(e.state).toBe("interrupted");
    expect(fake.frames).toBe(7); // the packet in flight completed, none after
  });

  it("a transport error keeps its code and gets the DFU state", async () => {
    const lost = new DeviceError("SERIAL_LOST", "untouched", "gone");
    const fake = new FakeBootloader({ failWriteAt: { n: 4, error: lost } });
    const e = await failure(dfuSend(fake.io, pkg(), makeCtx().ctx, FAST));
    expect(e.code).toBe("SERIAL_LOST");
    expect(e.state).toBe("interrupted");
  });

  it("a non-DeviceError from the port becomes DFU_IO", async () => {
    const fake = new FakeBootloader({ failWriteAt: { n: 0, error: new TypeError("boom") } });
    const e = await failure(dfuSend(fake.io, pkg(), makeCtx().ctx, FAST));
    expect(e.code).toBe("DFU_IO");
  });

  it("refuses an empty image or a short init packet before touching the port", async () => {
    const fake = new FakeBootloader();
    const empty = await failure(
      dfuSend(fake.io, { bin: new Uint8Array(0), dat: pkg().dat }, makeCtx().ctx, FAST),
    );
    expect(empty.code).toBe("DFU_PACKAGE");
    expect(empty.state).toBe("in-bootloader");
    const short = await failure(
      dfuSend(fake.io, { bin: pkg(10).bin, dat: new Uint8Array(3) }, makeCtx().ctx, FAST),
    );
    expect(short.code).toBe("DFU_PACKAGE");
    expect(fake.frames).toBe(0);
  });
});

// --- START packet ----------------------------------------------------------------------------

describe("START packet", () => {
  // adafruit-nrfutil 0.5.3.post16: DFU_START_PACKET 3, DFU_UPDATE_MODE_BL 2, DFU_UPDATE_MODE_APP 4;
  // payload int32(START) int32(mode) int32(sd_size) int32(bl_size) int32(app_size), all LE.
  it("uses nrfutil's mode values", () => {
    expect(DFU_UPDATE_MODE_BL).toBe(2);
    expect(DFU_UPDATE_MODE_APP).toBe(4);
  });
  it("application: 03000000 04000000 00000000 00000000 <size>", () => {
    expect(toHex(startPayload("application", 0x9c40))).toBe(
      "03000000" + "04000000" + "00000000" + "00000000" + "409c0000",
    );
  });
  it("bootloader: 03000000 02000000 00000000 <size> 00000000", () => {
    expect(toHex(startPayload("bootloader", 0x9c40))).toBe(
      "03000000" + "02000000" + "00000000" + "409c0000" + "00000000",
    );
  });
  it("dfuSend puts the bootloader size in the bootloader slot, on the wire", async () => {
    const bl = new FakeBootloader();
    await dfuSend(bl.io, { ...pkg(4096), kind: "bootloader" }, makeCtx().ctx, FAST);
    const start = bl.accepted[0];
    expect(start?.op).toBe(3);
    expect(start?.seq).toBe(1);
    expect(toHex(start?.payload ?? new Uint8Array(0))).toBe(
      "03000000" + "02000000" + "00000000" + "00100000" + "00000000",
    );
  });
  it("dfuSend defaults to the application mode", async () => {
    const bl = new FakeBootloader();
    await dfuSend(bl.io, pkg(4096), makeCtx().ctx, FAST);
    expect(toHex(bl.accepted[0]?.payload ?? new Uint8Array(0))).toBe(
      "03000000" + "04000000" + "00000000" + "00000000" + "00100000",
    );
  });
  it("refuses a bootloader that is not whole words before START", async () => {
    const bl = new FakeBootloader();
    const e = await failure(
      dfuSend(bl.io, { ...pkg(4095), kind: "bootloader" }, makeCtx().ctx, FAST),
    );
    expect(e.code).toBe("DFU_PACKAGE");
    expect(e.state).toBe("in-bootloader");
    expect(bl.frames).toBe(0);
  });
});
