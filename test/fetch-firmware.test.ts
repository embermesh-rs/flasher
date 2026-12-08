import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runFetch } from "../scripts/fetch-firmware.mjs";
import { dirSource } from "../scripts/lib/release.mjs";
import { updateEmWeb } from "../scripts/update-em-web.mjs";
import { makeFixture, newKey, OTA_KEY, type FixtureOpts, type TestKey } from "./helpers";

const repoRoot = path.resolve(import.meta.dirname, "..");
const key = newKey();

async function fetchWith(o: FixtureOpts, keys = [key.hex], dryRun = false, k: TestKey = key) {
  const f = await makeFixture(k, o);
  await runFetch({
    root: f.root,
    keys: { pubkeysHex: keys, otaKeyHex: OTA_KEY },
    makeSource: (tag) => dirSource(f.dir, tag),
    dryRun,
    log: () => undefined,
  });
  return f;
}

describe("fetch-firmware", () => {
  it("mirrors a good release and writes releases.ts", async () => {
    const f = await fetchWith({});
    const out = path.join(f.root, "public/firmware", f.tag);
    expect(readFileSync(path.join(out, "xiao_esp32s3_companion-merged.bin"), "utf8")).toBe(
      "esp merged image",
    );
    expect(readFileSync(path.join(out, "tools/xiao_nrf52840_maint-ota.zip"), "utf8")).toBe(
      "maint zip bytes",
    );
    expect(existsSync(path.join(out, "tools/unlisted.bin"))).toBe(false);
    expect(existsSync(path.join(out, "mystery.bin"))).toBe(false);
    expect(readFileSync(path.join(f.root, "src/generated/releases.ts"), "utf8")).toContain(
      '["v1.0.0"]',
    );
  });

  it("dry run writes nothing", async () => {
    const f = await fetchWith({}, [key.hex], true);
    expect(existsSync(path.join(f.root, "public"))).toBe(false);
  });

  it("accepts any key in the pinned set and a .sig without newline", async () => {
    await fetchWith({ badSig: (s) => s }, [newKey().hex, key.hex]);
  });

  it("rejects a signature from an unpinned key", async () => {
    await expect(fetchWith({ signWith: newKey() })).rejects.toThrow(/does not verify/);
  });

  it("rejects a tampered manifest", async () => {
    const f = await makeFixture(key, {});
    const p = path.join(f.dir, f.tag, "manifest.json");
    await writeFile(p, readFileSync(p, "utf8").replace("1.0.0", "1.0.1"));
    await expect(
      runFetch({
        root: f.root,
        keys: { pubkeysHex: [key.hex], otaKeyHex: OTA_KEY },
        makeSource: (t) => dirSource(f.dir, t),
        log: () => undefined,
      }),
    ).rejects.toThrow(/does not verify/);
  });

  it("rejects a wrong sha256 on a release asset", async () => {
    await expect(fetchWith({ corruptAsset: true })).rejects.toThrow(/sha256 mismatch|size/);
  });

  it("rejects a wrong hash on an extracted tools file", async () => {
    await expect(fetchWith({ corruptTool: true })).rejects.toThrow(
      /tools\/.*(sha256 mismatch|size)/,
    );
  });

  it.each(["../evil.bin", "sub/dir.bin", "tools/a/b.bin", "tools/..", "..", "a b.bin", "/abs.bin"])(
    "rejects manifest path %s",
    async (p) => {
      await expect(fetchWith({ extraPath: p })).rejects.toThrow(/path not allowed/);
    },
  );

  it("rejects a duplicate path", async () => {
    await expect(fetchWith({ extraPath: "mystery.bin" })).rejects.toThrow(
      /duplicate manifest path/,
    );
  });

  it("rejects a tag mismatch", async () => {
    await expect(fetchWith({ manifestTag: "v9.9.9" })).rejects.toThrow(/does not match directory/);
  });

  it("rejects a prerelease mismatch", async () => {
    await expect(fetchWith({ prerelease: true, githubPrerelease: false })).rejects.toThrow(
      /prerelease/,
    );
    await expect(fetchWith({ prerelease: false, githubPrerelease: true })).rejects.toThrow(
      /prerelease/,
    );
    await fetchWith({ prerelease: true, githubPrerelease: true });
  });

  it("rejects an otaKey that is not the pinned key", async () => {
    await expect(fetchWith({ otaKey: "cd".repeat(32) })).rejects.toThrow(/otaKey/);
  });

  it("rejects duplicate JSON keys", async () => {
    await expect(
      fetchWith({ rawManifest: (m) => m.replace('"format":1,', '"format":1,"format":1,') }),
    ).rejects.toThrow(/duplicate key/);
    await expect(
      fetchWith({ rawManifest: (m) => m.replace('"role":null', '"role":null,"role":"x"') }),
    ).rejects.toThrow(/duplicate key/);
  });

  it.each([
    ["uppercase", (s: string) => s.toUpperCase() + "\n"],
    ["short", (s: string) => s.slice(2) + "\n"],
    ["long", (s: string) => s + "00\n"],
    ["trailing space", (s: string) => s + " \n"],
    ["two newlines", (s: string) => s + "\n\n"],
    ["CRLF", (s: string) => s + "\r\n"],
    ["empty", () => ""],
  ])("rejects a malformed .sig (%s)", async (_n, badSig) => {
    await expect(fetchWith({ badSig })).rejects.toThrow(/exactly 128 lowercase hex/);
  });

  it("rejects format != 1", async () => {
    await expect(
      fetchWith({ rawManifest: (m) => m.replace('"format":1', '"format":2') }),
    ).rejects.toThrow(/format/);
  });
});

