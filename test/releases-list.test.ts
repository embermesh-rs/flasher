import { describe, expect, it } from "vitest";
import {
  compareTags,
  eligibleReleases,
  listGithubReleases,
  MAX_TAGS,
  offeredTags,
  parseFirmwareConfig,
  RELEASE_TAG_RE,
  releaseRefusal,
} from "../scripts/lib/releases-list.mjs";

function rel(
  tag: string,
  day: number,
  o: { tools?: boolean; draft?: boolean; sig?: boolean; manifest?: boolean } = {},
) {
  const names = [];
  if (o.manifest !== false) names.push("manifest.json");
  if (o.sig !== false) names.push("manifest.json.sig");
  if (o.tools !== false) names.push(`embermesh-tools-${tag}.tar.gz`);
  return {
    tag_name: tag,
    draft: o.draft ?? false,
    prerelease: true,
    published_at: new Date(Date.UTC(2026, 0, day)).toISOString(),
    assets: names.map((name) => ({ name, size: 1 })),
  };
}
const t = (n: number, rc?: number): string =>
  `v1.19.0.${String(n)}${rc === undefined ? "" : `-rc.${String(rc)}`}`;
const tags = (rels: unknown): string[] => eligibleReleases(rels).map((c) => c.tag);

describe("RELEASE_TAG_RE", () => {
  it.each(["v1.19.0.1", "v1.19.0.1-rc.5", "v0.0.0.0", "v9999.9999.9999.9999-rc.9999"])(
    "accepts %s",
    (tag) => {
      expect(RELEASE_TAG_RE.test(tag)).toBe(true);
    },
  );
  it.each([
    "1.19.0.1",
    "v1.19.0",
    "v1.19.0.1-rc",
    "v1.19.0.1-rc.12345",
    "v1.19.0.1-beta.1",
    "v1.19.0.1\n",
    "v1.19.0.1/../x",
    "v12345.0.0.0",
    "",
  ])("rejects %j", (tag) => {
    expect(RELEASE_TAG_RE.test(tag)).toBe(false);
  });
});

describe("eligibleReleases", () => {
  it("orders by publication time, not by API order", () => {
    expect(tags([rel(t(1), 1), rel(t(3), 3), rel(t(2), 2)])).toEqual([t(3), t(2), t(1)]);
  });

  it("keeps pre-releases and records whether the tools bundle exists", () => {
    const out = eligibleReleases([rel(t(2, 1), 2, { tools: false }), rel(t(1, 1), 1)]);
    expect(out.map((c) => [c.tag, c.hasTools])).toEqual([
      [t(2, 1), false],
      [t(1, 1), true],
    ]);
    expect(out[0]?.at).toBe(Date.UTC(2026, 0, 2));
  });

  it("ignores drafts and releases without manifest or signature", () => {
    expect(
      tags([
        rel(t(9), 9, { draft: true }),
        rel(t(8), 8, { sig: false }),
        rel(t(7), 7, { manifest: false }),
        rel(t(1), 1),
      ]),
    ).toEqual([t(1)]);
  });

  it("ignores malformed entries, unsafe tags and repeated tags", () => {
    expect(
      tags([
        null,
        "x",
        { tag_name: 5 },
        { tag_name: t(4), draft: false },
        { tag_name: t(3), draft: false, assets: "no" },
        { tag_name: t(3), draft: "false", assets: [] },
        rel("../evil", 5),
        rel("v1", 5),
        rel(t(2), 2),
        rel(t(2), 3),
      ]),
    ).toEqual([t(2)]);
  });

  it("gives an unparsable publication time the oldest place", () => {
    const odd = { ...rel(t(5), 5), published_at: "soon" };
    const out = eligibleReleases([odd, rel(t(1), 1)]);
    expect(out.map((c) => c.tag)).toEqual([t(1), t(5)]);
  });

  it.each([null, undefined, {}, "x", 3])("returns nothing for %j", (v) => {
    expect(eligibleReleases(v)).toEqual([]);
  });
});

