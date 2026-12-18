// The local-dev flow end to end: fetch-firmware mirrors a (fixture) release into public/firmware in
// GitHub's layout, and the site's own loaders read it back through a fake same-origin fetch:
// the tag list from releases.json, the manifest signature, a loose file, and a tools/ file taken
// out of the tools bundle.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runFetch } from "../scripts/fetch-firmware.mjs";
import { dirSource } from "../scripts/lib/release.mjs";
import { loadRelease } from "../src/catalog/manifest";
import { loadReleaseTags } from "../src/catalog/releases";
import { loadEm } from "./load-em";
import { makeFixture, newKey, OTA_KEY, TOOL } from "./helpers";

const key = newKey();
const cfg = vi.hoisted(() => ({ keys: [] as string[], ota: "" }));
vi.mock("../src/config/keys", () => ({
  get MANIFEST_PUBKEYS_HEX() {
    return cfg.keys;
  },
  get OTA_PUBKEY_HEX() {
    return cfg.ota;
  },
  KEY_PLACEHOLDER: "0".repeat(64),
}));

beforeAll(loadEm);
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("mirror -> site loaders", () => {
  it("loads tags from releases.json and verifies a tools/ entry from the tar.gz bundle", async () => {
    cfg.keys = [key.hex];
    cfg.ota = OTA_KEY;
    const f = await makeFixture(key, { tag: "v1.19.0.2" });
    await runFetch({
      root: f.root,
      list: [{ tag: f.tag, publishedAt: "2026-01-02T00:00:00.000Z" }],
      keys: { pubkeysHex: [key.hex], otaKeyHex: OTA_KEY },
      makeSource: (tag) => dirSource(f.dir, tag),
      log: () => undefined,
    });
    const served: string[] = [];
    vi.stubGlobal("fetch", async (url: string): Promise<Response> => {
      served.push(url);
      if (!url.startsWith("/firmware/") || url.includes(".."))
        return new Response("", { status: 404 });
      try {
        const bytes = await readFile(path.join(f.root, "public", url));
        return new Response(bytes);
      } catch {
        return new Response("not found", { status: 404 });
      }
    });

    const tags = await loadReleaseTags(undefined, { exclude: [] });
    expect(tags).toEqual(["v1.19.0.2"]);

    const release = await loadRelease("v1.19.0.2");
    const tool = release.manifest.files.find((e) => e.path.startsWith("tools/"));
    if (tool === undefined) throw new Error("no tools entry");
    const img = await release.fetchVerified(tool);
    expect(Buffer.from(img.bytes).toString()).toBe(TOOL.toString());
    expect(served).toContain("/firmware/v1.19.0.2/embermesh-tools-v1.19.0.2.tar.gz");
    expect(served.some((u) => u.includes("/tools/"))).toBe(false);

    const esp = release.manifest.files.find((e) => e.kind === "esp-merged");
    if (esp === undefined) throw new Error("no esp entry");
    expect((await release.fetchVerified(esp)).bytes.length).toBe(esp.size);
  });
});
