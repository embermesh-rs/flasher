import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canHideCandidates,
  defaultTag,
  listedTags,
  loadReleaseTags,
  ReleaseListError,
  tagLabels,
} from "./releases";

const rel = (tag: string, day: number, o: { draft?: boolean; sig?: boolean } = {}) => ({
  tag_name: tag,
  draft: o.draft ?? false,
  prerelease: true,
  published_at: new Date(Date.UTC(2026, 0, day)).toISOString(),
  assets: [
    { name: "manifest.json", size: 1 },
    ...(o.sig === false ? [] : [{ name: "manifest.json.sig", size: 1 }]),
  ],
});

function serve(body: BodyInit | null, init: ResponseInit = {}): { urls: string[] } {
  const urls: string[] = [];
  vi.stubGlobal("fetch", (url: string) => {
    urls.push(url);
    return Promise.resolve(new Response(body, init));
  });
  return { urls };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ReleaseListError) return e.code;
    throw e;
  }
  return "none";
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("loadReleaseTags", () => {
  it("reads /firmware/releases.json and returns eligible tags, newest first", async () => {
    const { urls } = serve(
      JSON.stringify([
        rel("v1.19.0.1-rc.4", 4),
        rel("v1.19.0.1-rc.6", 6, { draft: true }),
        rel("v1.19.0.1-rc.5", 5),
        rel("v1.19.0.1-rc.3", 3, { sig: false }),
        rel("nightly", 7),
      ]),
    );
    expect(await loadReleaseTags(undefined, { exclude: [] })).toEqual([
      "v1.19.0.1-rc.5",
      "v1.19.0.1-rc.4",
    ]);
    expect(urls).toEqual(["/firmware/releases.json", "/firmware/latest.json"]);
  });

  it("drops excluded tags and those below the minimum", async () => {
    serve(JSON.stringify([rel("v1.0.0.2", 2), rel("v1.0.0.1", 1)]));
    expect(await loadReleaseTags(undefined, { exclude: [] })).toEqual(["v1.0.0.2", "v1.0.0.1"]);
    expect(await loadReleaseTags(undefined, { exclude: ["v1.0.0.2"] })).toEqual(["v1.0.0.1"]);
    expect(await loadReleaseTags(undefined, { exclude: [], minimum: "v1.0.0.2" })).toEqual([
      "v1.0.0.2",
    ]);
  });

  it("orders by version, not by publication date, and by default applies firmware.json", async () => {
    serve(
      JSON.stringify([
        rel("v1.19.0.1-rc.5", 9),
        rel("v1.19.0.1", 1),
        rel("v1.19.0.1-rc.6", 5),
        rel("v1.19.0.1-rc.4", 10),
      ]),
    );
    // rc.4 is below the shipped minimum (rc.5); the final release outranks its candidates.
    expect(await loadReleaseTags()).toEqual(["v1.19.0.1", "v1.19.0.1-rc.6", "v1.19.0.1-rc.5"]);
  });

  it("offers at most ten", async () => {
    serve(JSON.stringify(Array.from({ length: 12 }, (_, i) => rel(`v1.0.0.${String(i)}`, i + 1))));
    const tags = await loadReleaseTags(undefined, { exclude: [] });
    expect(tags).toHaveLength(10);
    expect(tags[0]).toBe("v1.0.0.11");
  });

  it("returns an empty list for an empty release list", async () => {
    serve("[]");
    expect(await loadReleaseTags()).toEqual([]);
  });

  it("passes the abort signal to fetch", async () => {
    const seen: (AbortSignal | undefined)[] = [];
    vi.stubGlobal("fetch", (_u: string, init?: RequestInit) => {
      seen.push(init?.signal ?? undefined);
      return Promise.resolve(new Response("[]"));
    });
    const c = new AbortController();
    await loadReleaseTags(c.signal);
    expect(seen[0]).toBe(c.signal);
  });

  it("reports a failed request, an HTTP error and an aborted one as E_RELEASES_FETCH", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("network down")));
    expect(await codeOf(loadReleaseTags())).toBe("E_RELEASES_FETCH");
    serve("busy", { status: 503 });
    expect(await codeOf(loadReleaseTags())).toBe("E_RELEASES_FETCH");
    vi.stubGlobal("fetch", () => Promise.reject(new DOMException("aborted", "AbortError")));
    expect(await codeOf(loadReleaseTags())).toBe("E_RELEASES_FETCH");
  });

  it("reads a list as large as ten releases with every board and role in them", async () => {
    // GitHub describes a file in about 1.7 kB, and a release has some 250 of them.
    const files = Array.from({ length: 280 }, (_, i) => ({
      name: `f${String(i)}`,
      x: "x".repeat(1700),
    }));
    const list = Array.from({ length: 10 }, (_, i) => {
      const r = rel(`v1.19.0.${String(i + 1)}`, i + 1);
      return { ...r, assets: [...r.assets, ...files] };
    });
    const body = JSON.stringify(list);
    expect(body.length).toBeGreaterThan(4 * 1024 * 1024);
    serve(body);
    expect(await loadReleaseTags()).toHaveLength(10);
  });

  it("refuses more than 16 MiB, by header and by bytes read", async () => {
    const big = 16 * 1024 * 1024 + 1;
    serve("[]", { headers: { "content-length": String(big) } });
    expect(await codeOf(loadReleaseTags())).toBe("E_RELEASES_FETCH");
    serve(new Uint8Array(big));
    expect(await codeOf(loadReleaseTags())).toBe("E_RELEASES_FETCH");
  });

  it.each([
    ["not JSON", "<html>"],
    ["not UTF-8", new Uint8Array([0x5b, 0xff, 0x5d])],
    ["an object", "{}"],
    ["a string", '"x"'],
    ["null", "null"],
  ])("reports %s as E_RELEASES_FORMAT", async (_n, body) => {
    serve(body);
    expect(await codeOf(loadReleaseTags())).toBe("E_RELEASES_FORMAT");
  });
});

