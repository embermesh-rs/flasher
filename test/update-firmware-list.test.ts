import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  computeList,
  formatList,
  listGithubReleases,
  MAX_TAGS,
  parseList,
  runUpdate,
} from "../scripts/update-firmware-list.mjs";

interface Rel {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  published_at: string;
  assets: { name: string }[];
}

function rel(
  tag: string,
  day: number,
  o: { tools?: boolean; draft?: boolean; sig?: boolean; manifest?: boolean } = {},
): Rel {
  const names = [];
  if (o.manifest !== false) names.push("manifest.json");
  if (o.sig !== false) names.push("manifest.json.sig");
  if (o.tools !== false) names.push(`embermesh-tools-${tag}.tar.gz`);
  return {
    tag_name: tag,
    draft: o.draft ?? false,
    prerelease: true,
    published_at: new Date(Date.UTC(2026, 0, day)).toISOString(),
    assets: names.map((name) => ({ name })),
  };
}

const none = { tags: [], tools: null, exclude: [] };

async function project(json: string) {
  const root = await mkdtemp(path.join(tmpdir(), "upd-"));
  await writeFile(path.join(root, "firmware.json"), json);
  return root;
}

describe("computeList", () => {
  it("lists a new release first, ahead of the current ones", () => {
    const cur = { tags: ["v1.0.0-rc.1"], tools: "v1.0.0-rc.1", exclude: [] };
    const out = computeList(cur, [rel("v1.0.0-rc.1", 1), rel("v1.0.0-rc.2", 2)]);
    expect(out.tags).toEqual(["v1.0.0-rc.2", "v1.0.0-rc.1"]);
    expect(out.tools).toBe("v1.0.0-rc.2");
  });

  it("orders by publication time, not by API order", () => {
    const out = computeList(none, [rel("a", 1), rel("c", 3), rel("b", 2)]);
    expect(out.tags).toEqual(["c", "b", "a"]);
  });

  it("drops a tag whose release was deleted upstream, keeps the rest", () => {
    const cur = { tags: ["v2", "v1"], tools: "v2", exclude: [] };
    const out = computeList(cur, [rel("v1", 1)]);
    expect(out.tags).toEqual(["v1"]);
    expect(out.tools).toBe("v1");
  });

  it("caps the list at the newest 10", () => {
    const rels = Array.from({ length: 14 }, (_, i) => rel(`v${String(i + 1)}`, i + 1));
    const out = computeList(none, rels);
    expect(out.tags).toHaveLength(MAX_TAGS);
    expect(out.tags[0]).toBe("v14");
    expect(out.tags[9]).toBe("v5");
  });

  it("sets tools to the newest listed tag that has the tools tarball", () => {
    const out = computeList(none, [rel("v3", 3, { tools: false }), rel("v2", 2), rel("v1", 1)]);
    expect(out.tags).toEqual(["v3", "v2", "v1"]);
    expect(out.tools).toBe("v2");
  });

  it("sets tools to null when no listed release has the tarball", () => {
    expect(computeList(none, [rel("v1", 1, { tools: false })]).tools).toBeNull();
  });

  it("ignores drafts and releases without manifest or signature", () => {
    const out = computeList(none, [
      rel("draft", 9, { draft: true }),
      rel("nosig", 8, { sig: false }),
      rel("nomanifest", 7, { manifest: false }),
      rel("ok", 1),
    ]);
    expect(out.tags).toEqual(["ok"]);
  });

  it("ignores malformed entries and unsafe tags", () => {
    const out = computeList(none, [null, "x", { tag_name: 5 }, rel("../evil", 5), rel("ok", 1)]);
    expect(out.tags).toEqual(["ok"]);
  });

  it("never lists an excluded tag", () => {
    const cur = { tags: [], tools: null, exclude: ["v2"] };
    expect(computeList(cur, [rel("v2", 2), rel("v1", 1)]).tags).toEqual(["v1"]);
  });
});

describe("formatList", () => {
  it("matches prettier: one line when short, one tag per line when long", () => {
    expect(formatList({ tags: ["a", "b"], tools: "a", exclude: [] })).toBe(
      '{ "tags": ["a", "b"], "tools": "a" }\n',
    );
    const tags = Array.from({ length: 10 }, (_, i) => `v1.19.0.${String(i)}-rc.1`);
    const text = formatList({ tags, tools: tags[0] ?? null, exclude: [] });
    expect(text).toContain('  "tags": [\n    "v1.19.0.0-rc.1",\n');
    expect(JSON.parse(text)).toEqual({ tags, tools: tags[0] });
  });
});

describe("runUpdate", () => {
  it("rewrites firmware.json when a release is new", async () => {
    const root = await project('{ "tags": ["v1"], "tools": "v1" }\n');
    const r = await runUpdate({
      root,
      listReleases: () => Promise.resolve([rel("v2", 2), rel("v1", 1)]),
      log: () => undefined,
    });
    expect(r).toEqual({ changed: true, message: "chore(firmware): mirror v2" });
    expect(parseList(await readFile(path.join(root, "firmware.json"), "utf8"))).toEqual({
      tags: ["v2", "v1"],
      tools: "v2",
      exclude: [],
    });
  });

  it("leaves an unchanged file byte for byte alone", async () => {
    const odd = '{"tags":["v1"],   "tools":"v1"}';
    const root = await project(odd);
    const r = await runUpdate({
      root,
      listReleases: () => Promise.resolve([rel("v1", 1)]),
      log: () => undefined,
    });
    expect(r.changed).toBe(false);
    expect(await readFile(path.join(root, "firmware.json"), "utf8")).toBe(odd);
  });

  it("writes nothing on --dry-run and keeps the file when the API fails", async () => {
    const root = await project('{ "tags": [], "tools": null }\n');
    const before = await readFile(path.join(root, "firmware.json"), "utf8");
    await runUpdate({
      root,
      dryRun: true,
      listReleases: () => Promise.resolve([rel("v1", 1)]),
      log: () => undefined,
    });
    expect(await readFile(path.join(root, "firmware.json"), "utf8")).toBe(before);
    await expect(
      runUpdate({
        root,
        listReleases: () => Promise.reject(new Error("HTTP 403")),
        log: () => undefined,
      }),
    ).rejects.toThrow("HTTP 403");
    expect(await readFile(path.join(root, "firmware.json"), "utf8")).toBe(before);
  });

  it("reports a drop-only change", async () => {
    const root = await project('{ "tags": ["v2", "v1"], "tools": "v1" }\n');
    const r = await runUpdate({
      root,
      listReleases: () => Promise.resolve([rel("v1", 1)]),
      log: () => undefined,
    });
    expect(r.message).toBe("chore(firmware): drop v2");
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
  });

  it("throws on an HTTP error", async () => {
    const fetchFn = (() => Promise.resolve({ ok: false, status: 403 })) as unknown as typeof fetch;
    await expect(listGithubReleases({ repo: "o/r", fetchFn })).rejects.toThrow("HTTP 403");
  });
});