describe("offeredTags", () => {
  const cands = (n: number) =>
    eligibleReleases(Array.from({ length: n }, (_, i) => rel(t(i + 1), i + 1)));

  it("caps the list at the newest MAX_TAGS", () => {
    const out = offeredTags(cands(14), []);
    expect(out).toHaveLength(MAX_TAGS);
    expect(out[0]).toBe(t(14));
    expect(out[9]).toBe(t(5));
  });

  it("drops excluded tags before the cap, so older ones move up", () => {
    const out = offeredTags(cands(11), [t(11)]);
    expect(out).toHaveLength(MAX_TAGS);
    expect(out[0]).toBe(t(10));
    expect(out[9]).toBe(t(1));
  });

  it("keeps the newest final when the cap would drop it", () => {
    const rcs = Array.from({ length: 12 }, (_, i) => rel(t(3, i + 1), i + 3));
    const out = offeredTags(eligibleReleases([rel(t(1), 1), rel(t(2), 2), ...rcs]), []);
    expect(out).toHaveLength(MAX_TAGS);
    expect(out[0]).toBe(t(3, 12));
    expect(out[8]).toBe(t(3, 4));
    expect(out[9]).toBe(t(2));
  });

  it("returns an empty list for nothing", () => {
    expect(offeredTags([], [])).toEqual([]);
    expect(offeredTags(cands(1), [t(1)])).toEqual([]);
  });
});

describe("versions", () => {
  it("sorts by version: a final release above its candidates, numbers not text", () => {
    const l = ["v1.19.0.1-rc.9", "v1.19.0.1", "v1.19.0.1-rc.10", "v1.19.0.2-rc.1", "v1.9.0.1"];
    expect([...l].sort(compareTags)).toEqual([
      "v1.9.0.1",
      "v1.19.0.1-rc.9",
      "v1.19.0.1-rc.10",
      "v1.19.0.1",
      "v1.19.0.2-rc.1",
    ]);
  });

  it("offers by version, not by date, and drops tags below the minimum", () => {
    const old = rel("v1.19.0.1-rc.4", 30);
    const out = offeredTags(
      eligibleReleases([rel(t(2), 1), old, rel(t(1, 5), 2)]),
      [],
      "v1.19.0.1-rc.5",
    );
    expect(out).toEqual([t(2), t(1, 5)]);
  });

  it("refuses excluded, too old and malformed tags", () => {
    const cfg = { exclude: ["v1.0.0.5"], minimum: "v1.0.0.3" };
    expect(releaseRefusal("v1.0.0.5", cfg)).toBe("excluded");
    expect(releaseRefusal("v1.0.0.2", cfg)).toBe("too-old");
    expect(releaseRefusal("v1.0.0.3", cfg)).toBeNull();
    expect(releaseRefusal("latest", cfg)).toBe("bad-tag");
  });
});

describe("parseFirmwareConfig minimum", () => {
  it("reads a minimum tag", () => {
    expect(parseFirmwareConfig('{"exclude":[],"minimum":"v1.19.0.1-rc.5"}')).toEqual({
      exclude: [],
      minimum: "v1.19.0.1-rc.5",
    });
  });
  it.each(['"1.0"', '"v1.0.0"', "5", "null"])("rejects minimum %s", (m) => {
    expect(() => parseFirmwareConfig(`{"exclude":[],"minimum":${m}}`)).toThrow(/firmware\.json/);
  });
});

describe("parseFirmwareConfig", () => {
  it("reads the exclude list", () => {
    expect(parseFirmwareConfig('{ "exclude": [] }\n')).toEqual({ exclude: [] });
    expect(parseFirmwareConfig('{"exclude":["v1.0.0.1"]}')).toEqual({ exclude: ["v1.0.0.1"] });
  });

  it.each([
    "",
    "not json",
    "[]",
    "null",
    "{}",
    '{"exclude": "v1"}',
    '{"exclude": [1]}',
    '{"exclude": [], "tags": []}',
    '{"tags": [], "tools": null}',
  ])("throws on %j", (text) => {
    expect(() => parseFirmwareConfig(text)).toThrow(/firmware\.json/);
  });
});

describe("listGithubReleases", () => {
  it("pages until a short page and sends the token only as a header", async () => {
    const urls: string[] = [];
    const fetchFn = ((url: string, init: { headers: Record<string, string> }) => {
      urls.push(url);
      expect(init.headers["Authorization"]).toBe("Bearer t0k");
      const page = urls.length;
      const body = page === 1 ? Array.from({ length: 100 }, () => ({})) : [{}];
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    }) as unknown as typeof fetch;
    const all = await listGithubReleases({ repo: "o/r", token: "t0k", fetchFn });
    expect(all).toHaveLength(101);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain("page=2");
    expect(urls.join()).not.toContain("t0k");
  });

  it("throws on an HTTP error", async () => {
    const fetchFn = (() => Promise.resolve({ ok: false, status: 403 })) as unknown as typeof fetch;
    await expect(listGithubReleases({ repo: "o/r", fetchFn })).rejects.toThrow("HTTP 403");
  });
});
