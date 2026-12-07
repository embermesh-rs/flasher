import { beforeAll, describe, expect, it } from "vitest";
import { HexError, parseIntelHex, sameSpans } from "../../../src/drivers/nrf54/hex";
import { checkForeign } from "../../../vendor/em-web/em_web.js";
import { loadEm } from "../../load-em";
import { hexOf, pattern, rec } from "./helpers";

const enc = (lines: string[]): Uint8Array => new TextEncoder().encode(lines.join("\n") + "\n");
const EOF = rec(1, 0, []);

function hexErr(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    if (e instanceof HexError) return e.message;
    throw e;
  }
  throw new Error("expected a HexError");
}

describe("parseIntelHex", () => {
  it("merges contiguous records and orders spans", () => {
    const a = pattern(0x30, 1);
    const b = pattern(0x10, 2);
    const spans = parseIntelHex(
      hexOf([
        { addr: 0x2_0000, data: b },
        { addr: 0x1000, data: a },
      ]),
    );
    expect(spans).toEqual([
      { addr: 0x1000, data: a },
      { addr: 0x2_0000, data: b },
    ]);
  });

  it("handles extended segment addresses, start records and lower case", () => {
    const spans = parseIntelHex(
      enc([
        rec(2, 0, [0x10, 0x00]), // base 0x10000
        rec(0, 0x0010, [1, 2, 3, 4]).toLowerCase(),
        rec(3, 0, [0, 0, 0, 0]),
        rec(5, 0, [0, 0, 1, 0]),
        EOF,
      ]),
    );
    expect(spans).toEqual([{ addr: 0x1_0010, data: new Uint8Array([1, 2, 3, 4]) }]);
  });

  it("refuses broken files", () => {
    const good = rec(0, 0, [1, 2]);
    const bad = good.slice(0, -2) + "00";
    expect(hexErr(() => parseIntelHex(enc([bad, EOF])))).toMatch(/checksum/);
    expect(hexErr(() => parseIntelHex(enc([good])))).toMatch(/end-of-file/);
    expect(hexErr(() => parseIntelHex(enc([EOF, good])))).toMatch(/after the end-of-file/);
    expect(hexErr(() => parseIntelHex(enc([good, good, EOF])))).toMatch(/twice/);
    expect(hexErr(() => parseIntelHex(enc(["x" + good.slice(1), EOF])))).toMatch(/':'/);
    expect(hexErr(() => parseIntelHex(enc([rec(6, 0, []), EOF])))).toMatch(/unknown record/);
    expect(hexErr(() => parseIntelHex(enc([":0100000001", EOF])))).toMatch(/byte count|length/);
    expect(hexErr(() => parseIntelHex(enc([rec(4, 0, [1]), EOF])))).toMatch(/linear/);
    expect(hexErr(() => parseIntelHex(new Uint8Array([0x3a, 0xff, 0xfe])))).toMatch(/text|ASCII/);
    expect(hexErr(() => parseIntelHex(enc([good, EOF]), { maxBytes: 1 }))).toMatch(/too much/);
    expect(hexErr(() => parseIntelHex(enc([good, EOF]), { maxFileBytes: 4 }))).toMatch(/too large/);
    expect(
      hexErr(() => parseIntelHex(enc([rec(4, 0, [0xff, 0xff]), rec(0, 0xfffe, [1, 2, 3]), EOF]))),
    ).toMatch(/32-bit/);
  });

  it("accepts an empty image", () => {
    expect(parseIntelHex(enc([EOF]))).toEqual([]);
  });
});

describe("against em-web checkForeign", () => {
  beforeAll(() => {
    loadEm();
  });

  it("finds the same spans em-web plans to program", () => {
    const file = hexOf([
      { addr: 0, data: pattern(0x1810, 3) },
      { addr: 0x3100, data: pattern(0x20, 4) },
    ]);
    const v = checkForeign("xiao-nrf54l15", file);
    expect(v.refusals).toEqual([]);
    const step = v.plan?.steps.find((s) => s.kind === "program");
    if (step?.kind !== "program") throw new Error("no program step");
    expect(step.format).toBe("IntelHex");
    const spans = parseIntelHex(file);
    expect(sameSpans(spans, step.spans)).toBe(true);
    expect(sameSpans(spans.slice(1), step.spans)).toBe(false);
  });
});