describe("the latest final release", () => {
  const FINAL = rel("v1.19.0.1", 1);
  const candidates = (n: number) =>
    Array.from({ length: n }, (_, i) => rel(`v1.19.0.2-rc.${String(i + 1)}`, i + 2));
  /** The two documents of the proxy; a missing `latest` is a 404, as from an older proxy. */
  function serveBoth(list: unknown, latest?: Response | Error): void {
    vi.stubGlobal("fetch", (url: string) => {
      if (url === "/firmware/releases.json") return Promise.resolve(Response.json(list));
      if (latest instanceof Error) return Promise.reject(latest);
      return Promise.resolve(latest ?? new Response("", { status: 404 }));
    });
  }

  it("stays on the list after ten newer pre-releases, and is the default", async () => {
    serveBoth(candidates(10), Response.json(FINAL));
    const tags = await loadReleaseTags();
    expect(tags).toHaveLength(10);
    expect(tags[0]).toBe("v1.19.0.2-rc.10");
    expect(tags.at(-1)).toBe("v1.19.0.1");
    expect(defaultTag(tags)).toBe("v1.19.0.1");
  });

  it("is listed once when the list has it too", async () => {
    serveBoth([...candidates(1), FINAL], Response.json(FINAL));
    expect(await loadReleaseTags()).toEqual(["v1.19.0.2-rc.1", "v1.19.0.1"]);
  });

  it.each([
    ["there is none, or the proxy does not know the path", undefined],
    ["GitHub refuses", new Response("", { status: 502 })],
    ["the request fails", new TypeError("network down")],
    ["the answer is a page", new Response("<!doctype html>")],
    ["the answer is another thing", Response.json([5])],
    ["it is not signed", Response.json({ ...FINAL, assets: [] })],
  ])("changes nothing when %s", async (_, latest) => {
    serveBoth(candidates(2), latest);
    expect(await loadReleaseTags()).toEqual(["v1.19.0.2-rc.2", "v1.19.0.2-rc.1"]);
  });

  it("does not hold up the list when its answer is slow", async () => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const c = new AbortController();
      setTimeout(() => {
        c.abort(new DOMException("too slow", "TimeoutError"));
      }, ms);
      return c.signal;
    });
    try {
      vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
        url === "/firmware/releases.json"
          ? Promise.resolve(Response.json(candidates(2)))
          : new Promise((_, reject) => {
              const signal = init?.signal;
              signal?.addEventListener("abort", () => {
                reject(signal.reason as Error);
              });
            }),
      );
      for (const signal of [undefined, new AbortController().signal]) {
        const done = vi.fn();
        const tags = loadReleaseTags(signal).finally(done);
        await vi.advanceTimersByTimeAsync(2900);
        expect(done).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(200);
        expect(done).toHaveBeenCalled();
        expect(await tags).toEqual(["v1.19.0.2-rc.2", "v1.19.0.2-rc.1"]);
      }
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("obeys firmware.json like the rest", async () => {
    serveBoth(candidates(1), Response.json(FINAL));
    expect(await loadReleaseTags(undefined, { exclude: ["v1.19.0.1"] })).toEqual([
      "v1.19.0.2-rc.1",
    ]);
  });
});

describe("the picker's default and labels", () => {
  const tags = ["v1.19.0.2-rc.2", "v1.19.0.2-rc.1", "v1.19.0.1", "v1.19.0.1-rc.7"];

  it("selects the newest final and marks every release candidate, also an older one", () => {
    expect(defaultTag(tags)).toBe("v1.19.0.1");
    expect(tagLabels(tags).map((t) => t.label)).toEqual([
      "v1.19.0.2-rc.2 (release candidate)",
      "v1.19.0.2-rc.1 (release candidate)",
      "v1.19.0.1 (latest)",
      "v1.19.0.1-rc.7 (release candidate)",
    ]);
    expect(tagLabels(tags).map((t) => t.candidate)).toEqual([true, true, false, true]);
  });

  it("leaves an older final unmarked", () => {
    expect(tagLabels(["v1.19.0.2", "v1.19.0.1"]).map((t) => t.label)).toEqual([
      "v1.19.0.2 (latest)",
      "v1.19.0.1",
    ]);
  });

  it("lists only the finals until the candidates are asked for", () => {
    expect(canHideCandidates(tags)).toBe(true);
    expect(listedTags(tags, false)).toEqual(["v1.19.0.1"]);
    expect(listedTags(tags, true)).toEqual(tags);
  });

  it("has nothing to hide without candidates", () => {
    const finals = ["v1.19.0.2", "v1.19.0.1"];
    expect(canHideCandidates(finals)).toBe(false);
    expect(listedTags(finals, false)).toEqual(finals);
  });

  it("lists the candidates and takes the newest while there is no final", () => {
    const only = ["v1.19.0.1-rc.7", "v1.19.0.1-rc.6"];
    expect(canHideCandidates(only)).toBe(false);
    expect(listedTags(only, false)).toEqual(only);
    expect(defaultTag(only)).toBe("v1.19.0.1-rc.7");
    expect(tagLabels(only).map((t) => t.label)).toEqual([
      "v1.19.0.1-rc.7 (latest, release candidate)",
      "v1.19.0.1-rc.6 (release candidate)",
    ]);
  });

  it("copes with an empty list", () => {
    expect(canHideCandidates([])).toBe(false);
    expect(listedTags([], false)).toEqual([]);
    expect(defaultTag([])).toBeUndefined();
    expect(tagLabels([])).toEqual([]);
  });
});
