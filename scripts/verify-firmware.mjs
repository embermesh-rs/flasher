#!/usr/bin/env node
// Re-verifies everything under public/firmware/ before it can be bundled into the image.
// Run by deploy/Dockerfile before `vite build`. For every <tag>/ directory it checks:
//   - manifest.json.sig verifies against the keys pinned in src/config/keys.ts (no override
//     flags exist here) and the manifest's otaKey is the pinned OTA key;
//   - the manifest's tag equals the directory name;
//   - every shipped file listed in the manifest is present with the listed size and sha256;
//   - nothing else is there (no unlisted files, symlinks or other entry types);
//   - the tags match src/generated/releases.ts, so no stale (revoked) release rides along.
// An empty or missing public/firmware passes (the site then has an empty catalog), but only with
// the generated catalog also empty.
// Usage: node scripts/verify-firmware.mjs
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readPinnedKeys } from "./lib/keys.mjs";
import {
  assertTag,
  checkEntryBytes,
  isRecord,
  isShippedKind,
  parseJsonStrict,
  parseManifest,
  PLACEHOLDER_PUBKEY,
  verifyManifestSignature,
} from "./lib/release.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * @param {string} dir
 * @param {string} rel
 * @returns {Promise<string[]>} relative POSIX paths of all regular files
 */
async function listFiles(dir, rel = "") {
  /** @type {string[]} */
  const out = [];
  for (const d of await readdir(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel === "" ? d.name : `${rel}/${d.name}`;
    if (d.isDirectory()) out.push(...(await listFiles(dir, r)));
    else if (d.isFile()) out.push(r);
    else throw new Error(`${r}: not a regular file or directory`);
  }
  return out;
}

/** @param {string} root */
async function readCatalogTags(root) {
  const text = await readFile(path.join(root, "src/generated/releases.ts"), "utf8");
  const list = /RELEASE_TAGS[^=]*=\s*\[([^\]]*)\]/.exec(text);
  const tools = /TOOLS_TAG[^=]*=\s*(null|"[^"]*")/.exec(text);
  if (list?.[1] === undefined || tools?.[1] === undefined) {
    throw new Error("cannot read src/generated/releases.ts");
  }
  const tags = [...list[1].matchAll(/"([^"]*)"/g)].map((m) => m[1] ?? "");
  if (tools[1] !== "null") tags.push(tools[1].slice(1, -1));
  return new Set(tags);
}

/**
 * @param {{ root: string, keys: { pubkeysHex: readonly string[], otaKeyHex: string },
 *   log?: (s: string) => void }} o
 * @returns {Promise<string[]>} verified tags
 */
export async function verifyFirmware(o) {
  const log =
    o.log ??
    ((/** @type {string} */ s) => {
      console.log(s);
    });
  const base = path.join(o.root, "public/firmware");
  /** @type {import("node:fs").Dirent[]} */
  let top = [];
  try {
    top = await readdir(base, { withFileTypes: true });
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) throw e;
  }
  const catalog = await readCatalogTags(o.root);
  if (top.length > 0) {
    if (o.keys.pubkeysHex.includes(PLACEHOLDER_PUBKEY) || o.keys.otaKeyHex === PLACEHOLDER_PUBKEY) {
      throw new Error("firmware is present but src/config/keys.ts still has the placeholder key");
    }
  }
  /** @type {string[]} */
  const tags = [];
  for (const d of top) {
    if (!d.isDirectory()) throw new Error(`public/firmware/${d.name}: not a release directory`);
    const tag = d.name;
    assertTag(tag);
    const dir = path.join(base, tag);
    const manifestBytes = await readFile(path.join(dir, "manifest.json"));
    const sigBytes = await readFile(path.join(dir, "manifest.json.sig"));
    verifyManifestSignature(o.keys.pubkeysHex, manifestBytes, sigBytes);
    // Signed, so the prerelease flag is as the signer wrote it. GitHub's copy of the flag is
    // checked at fetch time; it cannot be reached from a build with no network.
    const doc = parseJsonStrict(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
    const pre = isRecord(doc) ? doc["prerelease"] : undefined;
    if (typeof pre !== "boolean") throw new Error(`${tag}: manifest has no boolean prerelease`);
    const manifest = parseManifest(manifestBytes, tag, {
      prerelease: pre,
      otaKeyHex: o.keys.otaKeyHex,
    });
    const shipped = manifest.files.filter((e) => isShippedKind(e.kind));
    const allowed = new Set(["manifest.json", "manifest.json.sig", ...shipped.map((e) => e.path)]);
    const present = await listFiles(dir);
    for (const f of present) {
      if (!allowed.has(f)) throw new Error(`${tag}/${f}: not listed in the signed manifest`);
    }
    for (const e of shipped) {
      const p = path.join(dir, e.path);
      const st = await lstat(p).catch(() => null);
      if (st === null || !st.isFile()) throw new Error(`${tag}/${e.path}: listed but missing`);
      if (st.size !== e.size) {
        throw new Error(`${tag}/${e.path}: size ${String(st.size)} != manifest ${String(e.size)}`);
      }
      checkEntryBytes(e, await readFile(p));
    }
    log(`${tag}: signature, tag, ${String(shipped.length)} files verified; nothing unlisted`);
    tags.push(tag);
  }
  const have = new Set(tags);
  for (const t of catalog) {
    if (!have.has(t))
      throw new Error(`src/generated/releases.ts lists ${t}, which has no firmware`);
  }
  for (const t of have) {
    if (!catalog.has(t))
      throw new Error(`public/firmware/${t} is not in src/generated/releases.ts`);
  }
  if (tags.length === 0) log("no firmware present: the site will have an empty catalog");
  return tags;
}

async function main() {
  if (process.argv.length > 2) {
    throw new Error(
      "takes no arguments: it only checks against the keys pinned in src/config/keys.ts",
    );
  }
  const keys = await readPinnedKeys(root);
  console.log(`verify-firmware: manifest key(s): ${keys.pubkeysHex.join(", ")}`);
  console.log(`verify-firmware: OTA key: ${keys.otaKeyHex}`);
  await verifyFirmware({ root, keys });
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((/** @type {unknown} */ e) => {
    console.error(`verify-firmware: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
