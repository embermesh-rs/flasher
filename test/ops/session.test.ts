import { describe, expect, it } from "vitest";
import {
  JOURNAL_KEY,
  PARTIAL_KEY,
  completeBackup,
  hasPartialData,
  journalClear,
  journalRead,
  journalWrite,
  makeBackup,
  newSession,
  setPartialData,
  sha256Hex,
} from "../../src/ops/session";
import type { SessionBackup } from "../../src/ops/types";

class MemStorage implements Storage {
  m = new Map<string, string>();
  get length(): number {
    return this.m.size;
  }
  clear(): void {
    this.m.clear();
  }
  getItem(k: string): string | null {
    return this.m.get(k) ?? null;
  }
  key(i: number): string | null {
    return Array.from(this.m.keys())[i] ?? null;
  }
  removeItem(k: string): void {
    this.m.delete(k);
  }
  setItem(k: string, v: string): void {
    this.m.set(k, v);
  }
}

describe("session", () => {
  it("finds the newest backup by board and device, replaces duplicates", () => {
    const s = newSession();
    const a = makeBackup("b", "A", new Map([["lfs.bin", new Uint8Array([1])]]));
    const b = makeBackup("b", "B", new Map());
    s.add(a);
    s.add(b);
    expect(s.current("b", "A")).toBe(a);
    expect(s.current("b", null)).toBe(b);
    expect(s.current("b", "C")).toBeNull();
    expect(s.current("x", null)).toBeNull();
    // An unsaved older backup of A stays (it may be the only copy); a saved one is replaced.
    const a2 = makeBackup("b", "A", new Map());
    s.add(a2);
    expect(s.backups).toHaveLength(3);
    expect(s.current("b", "A")).toBe(a2);
    a2.savedSha256 = "f".repeat(64);
    const a3 = makeBackup("b", "A", new Map());
    s.add(a3);
    expect(s.backups).toEqual([a, b, a3]);
    expect(a.files.get("lfs.bin")).toEqual(new Uint8Array([1]));
  });

  it("a partial backup replaces no complete one, and is never the complete backup", () => {
    const s = newSession();
    const whole = makeBackup("b", "a1", new Map([["lfs.bin", new Uint8Array([1])]]));
    whole.savedSha256 = "f".repeat(64);
    const partial = (): SessionBackup => ({ ...makeBackup("b", "a1", new Map()), partial: true });
    s.add(whole);
    const older = partial();
    s.add(older);
    const newer = partial();
    s.add(newer);
    // Not saved, so it may be the only copy of what was there.
    expect(s.backups).toEqual([whole, older, newer]);
    older.savedSha256 = "e".repeat(64);
    const wiped = makeBackup("b", "a1", new Map([["lfs.bin", new Uint8Array([0xff, 0xff])]]));
    s.add(wiped);
    expect(s.backups).toEqual([whole, newer, wiped]);
    expect(whole.files.get("lfs.bin")).toEqual(new Uint8Array([1]));
    expect(completeBackup(s, "b", "A1")).toBe(whole);
    expect(completeBackup(s, "b", "A2")).toBeNull();
    const whole2 = makeBackup("b", "a1", new Map());
    s.add(whole2);
    expect(s.backups).toEqual([newer, wiped, whole2]);
  });

  it("notes nodes whose data is not whole; bad storage reads as none", () => {
    const st = new MemStorage();
    setPartialData("a1", true, st);
    setPartialData("A1", true, st);
    setPartialData("B2", true, st);
    expect(hasPartialData("A1", st)).toBe(true);
    setPartialData("A1", false, st);
    expect(hasPartialData("a1", st)).toBe(false);
    expect(hasPartialData("b2", st)).toBe(true);
    setPartialData("B2", false, st);
    expect(st.getItem(PARTIAL_KEY)).toBeNull();
    for (const bad of ["{", "null", "5", '{"A1":1}']) {
      st.setItem(PARTIAL_KEY, bad);
      expect(hasPartialData("A1", st)).toBe(false);
    }
  });

  it("clear zeroes buffers and empties", () => {
    const s = newSession();
    const data = new Uint8Array([9, 9]);
    s.add(makeBackup("b", "A", new Map([["lfs.bin", data]])));
    s.clear();
    expect(s.backups).toHaveLength(0);
    expect(Array.from(data)).toEqual([0, 0]);
  });

  it("sha256Hex", async () => {
    expect(await sha256Hex(new TextEncoder().encode("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("journal", () => {
  it("writes only op, board and step", () => {
    const st = new MemStorage();
    const extra = { op: "restore", board: "b", step: "wipe", key: "SECRET", data: [1] } as const;
    journalWrite(extra, st);
    expect(JSON.parse(st.getItem(JOURNAL_KEY) ?? "null")).toEqual({
      op: "restore",
      board: "b",
      step: "wipe",
    });
    expect(journalRead(st)).toEqual({ op: "restore", board: "b", step: "wipe" });
    journalClear(st);
    expect(journalRead(st)).toBeNull();
  });

  it("ignores malformed or foreign content", () => {
    const st = new MemStorage();
    for (const raw of [
      "",
      "{",
      "null",
      "[]",
      '{"op":"nuke","board":"b","step":"s"}',
      '{"op":"flash","board":1,"step":"s"}',
    ]) {
      st.setItem(JOURNAL_KEY, raw);
      expect(journalRead(st)).toBeNull();
    }
  });

  it("is a no-op without storage", () => {
    expect(() => {
      journalWrite({ op: "flash", board: "b", step: "s" });
    }).not.toThrow();
    expect(journalRead()).toBeNull();
  });

  it("survives a throwing store", () => {
    const st = new MemStorage();
    st.setItem = () => {
      throw new Error("quota");
    };
    expect(() => {
      journalWrite({ op: "flash", board: "b", step: "s" }, st);
    }).not.toThrow();
  });
});
