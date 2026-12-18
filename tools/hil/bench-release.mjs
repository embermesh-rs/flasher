// A bench release: local image files served as a signed release, so they reach the driver and
// the ops through the site's own path (loadRelease -> fetchVerified -> VerifiedImage).
//
// The nRF52 driver takes its maint tool only as a VerifiedImage of kind maint-dfu, which only
// src/catalog/manifest.ts can make, from a manifest signed by a pinned key. The bench therefore
// signs a manifest with a key made for this run and, in the SSR loader of this process only,
// pins that key in place of the site's (a Vite transform of src/config/keys.ts; the file on disk
// and the site build are untouched). fetch() is answered from memory for /firmware/bench/. tools/ files are served inside a
// tools bundle (embermesh-tools-bench.tar.gz), as a real release publishes them.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tarGzOf } from "../../scripts/lib/tar.mjs";

export const BENCH_TAG = "bench";
const PREFIX = "EMBERMESH-MANIFEST-1\0";

/** A one-run Ed25519 key and the Vite plugin that pins it in the SSR loader. */
export function benchKey(flasherRoot) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const x = publicKey.export({ format: "jwk" }).x;
  const pub = Buffer.from(x, "base64url").toString("hex");
  const keysFile = join(flasherRoot, "src/config/keys.ts");
  const real = readFileSync(keysFile, "utf8");
  const ota = /OTA_PUBKEY_HEX = "([0-9a-f]{64})"/.exec(real)?.[1];
  if (ota === undefined) throw new Error("bench: cannot read OTA_PUBKEY_HEX from src/config/keys.ts");
  const plugin = {
    name: "em-bench-manifest-key",
    enforce: "pre",
    transform(code, id) {
      if (id.split("?")[0] !== keysFile) return null;
      const out = code.replace(
        /(MANIFEST_PUBKEYS_HEX: readonly string\[\] = \[)[^\]]*(\])/,
        `$1"${pub}"$2`,
      );
      if (out === code) throw new Error("bench: MANIFEST_PUBKEYS_HEX not found in keys.ts");
      return { code: out, map: null };
    },
  };
  return { pub, privateKey, ota, plugin };
}

/**
 * Sign a manifest over `files` and answer fetch() for it.
 * @param {{ privateKey: import("node:crypto").KeyObject, ota: string }} key
 * @param {{ path: string, bytes: Uint8Array, kind: string, board: string|null, role: string|null,
 *   sdReq?: number[], maintProtocol?: number, bootloader?: object }[]} files
 *   `bootloader`: the OTAFIX object of an otafix-dfu entry, as the release job writes it.
 */
export function serveBenchRelease(key, files) {
  const sha = (b) => createHash("sha256").update(b).digest("hex");
  const manifest = {
    format: 1,
    tag: BENCH_TAG,
    version: "0.0.0-bench",
    prerelease: true,
    commit: "0".repeat(40),
    created: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    otaKey: key.ota,
    files: files.map((f) => ({
      path: f.path,
      size: f.bytes.length,
      sha256: sha(f.bytes),
      kind: f.kind,
      board: f.board,
      role: f.role,
      ...(f.sdReq ? { dfu: { sdReq: f.sdReq } } : {}),
      ...(f.maintProtocol !== undefined ? { maintProtocol: f.maintProtocol } : {}),
      ...(f.bootloader !== undefined ? { bootloader: f.bootloader } : {}),
    })),
  };
  const body = Buffer.from(JSON.stringify(manifest, null, 2));
  const sig = sign(null, Buffer.concat([Buffer.from(PREFIX), body]), key.privateKey);
  const served = new Map([
    [`/firmware/${BENCH_TAG}/manifest.json`, new Uint8Array(body)],
    [`/firmware/${BENCH_TAG}/manifest.json.sig`, new TextEncoder().encode(`${sig.toString("hex")}\n`)],
    ...files
      .filter((f) => !f.path.startsWith("tools/"))
      .map((f) => [`/firmware/${BENCH_TAG}/${f.path}`, f.bytes]),
  ]);
  const tools = files.filter((f) => f.path.startsWith("tools/"));
  if (tools.length > 0) {
    served.set(
      `/firmware/${BENCH_TAG}/embermesh-tools-${BENCH_TAG}.tar.gz`,
      new Uint8Array(tarGzOf(Object.fromEntries(tools.map((f) => [f.path, f.bytes])))),
    );
  }
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(`/firmware/${BENCH_TAG}/`)) {
      const b = served.get(url);
      if (b === undefined) return new Response("not found", { status: 404 });
      return new Response(b.slice(), { headers: { "content-length": String(b.length) } });
    }
    return realFetch(input, init);
  };
  return manifest;
}

/** The path a release would give a local file (tools/ for tool images). */
export function benchPath(file, tool) {
  return `${tool ? "tools/" : ""}${basename(file)}`;
}
