import { afterEach, describe, expect, it, vi } from "vitest";
import { loadReleaseTags, ReleaseListError } from "./releases";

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
    expect(urls).toEqual(["/firmware/releases.json"]);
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

  it("refuses more than 4 MiB, by header and by bytes read", async () => {
    const big = 4 * 1024 * 1024 + 1;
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
