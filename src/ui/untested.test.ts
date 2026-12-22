import { describe, expect, it } from "vitest";
import { ackBlocks, ackKey, createAckStore, needsUntestedAck, reportUrl } from "./untested";

describe("reportUrl", () => {
  it("prefills only the board and the release, url-encoded", () => {
    expect(reportUrl("RAK3401 + RAK13302 1 W", "v1.19.0.1")).toBe(
      "https://github.com/embermesh-rs/embermesh/issues/new?template=hardware-test-report.yml&board=RAK3401%20%2B%20RAK13302%201%20W&version=v1.19.0.1",
    );
  });
  it("encodes characters that would break out of the query", () => {
    const url = new URL(reportUrl("A&b=c#d", "v1&x=1"));
    expect(url.searchParams.get("board")).toBe("A&b=c#d");
    expect(url.searchParams.get("version")).toBe("v1&x=1");
    expect([...url.searchParams.keys()]).toEqual(["template", "board", "version"]);
    expect(url.hash).toBe("");
  });
  it("leaves the version out when no release is loaded", () => {
    expect(reportUrl("Board", null)).not.toContain("version");
    expect(reportUrl("Board", "")).not.toContain("version");
  });
});

describe("install gate", () => {
  const untested = { status: "untested" as const };
  it("needs the acknowledgement for a release install on an untested board only", () => {
    expect(needsUntestedAck(untested, "release")).toBe(true);
    expect(needsUntestedAck({ status: "ok" }, "release")).toBe(false);
    expect(needsUntestedAck({ status: "experimental" }, "release")).toBe(false);
    expect(needsUntestedAck(untested, "local")).toBe(false);
  });
  it("blocks until acknowledged", () => {
    expect(ackBlocks(untested, "release", false)).toBe(true);
    expect(ackBlocks(untested, "release", true)).toBe(false);
    expect(ackBlocks({ status: "ok" }, "release", false)).toBe(false);
  });
});

function memoryStorage(): Storage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get length() {
      return data.size;
    },
    clear: () => {
      data.clear();
    },
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => {
      data.delete(k);
    },
    setItem: (k, v) => {
      data.set(k, v);
    },
  };
}

describe("ack store", () => {
  it("keeps the acknowledgement per board under em.untestedAck.<board> as 1", () => {
    const storage = memoryStorage();
    const a = createAckStore(storage);
    expect(a.get("rak4631")).toBe(false);
    a.set("rak4631", true);
    expect(storage.data.get("em.untestedAck.rak4631")).toBe("1");
    expect(ackKey("rak4631")).toBe("em.untestedAck.rak4631");
    expect(a.get("rak4631")).toBe(true);
    expect(a.get("heltec-t096")).toBe(false);
  });
  it("is read back by a new store (a later visit)", () => {
    const storage = memoryStorage();
    createAckStore(storage).set("rak4631", true);
    expect(createAckStore(storage).get("rak4631")).toBe(true);
  });
  it("clears", () => {
    const storage = memoryStorage();
    const a = createAckStore(storage);
    a.set("b", true);
    a.set("b", false);
    expect(storage.data.has("em.untestedAck.b")).toBe(false);
    expect(createAckStore(storage).get("b")).toBe(false);
  });
  it("falls back to memory when storage throws", () => {
    const broken: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    const a = createAckStore(broken);
    expect(a.get("b")).toBe(false);
    a.set("b", true);
    expect(a.get("b")).toBe(true);
    a.set("b", false);
    expect(a.get("b")).toBe(false);
  });
  it("falls back to memory when there is no storage at all", () => {
    const a = createAckStore(null);
    a.set("b", true);
    expect(a.get("b")).toBe(true);
    // Not remembered by another store: it was never persisted.
    expect(createAckStore(null).get("b")).toBe(false);
  });
  it("lets this page's choice win over a stored value when a write fails", () => {
    const stored = new Map([["em.untestedAck.b", "1"]]);
    const failing: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
      getItem: (k) => stored.get(k) ?? null,
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    const a = createAckStore(failing);
    expect(a.get("b")).toBe(true);
    a.set("b", false);
    expect(a.get("b")).toBe(false);
  });
});

describe("ack store across tabs", () => {
  it("reads storage on every check, so a tick cleared elsewhere is honoured", () => {
    const m = new Map<string, string>();
    const st = {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
    };
    const a = createAckStore(st);
    a.set("b", true);
    expect(a.get("b")).toBe(true);
    m.clear();
    expect(a.get("b")).toBe(false);
  });
});
