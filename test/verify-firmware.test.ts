import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runFetch } from "../scripts/fetch-firmware.mjs";
import { resolveKeys } from "../scripts/lib/keys.mjs";
import { dirSource, PLACEHOLDER_PUBKEY } from "../scripts/lib/release.mjs";
import { verifyFirmware } from "../scripts/verify-firmware.mjs";
import { makeFixture, newKey, OTA_KEY } from "./helpers";

const repoRoot = path.resolve(import.meta.dirname, "..");
const key = newKey();
const keys = { pubkeysHex: [key.hex], otaKeyHex: OTA_KEY };

/** A repo root with a verified mirror in public/firmware, as `npm run fetch` leaves it. */
async function mirrored() {
  const f = await makeFixture(key, {});
  await runFetch({
    root: f.root,
    keys,
    makeSource: (t) => dirSource(f.dir, t),
    log: () => undefined,
  });
  return { root: f.root, dir: path.join(f.root, "public/firmware", f.tag), tag: f.tag };
}
const verify = (root: string, k = keys) => verifyFirmware({ root, keys: k, log: () => undefined });

describe("verify-firmware", () => {
  it("accepts a freshly fetched mirror", async () => {
    const m = await mirrored();
    expect(await verify(m.root)).toEqual([m.tag]);
  });

  it("accepts no firmware at all (empty catalog)", async () => {
    const f = await makeFixture(key, {});
    await mkdir(path.join(f.root, "src/generated"), { recursive: true });
    await writeFile(
      path.join(f.root, "src/generated/releases.ts"),
      "export const RELEASE_TAGS: readonly string[] = [];\nexport const TOOLS_TAG: string | null = null;\n",
    );
    expect(await verify(f.root)).toEqual([]);
  });

  it("rejects a tampered firmware file (same size)", async () => {
    const m = await mirrored();
    writeFileSync(path.join(m.dir, "xiao_esp32s3_companion-merged.bin"), "ESP merged image");
    await expect(verify(m.root)).rejects.toThrow(/sha256 mismatch/);
  });

  it("rejects a grown file and a tampered tools file", async () => {
    const m = await mirrored();
    appendFileSync(path.join(m.dir, "tools/xiao_nrf52840_maint-ota.zip"), "x");
    await expect(verify(m.root)).rejects.toThrow(/size/);
  });

  it("rejects an unlisted file, an unlisted tools file and a symlink", async () => {
    const a = await mirrored();
    writeFileSync(path.join(a.dir, "extra.js"), "alert(1)");
    await expect(verify(a.root)).rejects.toThrow(/extra\.js: not listed/);
    const b = await mirrored();
    writeFileSync(path.join(b.dir, "tools/extra.bin"), "x");
    await expect(verify(b.root)).rejects.toThrow(/tools\/extra\.bin: not listed/);
    const c = await mirrored();
    symlinkSync("/etc/passwd", path.join(c.dir, "link"));
    await expect(verify(c.root)).rejects.toThrow(/not a regular file/);
  });

  it("rejects a missing listed file", async () => {
    const m = await mirrored();
    const { rmSync } = await import("node:fs");
    rmSync(path.join(m.dir, "xiao_esp32s3_companion-merged.bin"));
    await expect(verify(m.root)).rejects.toThrow(/listed but missing/);
  });

  it("rejects a manifest signed by another key, and a tampered manifest", async () => {
    const m = await mirrored();
    await expect(verify(m.root, { ...keys, pubkeysHex: [newKey().hex] })).rejects.toThrow(
      /does not verify/,
    );
    const p = path.join(m.dir, "manifest.json");
    writeFileSync(p, readFileSync(p, "utf8").replace("1.0.0", "1.0.1"));
    await expect(verify(m.root)).rejects.toThrow(/does not verify/);
  });

  it("rejects a directory renamed to another tag (tag binding)", async () => {
    const m = await mirrored();
    const { renameSync } = await import("node:fs");
    renameSync(m.dir, path.join(m.dir, "..", "v9.9.9"));
    await expect(verify(m.root)).rejects.toThrow(/does not match directory/);
  });

  it("rejects an otaKey other than the pinned one", async () => {
    const m = await mirrored();
    await expect(verify(m.root, { ...keys, otaKeyHex: "cd".repeat(32) })).rejects.toThrow(/otaKey/);
  });

  it("rejects firmware when the keys are still the placeholder", async () => {
    const m = await mirrored();
    await expect(
      verify(m.root, { pubkeysHex: [PLACEHOLDER_PUBKEY], otaKeyHex: PLACEHOLDER_PUBKEY }),
    ).rejects.toThrow(/placeholder/);
  });

  it("rejects a stray directory or file that the catalog does not list", async () => {
    const m = await mirrored();
    await mkdir(path.join(m.root, "public/firmware/v0.0.1"));
    await expect(verify(m.root)).rejects.toThrow();
    const n = await mirrored();
    writeFileSync(path.join(n.root, "public/firmware/.gitkeep"), "");
    await expect(verify(n.root)).rejects.toThrow(/not a release directory/);
  });

  it("rejects a catalog that lists a tag with no firmware", async () => {
    const m = await mirrored();
    const p = path.join(m.root, "src/generated/releases.ts");
    writeFileSync(p, readFileSync(p, "utf8").replace('["v1.0.0"]', '["v1.0.0","v2.0.0"]'));
    await expect(verify(m.root)).rejects.toThrow(/v2\.0\.0.*no firmware/);
  });

  it("the CLI takes no override flags", () => {
    const r = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts/verify-firmware.mjs"), "--pubkey-hex", key.hex],
      { encoding: "utf8", cwd: repoRoot },
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/takes no arguments/);
  });
});

describe("key override flags", () => {
  const quiet = { log: () => undefined };
  const flags = { "allow-placeholder": true, "pubkey-hex": key.hex, "ota-key-hex": OTA_KEY };

  it("work locally and log the key used", async () => {
    const lines: string[] = [];
    const k = await resolveKeys(repoRoot, flags, "t", { env: {}, log: (s) => lines.push(s) });
    expect(k.pubkeysHex).toEqual([key.hex]);
    expect(lines.join("\n")).toContain(key.hex);
    expect(lines.join("\n")).toMatch(/OVERRIDE/);
  });

  it.each([{ CI: "true" }, { CI: "1" }, { EMBERMESH_DOCKER_BUILD: "1" }])(
    "are refused with env %j",
    async (env) => {
      await expect(resolveKeys(repoRoot, flags, "t", { env, ...quiet })).rejects.toThrow(
        /refused in CI and Docker/,
      );
      await expect(
        resolveKeys(repoRoot, { "allow-placeholder": true }, "t", { env, ...quiet }),
      ).rejects.toThrow(/refused/);
    },
  );

  it("treat CI=false as not CI, and want both keys together", async () => {
    await expect(
      resolveKeys(repoRoot, { "allow-placeholder": true, "pubkey-hex": key.hex }, "t", {
        env: { CI: "false" },
        ...quiet,
      }),
    ).rejects.toThrow(/together/);
  });
});
