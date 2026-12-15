// The em-web `inspectOta` adapter: uses the real function when the vendored wasm has it, and a
// clear error until then.
import { describe, expect, it } from "vitest";
import { makeInspectOta, normaliseInspected } from "../../src/wasm/ota-inspect";
import * as vendored from "../../vendor/em-web/em_web.js";

const GOOD = {
  board: "lilygo-tdeck",
  role: "companion",
  version: "v1.20.0.0",
  bodyOffset: 160,
  bodyLen: 1000,
  sha256: "ab".repeat(32),
  unsigned: false,
};

describe("makeInspectOta", () => {
  it("throws E_OTA_UNAVAILABLE when the module has no inspectOta", () => {
    const f = makeInspectOta({});
    expect(() => f(new Uint8Array(1), "lilygo-tdeck", "companion")).toThrow(
      expect.objectContaining({ code: "E_OTA_UNAVAILABLE" }) as Error,
    );
  });

  it("(until em-web is re-vendored) the vendored module has no inspectOta", () => {
    // When this fails, em-web now exports inspectOta: delete the adapter's fallback and this test.
    expect("inspectOta" in vendored).toBe(false);
  });

  it("calls the module's function and returns its result", () => {
    const seen: unknown[] = [];
    const f = makeInspectOta({
      inspectOta: (...args: unknown[]) => {
        seen.push(...args);
        return GOOD;
      },
    });
    const pkg = new Uint8Array(3);
    expect(f(pkg, "lilygo-tdeck", "companion")).toEqual(GOOD);
    expect(seen).toEqual([pkg, "lilygo-tdeck", "companion"]);
  });

  it("lets the module's E_OTA_* errors through", () => {
    const err = Object.assign(new Error("hash"), { code: "E_OTA_HASH" });
    const f = makeInspectOta({
      inspectOta: () => {
        throw err;
      },
    });
    expect(() => f(new Uint8Array(1), "a", "b")).toThrow(err);
  });
});

describe("normaliseInspected", () => {
  it("accepts the hash as bytes or as hex", () => {
    expect(normaliseInspected({ ...GOOD, sha256: new Uint8Array(32).fill(0xab) }).sha256).toBe(
      "ab".repeat(32),
    );
    expect(normaliseInspected(GOOD).sha256).toBe("ab".repeat(32));
  });
  it.each([
    ["no result", null],
    ["a string", "x"],
    ["bad body offset", { ...GOOD, bodyOffset: 0 }],
    ["short hash", { ...GOOD, sha256: "abcd" }],
    ["upper-case hash", { ...GOOD, sha256: "AB".repeat(32) }],
    ["missing unsigned", { ...GOOD, unsigned: undefined }],
    ["numeric version", { ...GOOD, version: 3 }],
  ])("rejects %s", (_n, v) => {
    expect(() => normaliseInspected(v)).toThrow(
      expect.objectContaining({ code: "E_OTA_FORMAT" }) as Error,
    );
  });
});
