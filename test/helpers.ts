import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";

export const DOMAIN = Buffer.from("EMBERMESH-MANIFEST-1\0", "latin1");

export function sha256(b: Uint8Array): string {
  return createHash("sha256").update(b).digest("hex");
}

export interface TestKey {
  priv: KeyObject;
  hex: string;
}
export function newKey(): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  if (jwk.x === undefined) throw new Error("no x");
  return { priv: privateKey, hex: Buffer.from(jwk.x, "base64url").toString("hex") };
}

/** Minimal ustar writer (regular files). */
export function tarGz(files: Record<string, Uint8Array>): Buffer {
  const parts: Buffer[] = [];
  for (const [name, data] of Object.entries(files)) {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, "utf8");
    h.write("0000600\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148);
    h.write("0", 156);
    h.write("ustar\0" + "00", 257);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    parts.push(h, Buffer.from(data), Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

export interface FixtureOpts {
  tag?: string; // directory/requested tag
  manifestTag?: string;
  prerelease?: boolean; // manifest value
  githubPrerelease?: boolean;
  otaKey?: string;
  extraPath?: string; // an extra manifest entry with this path (bytes "x")
  rawManifest?: (m: string) => string; // mutate the serialized JSON before signing
  badSig?: (sigHex: string) => string; // mutate the .sig file text
  signWith?: TestKey;
  corruptAsset?: boolean; // change the esp file after hashing
  corruptTool?: boolean; // change the tool file inside the tarball after hashing
  withEmWeb?: boolean;
}

export const ESP = Buffer.from("esp merged image");
export const TOOL = Buffer.from("maint zip bytes");
export const OTA_KEY = "ab".repeat(32);

export async function makeFixture(
  key: TestKey,
  o: FixtureOpts = {},
): Promise<{ dir: string; tag: string; root: string }> {
  const tag = o.tag ?? "v1.0.0";
  const root = await mkdtemp(path.join(tmpdir(), "emflash-"));
  const dir = path.join(root, "fixtures");
  const rel = path.join(dir, tag);
  await mkdir(rel, { recursive: true });
  const emweb = tarGz({ "em_web.wasm": Buffer.from("wasm"), "em_web.js": Buffer.from("js") });
  const files: Record<string, unknown>[] = [
    {
      path: "xiao_esp32s3_companion-merged.bin",
      size: ESP.length,
      sha256: sha256(ESP),
      kind: "esp-merged",
      board: "xiao-esp32s3",
      role: "companion",
    },
    {
      path: "tools/xiao_nrf52840_maint-ota.zip",
      size: TOOL.length,
      sha256: sha256(TOOL),
      kind: "maint-dfu",
      board: "xiao-nrf52840",
      role: null,
    },
    { path: "mystery.bin", size: 1, sha256: "0".repeat(64), kind: "future-kind" },
  ];
  if (o.withEmWeb === true) {
    files.push({
      path: "tools/em-web.tar.gz",
      size: emweb.length,
      sha256: sha256(emweb),
      kind: "em-web",
      board: null,
      role: null,
    });
  }
  const extra = o.extraPath;
  if (extra !== undefined) {
    files.push({ path: extra, size: 1, sha256: sha256(Buffer.from("x")), kind: "esp-ota" });
  }
  let manifest = JSON.stringify({
    format: 1,
    tag: o.manifestTag ?? tag,
    version: "1.0.0",
    prerelease: o.prerelease ?? false,
    commit: "a".repeat(40),
    created: "2026-12-07T10:00:00Z",
    otaKey: o.otaKey ?? OTA_KEY,
    files,
  });
  if (o.rawManifest) manifest = o.rawManifest(manifest);
  const mBytes = Buffer.from(manifest);
  const sig = sign(null, Buffer.concat([DOMAIN, mBytes]), (o.signWith ?? key).priv).toString("hex");
  await writeFile(path.join(rel, "manifest.json"), mBytes);
  await writeFile(path.join(rel, "manifest.json.sig"), o.badSig ? o.badSig(sig) : sig + "\n");
  await writeFile(
    path.join(rel, "release.json"),
    JSON.stringify({ prerelease: o.githubPrerelease ?? false }),
  );
  await writeFile(
    path.join(rel, "xiao_esp32s3_companion-merged.bin"),
    o.corruptAsset === true ? Buffer.from("ESP merged image") : ESP,
  );
  await writeFile(
    path.join(rel, `embermesh-tools-${tag}.tar.gz`),
    tarGz({
      "tools/xiao_nrf52840_maint-ota.zip": o.corruptTool === true ? Buffer.from("tampered") : TOOL,
      "tools/em-web.tar.gz": emweb,
      "tools/unlisted.bin": Buffer.from("never extracted"),
    }),
  );
  await writeFile(path.join(root, "firmware.json"), JSON.stringify({ tags: [tag], tools: tag }));
  return { dir, tag, root };
}
