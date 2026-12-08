import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dirSource } from "../scripts/lib/release.mjs";
import { updateEmWeb } from "../scripts/update-em-web.mjs";
import { parseVendorMd, pickEmWeb } from "../scripts/pick-em-web.mjs";
import { makeFixture, newKey, OTA_KEY } from "./helpers";

const key = newKey();
const keys = { pubkeysHex: [key.hex], otaKeyHex: OTA_KEY };

async function pick(tags: { tag: string; emWeb: boolean; signWith?: ReturnType<typeof newKey> }[]) {
  const fixtures = new Map<string, { dir: string }>();
  let root = "";
  for (const t of tags) {
    const f = await makeFixture(key, {
      tag: t.tag,
      withEmWeb: t.emWeb,
      ...(t.signWith !== undefined ? { signWith: t.signWith } : {}),
    });
    fixtures.set(t.tag, f);
    root = f.root;
  }
  return {
    root,
    fixtures,
    run: () =>
      pickEmWeb({
        root,
        candidates: tags.map((t) => t.tag),
        keys,
        makeSource: (tag) => dirSource(fixtures.get(tag)?.dir ?? "", tag),
        log: () => undefined,
      }),
  };
}

describe("pick-em-web", () => {
  it("takes the newest release that has em-web and skips newer ones without", async () => {
    const p = await pick([
      { tag: "v2.0.0", emWeb: false },
      { tag: "v1.0.0", emWeb: true },
    ]);
    expect(await p.run()).toEqual({ tag: "v1.0.0", changed: true });
  });

  it("returns null when no release ships em-web", async () => {
    const p = await pick([{ tag: "v1.0.0", emWeb: false }]);
    expect(await p.run()).toBeNull();
  });

  it("reports no change once update-em-web has vendored that release", async () => {
    const p = await pick([{ tag: "v1.0.0", emWeb: true }]);
    await mkdir(path.join(p.root, "vendor"), { recursive: true });
    await updateEmWeb({
      root: p.root,
      tag: "v1.0.0",
      keys,
      source: dirSource(p.fixtures.get("v1.0.0")?.dir ?? "", "v1.0.0"),
    });
    expect(await p.run()).toEqual({ tag: "v1.0.0", changed: false });
  });

  it("reports a change when the vendored copy is from another tag or hand-copied", async () => {
    const p = await pick([{ tag: "v1.0.0", emWeb: true }]);
    await mkdir(path.join(p.root, "vendor/em-web"), { recursive: true });
    await writeFile(path.join(p.root, "vendor/em-web/VENDOR.md"), "Copied by hand\n");
    expect((await p.run())?.changed).toBe(true);
  });

  it("fails on a bad signature, even for a newer release without em-web", async () => {
    const p = await pick([
      { tag: "v2.0.0", emWeb: false, signWith: newKey() },
      { tag: "v1.0.0", emWeb: true },
    ]);
    await expect(p.run()).rejects.toThrow(/does not verify/);
  });
});

describe("parseVendorMd", () => {
  it("reads the tag and archive hash that update-em-web writes", () => {
    const sha = "a".repeat(64);
    expect(
      parseVendorMd(
        `# em-web (vendored)\n\nRelease tag: v1.2.3\nArchive tools/em-web.tar.gz sha256: ${sha}\n`,
      ),
    ).toEqual({ tag: "v1.2.3", archiveSha256: sha });
    expect(parseVendorMd("- Commit: abc\n")).toEqual({ tag: null, archiveSha256: null });
  });
});
