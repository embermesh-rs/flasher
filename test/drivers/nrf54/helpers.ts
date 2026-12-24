import type { RunCtx } from "../../../src/drivers/types";
import type { BoardInfo } from "../../../src/wasm/types";

/** The em-web boards() entry for xiao-nrf54l15. */
export const board: BoardInfo = {
  name: "xiao-nrf54l15",
  alias: "xiao54",
  chip: "nRF54L15",
  flashSize: 0x17_d000,
  app: { addr: 0, len: 0x14_a000 },
  data: [
    { addr: 0x14_a000, len: 0x4000 },
    { addr: 0x14_e000, len: 0x1_7000 },
  ],
  ext: null,
  backupFiles: [
    { name: "lfs.bin", space: "rram", addr: 0x14_e000, size: 0x1_7000 },
    { name: "bond.bin", space: "rram", addr: 0x14_a000, size: 0x4000 },
    { name: "full.bin", space: "rram", addr: 0, size: 0x16_5000 },
  ],
};

export interface Ctx extends RunCtx {
  steps: { step: string; done: number; total: number }[];
  logs: { level: string; text: string }[];
  ac: AbortController;
}

export function makeCtx(o: { onProgress?: (c: Ctx) => void } = {}): Ctx {
  const ac = new AbortController();
  const c: Ctx = {
    ac,
    signal: ac.signal,
    steps: [],
    logs: [],
    progress(p) {
      c.steps.push(p);
      o.onProgress?.(c);
    },
    log(level, text) {
      c.logs.push({ level, text });
    },
    ui: {
      pickPort: () => Promise.reject(new Error("no serial here")),
      pickDrive: () => Promise.reject(new Error("no drive here")),
      instruct: () => Promise.resolve(),
      confirm: () => Promise.resolve(true),
      chooseData: () => Promise.reject(new Error("not asked on an nRF54L15")),
    },
  };
  return c;
}

/** One Intel HEX record. */
export function rec(type: number, addr: number, data: number[]): string {
  const bytes = [data.length, (addr >> 8) & 0xff, addr & 0xff, type, ...data];
  const sum = (0x100 - (bytes.reduce((a, b) => a + b, 0) & 0xff)) & 0xff;
  return ":" + [...bytes, sum].map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join("");
}

/** A HEX file with `spans` (each split into 16-byte records), using extended linear addresses. */
export function hexOf(spans: { addr: number; data: Uint8Array }[]): Uint8Array {
  const lines: string[] = [];
  let upper = -1;
  for (const s of spans) {
    for (let off = 0; off < s.data.length; off += 16) {
      const a = s.addr + off;
      if (a >>> 16 !== upper) {
        upper = a >>> 16;
        lines.push(rec(4, 0, [(upper >> 8) & 0xff, upper & 0xff]));
      }
      lines.push(rec(0, a & 0xffff, [...s.data.subarray(off, Math.min(off + 16, s.data.length))]));
    }
  }
  lines.push(rec(1, 0, []));
  return new TextEncoder().encode(lines.join("\r\n") + "\r\n");
}

export function pattern(len: number, seed: number): Uint8Array {
  const b = new Uint8Array(len);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < len; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    b[i] = x & 0xff;
  }
  return b;
}
