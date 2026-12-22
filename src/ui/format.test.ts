import { describe, expect, it } from "vitest";
import {
  ESP_BRIDGE_READ_BYTES_PER_SECOND,
  espReadSeconds,
  formatDuration,
  formatSize,
  hex,
  MB,
  regionShares,
  sharesToPx,
} from "./format";

describe("hex / formatSize", () => {
  it("formats addresses", () => {
    expect(hex(0)).toBe("0x0");
    expect(hex(0x9000)).toBe("0x9000");
    expect(hex(0xd0000)).toBe("0xD0000");
  });
  it("formats sizes", () => {
    expect(formatSize(0x4000)).toBe("16 KB");
    expect(formatSize(0x200000)).toBe("2 MB");
    expect(formatSize(0x180000)).toBe("1.5 MB");
    expect(formatSize(1536)).toBe("1.5 KB");
  });
});

describe("regionShares", () => {
  const sum = (a: number[]): number => a.reduce((x, y) => x + y, 0);

  it("returns nothing for no regions and all for one", () => {
    expect(regionShares([])).toEqual([]);
    expect(regionShares([123])).toEqual([1]);
  });
  it("is proportional when nothing is small", () => {
    const s = regionShares([100, 300], 0.09);
    expect(s[0]).toBeCloseTo(0.25);
    expect(s[1]).toBeCloseTo(0.75);
  });
  it("widens small regions to the minimum and takes the space from the large ones", () => {
    const s = regionShares([0x9000, 0x4000, 0x3000, 0x1c6000, 0x1000], 0.09);
    expect(sum(s)).toBeCloseTo(1);
    for (const v of s) expect(v).toBeGreaterThanOrEqual(0.09 - 1e-9);
    expect(s[3]).toBeGreaterThan(0.6);
    expect(s[4]).toBeCloseTo(0.09);
  });
  it("keeps the order of sizes among the unpinned regions", () => {
    const s = regionShares([10, 1000, 4000, 1], 0.05);
    expect(s[2] ?? 0).toBeGreaterThan(s[1] ?? 0);
  });
  it("treats zero, negative and non-finite sizes as the minimum", () => {
    const s = regionShares([0, -5, Number.NaN, 1000], 0.1);
    expect(sum(s)).toBeCloseTo(1);
    expect(s[0]).toBeCloseTo(0.1);
    expect(s[1]).toBeCloseTo(0.1);
    expect(s[2]).toBeCloseTo(0.1);
  });
  it("splits evenly when all sizes are zero", () => {
    const s = regionShares([0, 0, 0, 0], 0.09);
    for (const v of s) expect(v).toBeCloseTo(0.25);
  });
  it("splits evenly when the minimum cannot be met", () => {
    const s = regionShares([1, 1000, 1000], 0.5);
    for (const v of s) expect(v).toBeCloseTo(1 / 3);
  });
});

describe("sharesToPx", () => {
  it("adds up to the width exactly", () => {
    for (const w of [1, 99, 320, 357, 1000]) {
      const px = sharesToPx([0.09, 0.31, 0.2, 0.4], w);
      expect(px.reduce((a, b) => a + b, 0)).toBe(w);
      for (const p of px) expect(Number.isInteger(p)).toBe(true);
    }
  });
  it("rounds the width and handles empty and zero widths", () => {
    expect(sharesToPx([], 100)).toEqual([]);
    expect(sharesToPx([0.5, 0.5], 0)).toEqual([0, 0]);
    expect(sharesToPx([0.5, 0.5], 100.4)).toEqual([50, 50]);
    expect(sharesToPx([0.5, 0.5], -3)).toEqual([0, 0]);
  });
  it("copes with shares that do not sum to one", () => {
    expect(sharesToPx([1, 3], 100)).toEqual([25, 75]);
    expect(sharesToPx([0, 0], 10)).toEqual([5, 5]);
  });
});

describe("ESP read time", () => {
  it("is about 55 s for 8 MB at 145 KiB/s", () => {
    expect(espReadSeconds(8 * MB)).toBe(55);
    expect(espReadSeconds(16 * MB)).toBe(115);
    expect(espReadSeconds(1)).toBe(5);
  });
  it("is about 3 and a half minutes for the 8 MB behind a USB-UART bridge", () => {
    expect(espReadSeconds(8 * MB, ESP_BRIDGE_READ_BYTES_PER_SECOND)).toBe(205);
  });
  it("formats durations", () => {
    expect(formatDuration(55)).toBe("55 s");
    expect(formatDuration(110)).toBe("1 min 50 s");
    expect(formatDuration(120)).toBe("2 min");
  });
});
