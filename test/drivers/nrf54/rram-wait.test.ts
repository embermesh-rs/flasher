// Reproduces the bench failure of RRAM writes on the XIAO nRF54L15 (NRF54_WRITE_FAILED with
// "Offset is outside the bounds of the DataView").
//
// On hardware (probe 69C403A1), a buffered RRAMC write stalls the AHB-AP while RRAMC commits, for
// longer than the 100 WAIT retries DAPjs configures in connect() (DAP_TransferConfigure). The probe
// then ends the DAP_TransferBlock early with ack WAIT (seen: count 4 of 14, ack 2). DAPjs answers
// with a 3-byte DAP_WriteABORT, the probe replies with 1 byte, and DAPjs's send() reads byte 1 of
// it, so a RangeError replaces the WAIT. probe-rs configures 0xFFFF WAIT retries and does not fail.
//
// StallingProbe models that: an RRAM block write that crosses the write buffer needs more WAIT
// retries than DAPjs's default; with fewer, the probe writes 4 words and answers WAIT; and
// DAP_WriteABORT gets a 1-byte reply, as the real probe gave.
import { describe, expect, it } from "vitest";
import { Nrf54 } from "../../../src/drivers/nrf54/driver";
import { DeviceError } from "../../../src/drivers/types";
import { Swd, dapjsFactory } from "../../../src/drivers/nrf54/swd";
import { DapUsbTransport } from "../../../src/drivers/nrf54/usb";
import { FakeProbe, FakeTarget, RRAM_SIZE } from "./fake-dap";
import { board, makeCtx, pattern } from "./helpers";

const LFS = 0x14_e000;
/** WAIT retries a write-buffer stall needs (DAPjs configures 100; probe-rs 0xFFFF). */
const STALL_RETRIES = 1000;
/** Words that fit in the write buffer before a block write stalls (WRITEBUFSIZE 32 x 16 B). */
const BUFFER_WORDS = 128;
const ACK_WAIT = 2;

class StallingProbe extends FakeProbe {
  waitRetry = 0;
  stalls = 0;
  abortReplies = 0;
  #rramWords = 0;
  #override: Uint8Array | null = null;

  override async transferOut(ep: number, data: BufferSource) {
    const req = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()
      : new Uint8Array(data).slice();
    const dv = new DataView(req.buffer);
    if (req[0] === 0x04 && req.length >= 4) this.waitRetry = dv.getUint16(2, true);
    if (req[0] === 0x08) {
      // The probe's reply to DAPjs's DAP_WriteABORT on the bench: the command byte only.
      this.abortReplies++;
      this.#override = new Uint8Array([0x08]);
      return { status: "ok" as const, bytesWritten: req.length };
    }
    const isDrwWrite = req[0] === 0x06 && ((req[4] ?? 0) & 0x0f) === 0x0d;
    if (isDrwWrite && this.target.tar < RRAM_SIZE) {
      const count = dv.getUint16(2, true);
      if (this.#rramWords + count > BUFFER_WORDS) {
        this.#rramWords = 0;
        if (this.waitRetry < STALL_RETRIES) {
          // The first words go through, then the AP stays busy past the retry budget.
          this.stalls++;
          const part = req.slice(0, 5 + 4 * 4);
          new DataView(part.buffer).setUint16(2, 4, true);
          await super.transferOut(ep, part);
          await super.transferIn(4, 64);
          this.#override = new Uint8Array([0x06, 4, 0, ACK_WAIT]);
          return { status: "ok" as const, bytesWritten: req.length };
        }
      }
      this.#rramWords += count;
    }
    return super.transferOut(ep, data);
  }

  override transferIn(ep: number, length: number) {
    const o = this.#override;
    if (o !== null) {
      this.#override = null;
      return Promise.resolve({ status: "ok" as const, data: new DataView(o.buffer) });
    }
    return super.transferIn(ep, length);
  }
}

describe("nRF54 RRAM writes through a stalling RRAMC write buffer", () => {
  it("writes a sector when RRAMC holds the bus longer than 100 WAIT retries", async () => {
    const t = new FakeTarget();
    const probe = new StallingProbe(t);
    const d = new Nrf54(board, {
      getDevice: () => Promise.resolve(probe),
      timing: { pollMs: 1, eraseAllTimeoutMs: 50 },
      sleep: () => Promise.resolve(),
    });
    const want = pattern(0x17000, 3);
    await d.writeData([{ file: "lfs.bin", data: want }], makeCtx());
    expect(t.rram.subarray(LFS, LFS + want.length)).toEqual(want);
    expect(probe.waitRetry).toBeGreaterThanOrEqual(STALL_RETRIES);
    await d.close();
  });

  it("reports a block write's WAIT, not a RangeError from the 1-byte DAP_WriteABORT reply", async () => {
    const t = new FakeTarget();
    const probe = new StallingProbe(t);
    const transport = new DapUsbTransport(probe);
    await transport.open();
    const dap = await dapjsFactory(transport);
    await dap.connect();
    // Force the stall past whatever budget connect() configured.
    probe.waitRetry = 0;
    const swd = new Swd(dap, transport.packetSize);
    await swd.powerUp();
    await swd.write32(0x5004_b500, 0x2001); // RRAMC CONFIG: WEN, buffered
    const err: unknown = await swd.writeWords(LFS, new Uint32Array(1024)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(probe.stalls).toBeGreaterThan(0);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(RangeError);
    expect((err as Error).message).toMatch(/WAIT/);
  });

  it("names a WAIT the probe gave up on, for the user, and keeps the ABORT failure", async () => {
    const t = new FakeTarget();
    const probe = new StallingProbe(t);
    // A probe that keeps a short retry budget whatever is configured.
    const transferOut = probe.transferOut.bind(probe);
    probe.transferOut = async (ep, data) => {
      const r = await transferOut(ep, data);
      probe.waitRetry = 0;
      return r;
    };
    const d = new Nrf54(board, {
      getDevice: () => Promise.resolve(probe),
      timing: { pollMs: 1, eraseAllTimeoutMs: 50 },
      sleep: () => Promise.resolve(),
    });
    const err: unknown = await d
      .writeData([{ file: "lfs.bin", data: pattern(0x17000, 4) }], makeCtx())
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(DeviceError);
    if (!(err instanceof DeviceError)) return;
    expect(err.code).toBe("NRF54_WRITE_FAILED");
    expect(err.state).toBe("interrupted");
    expect(err.message).toMatch(/SWD WAIT/);
    expect(err.message).toMatch(/DAP_TransferBlock ended with WAIT after 4 of 14/);
    // StallingProbe answers DAP_WriteABORT with one byte, as the bench probe did to DAPjs.
    expect(err.message).toMatch(/Clearing the debug port's error state afterwards failed too/);
    expect(probe.abortReplies).toBe(1);
    await d.close();
  });
});
