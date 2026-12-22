// QA attacks on G1/G3/G5 pure logic.
import { describe, expect, it } from "vitest";
import { createAckStore, ackKey, reportUrl, needsUntestedAck, ackBlocks } from "./untested";
import { searchBoards } from "./search";
import { listedBoards } from "../catalog/policy";
import { eligibleReleases, offeredTags } from "../../scripts/lib/releases-list.mjs";
import type { BoardInfo } from "../wasm/types";

const mem = (): Storage => {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  } as unknown as Storage;
};

describe("QA ack store", () => {
  it("key format and per-board isolation", () => {
    const s = mem();
    const a = createAckStore(s);
    a.set("heltec-t096", true);
    expect(s.getItem("em.untestedAck.heltec-t096")).toBe("1");
    expect(a.get("xiao-nrf54l15")).toBe(false);
    expect(createAckStore(s).get("heltec-t096")).toBe(true); // reload
    a.set("heltec-t096", false);
    expect(s.getItem(ackKey("heltec-t096"))).toBeNull();
  });
  it("storage that throws on every call never throws out and still remembers in memory", () => {
    const boom = {
      getItem() {
        throw new Error("x");
      },
      setItem() {
        throw new Error("x");
      },
      removeItem() {
        throw new Error("x");
      },
    };
    const a = createAckStore(boom);
    expect(a.get("b")).toBe(false);
    a.set("b", true);
    expect(a.get("b")).toBe(true);
    a.set("b", false);
    expect(a.get("b")).toBe(false);
  });
  it("values other than '1' in storage are not an ack", () => {
    const s = mem();
    s.setItem("em.untestedAck.b", "true");
    expect(createAckStore(s).get("b")).toBe(false);
  });
  it("prototype-ish board ids do not leak between boards", () => {
    const a = createAckStore(mem());
    a.set("__proto__", true);
    expect(a.get("constructor")).toBe(false);
    expect(a.get("toString")).toBe(false);
  });
  it("a tick cleared in another tab/after storage was emptied is honoured on the next read (memory must not go stale)", () => {
    const s = mem();
    const a = createAckStore(s);
    a.set("b", true);
    s.removeItem(ackKey("b"));
    expect(a.get("b")).toBe(false);
  });
});

describe("QA gating rules", () => {
  it("only an untested board, release source, not already EmberMesh, needs the tick", () => {
    expect(needsUntestedAck({ status: "untested" }, "release")).toBe(true);
    expect(needsUntestedAck({ status: "untested" }, "local")).toBe(false);
    expect(needsUntestedAck({ status: "ok" }, "release")).toBe(false);
    expect(needsUntestedAck({ status: "experimental" }, "release")).toBe(false);
    expect(ackBlocks({ status: "untested" }, "release", true)).toBe(false);
  });
  it("report URL carries only template, board and version; hostile titles are encoded", () => {
    const u = new URL(reportUrl("A&b=c#d é", "v1.0.0.1"));
    expect([...u.searchParams.keys()].sort()).toEqual(["board", "template", "version"]);
    expect(u.searchParams.get("board")).toBe("A&b=c#d é");
    expect([...new URL(reportUrl("x", null)).searchParams.keys()].sort()).toEqual([
      "board",
      "template",
    ]);
  });
});

const bi = (name: string, chip: string, status?: string): BoardInfo =>
  ({ name, chip, status }) as unknown as BoardInfo;
describe("QA listing and order", () => {
  it("status filters; unknown status values are never listed", () => {
    const l = listedBoards([
      bi("a", "nRF52840", "released"),
      bi("b", "nRF52840", "untested"),
      bi("c", "nRF52840", "unreleased"),
      bi("d", "nRF52840", "weird"),
      bi("e", "nRF52840", ""),
      bi("f", "nRF52840", "UNTESTED"),
    ]).map((b) => b.name);
    expect(l).toEqual(["a", "b"]);
  });
  it("old em-web: the four hidden boards stay hidden, others shown", () => {
    const l = listedBoards(
      ["rak3112", "rak4631", "lilygo-tdeck", "ablabs-xiao-nrf54l15-lr2021", "heltec-t1"].map((n) =>
        bi(n, "nRF52840"),
      ),
    ).map((b) => b.name);
    expect(l).toEqual(["heltec-t1"]);
  });
  it("untested boards sort by maker and name like the rest, and are found by the word", () => {
    const b = [
      { name: "A", maker: "m", chip: "nRF52840", status: "untested" },
      { name: "Z", maker: "m", chip: "ESP32-S3", status: "ok" },
      { name: "B", maker: "m", chip: "nRF52840", status: "ok" },
      { name: "C", maker: "m", chip: "ESP32-S3", status: "untested" },
    ];
    expect(searchBoards(b, "").map((x) => x.name)).toEqual(["A", "B", "C", "Z"]);
    expect(
      searchBoards(b, "UNTESTED", (x) => (x.status === "untested" ? "Untested" : "")).map(
        (x) => x.name,
      ),
    ).toEqual(["A", "C"]);
  });
});

describe("QA release list", () => {
  const rel = (tag: unknown, o: Record<string, unknown> = {}) => ({
    tag_name: tag,
    draft: false,
    published_at: "2026-01-01T00:00:00Z",
    assets: [{ name: "manifest.json" }, { name: "manifest.json.sig" }],
    ...o,
  });
  it("tag grammar, drafts, assets", () => {
    const got = eligibleReleases([
      rel("v1.2.3.4"),
      rel("v1.2.3.5-rc.1"),
      rel("v1.2.3"),
      rel("v1.2.3.4.5"),
      rel("v1.2.3.4-rc."),
      rel("v1.2.3.4-RC.1"),
      rel("v12345.1.1.1"),
      rel("v1.2.3.4\n"),
      rel(" v1.2.3.4"),
      rel("v2.0.0.0", { draft: true }),
      rel("v2.0.0.1", { draft: undefined }),
      rel("v2.0.0.2", { assets: [{ name: "manifest.json" }] }),
      rel("v2.0.0.3", { assets: [{ name: "manifest.json.sig" }] }),
      rel("v2.0.0.4", { assets: [{ name: "Manifest.json" }, { name: "manifest.json.sig" }] }),
      null,
      1,
      "s",
      [],
      { tag_name: 1 },
    ]).map((c: { tag: string }) => c.tag);
    expect(got).toEqual(["v1.2.3.5-rc.1", "v1.2.3.4"]); // newest version first
  });
  it("newest first by published_at, bad dates last, max 10, exclude honoured", () => {
    const rs = Array.from({ length: 12 }, (_, i) =>
      rel(`v1.0.0.${String(i)}`, {
        published_at: `2026-02-${String(i + 1).padStart(2, "0")}T00:00:00Z`,
      }),
    );
    rs.push(rel("v1.0.0.50", { published_at: "garbage" }), rel("v1.0.0.51", { published_at: 5 }));
    const tags = offeredTags(eligibleReleases(rs), ["v1.0.0.11"]);
    expect(tags).toHaveLength(10);
    expect(tags[0]).toBe("v1.0.0.10");
    expect(tags).not.toContain("v1.0.0.11");
    expect(tags).not.toContain("v1.0.0.50");
  });
  it("a draft whose tag duplicates a real release does not shadow it, and a duplicate does not double-list", () => {
    const got = eligibleReleases([
      rel("v1.0.0.1", { draft: true }),
      rel("v1.0.0.1"),
      rel("v1.0.0.1"),
    ]);
    expect(got.map((c: { tag: string }) => c.tag)).toEqual(["v1.0.0.1"]);
  });
});
