import { describe, expect, it } from "vitest";
import { makeTar } from "../../scripts/lib/tar.mjs";
import { readUstarMember, UstarError } from "./ustar";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const text = (b: Uint8Array | null): string | null =>
  b === null ? null : new TextDecoder().decode(b);

describe("readUstarMember", () => {
  const tar = makeTar([
    { name: "tools/a.zip", data: enc("aaa") },
    { name: "tools/b.bin", data: new Uint8Array(1000).fill(7) },
    { name: "tools/empty", data: new Uint8Array(0) },
  ]);

  it("finds a member by its exact name, across block boundaries", () => {
    expect(text(readUstarMember(tar, "tools/a.zip"))).toBe("aaa");
    expect(readUstarMember(tar, "tools/b.bin")).toEqual(new Uint8Array(1000).fill(7));
    expect(readUstarMember(tar, "tools/empty")?.length).toBe(0);
  });

  it("returns a copy, not a view of the archive", () => {
    const got = readUstarMember(tar, "tools/a.zip");
    expect(got?.buffer).not.toBe(tar.buffer);
    expect(got?.byteLength).toBe(3);
  });

  it("returns null for a name that is absent or only close", () => {
    expect(readUstarMember(tar, "tools/missing")).toBeNull();
    expect(readUstarMember(tar, "a.zip")).toBeNull();
    expect(readUstarMember(tar, "tools/a.zi")).toBeNull();
    expect(readUstarMember(tar, "./tools/a.zip")).toBeNull();
    expect(readUstarMember(tar, "")).toBeNull();
  });

  it("returns null for an empty archive or an end block only", () => {
    expect(readUstarMember(new Uint8Array(0), "x")).toBeNull();
    expect(readUstarMember(new Uint8Array(1024), "x")).toBeNull();
  });

  it("joins the ustar prefix field to the name", () => {
    const t = makeTar([{ name: "file.bin", prefix: "tools/deep", data: enc("p") }]);
    expect(text(readUstarMember(t, "tools/deep/file.bin"))).toBe("p");
    expect(readUstarMember(t, "file.bin")).toBeNull();
  });

  it("ignores the prefix field of a header that is not ustar", () => {
    const t = makeTar([{ name: "file.bin", prefix: "tools", data: enc("p") }]);
    t.fill(0, 257, 263); // remove the magic
    expect(text(readUstarMember(t, "file.bin"))).toBe("p");
    expect(readUstarMember(t, "tools/file.bin")).toBeNull();
  });

  it.each(["1", "2", "5", "x", "g", "L", "K", "D"])(
    "skips a member of type %s (not a regular file)",
    (type) => {
      const t = makeTar([
        { name: "tools/a.zip", data: enc("evil"), type },
        { name: "tools/a.zip", data: enc("good") },
      ]);
      expect(text(readUstarMember(t, "tools/a.zip"))).toBe("good");
    },
  );

  it("accepts a NUL type flag as a regular file", () => {
    const t = makeTar([{ name: "tools/a.zip", data: enc("old") }]);
    t[156] = 0;
    expect(text(readUstarMember(t, "tools/a.zip"))).toBe("old");
  });

  it("returns the first of two members with the same name", () => {
    const t = makeTar([
      { name: "tools/a.zip", data: enc("one") },
      { name: "tools/a.zip", data: enc("two") },
    ]);
    expect(text(readUstarMember(t, "tools/a.zip"))).toBe("one");
  });

  it("stops at the end block, ignoring what follows it", () => {
    const t = Buffer.concat([
      makeTar([{ name: "x", data: enc("1") }]),
      makeTar([{ name: "tools/a.zip", data: enc("hidden") }]),
    ]);
    expect(readUstarMember(t, "tools/a.zip")).toBeNull();
  });

  it.each([
    ["non-octal digits", "9999999\0"],
    ["letters", "abc\0"],
    ["a sign", "-0000001\0"],
    ["a space inside", "00 0001\0"],
    ["empty", "\0"],
    ["twelve digits", "777777777777"],
  ])("rejects a size with %s", (_n, size) => {
    const t = makeTar([
      { name: "a", data: enc("x") },
      { name: "b", data: enc("y") },
    ]);
    t.fill(0, 124, 136);
    t.write(size, 124, "latin1");
    expect(() => readUstarMember(t, "b")).toThrow(UstarError);
  });

  it("rejects a base-256 size (high bit set)", () => {
    const t = makeTar([{ name: "a", data: enc("x") }]);
    t[124] = 0x80;
    expect(() => readUstarMember(t, "a")).toThrow(/bad size/);
  });

  it("rejects a member that runs past the end of the data", () => {
    const t = makeTar([{ name: "a", data: new Uint8Array(600) }]);
    expect(() => readUstarMember(t.subarray(0, 512 + 599), "a")).toThrow(/cut short/);
    expect(() => readUstarMember(t.subarray(0, 512), "a")).toThrow(/cut short/);
  });

  it("rejects a size that is huge but well-formed", () => {
    const t = makeTar([{ name: "a", data: enc("x") }]);
    t.write("77777777777\0", 124, "latin1");
    expect(() => readUstarMember(t, "a")).toThrow(/cut short/);
  });

  it("rejects a header cut off mid-block", () => {
    const t = makeTar([{ name: "a", data: enc("x") }]);
    expect(() => readUstarMember(t.subarray(0, 700), "zzz")).toThrow(/truncated header/);
    expect(() => readUstarMember(t.subarray(0, 100), "zzz")).toThrow(/truncated header/);
  });

  it("reads at most 256 entries", () => {
    const many = Array.from({ length: 300 }, (_, i) => ({ name: `f${String(i)}`, data: enc("x") }));
    const t = makeTar(many);
    expect(text(readUstarMember(t, "f255"))).toBe("x");
    expect(() => readUstarMember(t, "f256")).toThrow(/too many entries/);
    expect(() => readUstarMember(t, "absent")).toThrow(/too many entries/);
  });
});