describe("fetch-firmware CLI", () => {
  function runIn(
    root: string,
    cfg: string,
    args: string[] = [],
    env: NodeJS.ProcessEnv = { CI: "" },
  ) {
    return mkdir(path.join(root, "src/config"), { recursive: true }).then(async () => {
      await writeFile(path.join(root, "firmware.json"), cfg);
      // These tests are about the placeholder keys, so pin them whatever the repo holds.
      const keys = await readFile(path.join(repoRoot, "src/config/keys.ts"), "utf8");
      await writeFile(
        path.join(root, "src/config/keys.ts"),
        keys.replace(/"[0-9a-f]{64}"/g, `"${"0".repeat(64)}"`),
      );
      await cp(path.join(repoRoot, "scripts"), path.join(root, "scripts"), { recursive: true });
      return spawnSync(process.execPath, [path.join(root, "scripts/fetch-firmware.mjs"), ...args], {
        encoding: "utf8",
        env: { ...process.env, EMBERMESH_DOCKER_BUILD: "", ...env },
      });
    });
  }

  const listed = '{ "tags": ["v1.19.0.2"], "tools": "v1.19.0.2" }';
  it("refuses the placeholder keys without --allow-placeholder", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "em-fetch-"));
    const r = await runIn(root, listed, ["--dry-run"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/placeholder/);
  });
  it("runs a dry run against a fixture with --allow-placeholder", async () => {
    // The temp root's firmware.json lists v1.19.0.2, so build the fixture under that tag.
    const f = await makeFixture(key, { tag: "v1.19.0.2" });
    const root = await mkdtemp(path.join(tmpdir(), "em-fetch-"));
    const r = await runIn(
      root,
      listed,
      [
        "--dry-run",
        "--allow-placeholder",
        "--fixture-dir",
        f.dir,
        "--pubkey-hex",
        key.hex,
        "--ota-key-hex",
        OTA_KEY,
      ],
      { CI: "" },
    );
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/manifest verified/);
    expect(r.stdout).toContain(key.hex); // the key used is printed
  });
  it("refuses the override flags when CI is set", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "em-fetch-"));
    const r = await runIn(root, listed, ["--dry-run", "--allow-placeholder"], { CI: "true" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/refused in CI/);
  });

  it("writes an empty releases.ts and exits 0 even with placeholder keys", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "em-fetch-"));
    const r = await runIn(root, '{ "tags": [], "tools": null }');
    expect(r.status, r.stderr).toBe(0);
    const out = readFileSync(path.join(root, "src/generated/releases.ts"), "utf8");
    expect(out).toContain("RELEASE_TAGS: readonly string[] = []");
    expect(out).toContain("TOOLS_TAG: string | null = null");
    expect(existsSync(path.join(root, "public/firmware"))).toBe(false);
  });

  it("still refuses placeholder keys once a tag is listed", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "em-fetch-"));
    const r = await runIn(root, '{ "tags": ["v1.0.0"], "tools": null }');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/placeholder/);
    expect(existsSync(path.join(root, "src/generated/releases.ts"))).toBe(false);
  });

  it("refuses placeholder keys when only tools is listed", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "em-fetch-"));
    const r = await runIn(root, '{ "tags": [], "tools": "v1.0.0" }');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/placeholder/);
  });
});

describe("update-em-web", () => {
  it("vendors the em-web entry after verification", async () => {
    const f = await makeFixture(key, { withEmWeb: true });
    await updateEmWeb({
      root: f.root,
      tag: f.tag,
      keys: { pubkeysHex: [key.hex], otaKeyHex: OTA_KEY },
      source: dirSource(f.dir, f.tag),
    });
    expect(readFileSync(path.join(f.root, "vendor/em-web/em_web.wasm"), "utf8")).toBe("wasm");
    expect(readFileSync(path.join(f.root, "vendor/em-web/VENDOR.md"), "utf8")).toContain(f.tag);
    expect(readFileSync(path.join(f.root, "vendor/em-web/VENDOR.md"), "utf8")).toContain(
      `Source commit: ${"a".repeat(40)}`,
    );
  });
  it("aborts on a bad signature", async () => {
    const f = await makeFixture(key, { withEmWeb: true, signWith: newKey() });
    await mkdir(path.join(f.root, "vendor"), { recursive: true });
    await expect(
      updateEmWeb({
        root: f.root,
        tag: f.tag,
        keys: { pubkeysHex: [key.hex], otaKeyHex: OTA_KEY },
        source: dirSource(f.dir, f.tag),
      }),
    ).rejects.toThrow(/does not verify/);
    expect(existsSync(path.join(f.root, "vendor/em-web"))).toBe(false);
  });
});
