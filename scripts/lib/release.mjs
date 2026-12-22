// Shared by fetch-firmware.mjs and update-em-web.mjs. Node 22, no dependencies.
// Trust model: nothing from a release is used before the manifest signature verifies and every
// file's size and sha256 match. Any mismatch throws and the build aborts.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";

export const DOMAIN = Buffer.from("EMBERMESH-MANIFEST-1\0", "latin1");
export const MAX_FILE_SIZE = 64 * 1024 * 1024;
const MAX_TARBALL_SIZE = 256 * 1024 * 1024;
export const PLACEHOLDER_PUBKEY = "0".repeat(64);

const PATH_RE = /^(tools\/)?[A-Za-z0-9._-]+$/;
const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SIG_RE = /^[0-9a-f]{128}\n?$/;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export const KNOWN_KINDS = new Set([
  "esp-merged",
  "esp-ota",
  "nrf-dfu",
  "nrf-uf2",
  "nrf54-hex",
  "maint-dfu",
  "wipe-dfu",
  "wipe-uf2",
  "otafix-dfu",
  "gdfu-dfu",
  "em-web",
]);

/**
 * Kinds that end up under public/firmware/<tag>/. em-web is for update-em-web.mjs, not the site;
 * unknown kinds are skipped so a newer release does not break an older flasher.
 * @param {string} kind
 */
export function isShippedKind(kind) {
  return KNOWN_KINDS.has(kind) && kind !== "em-web";
}

/**
 * @typedef {{ path: string, size: number, sha256: string, kind: string }} Entry
 * @typedef {{ format: 1, tag: string, files: Entry[] }} ParsedManifest
 * @typedef {{ getAsset(name: string): Promise<Uint8Array>, isPrerelease(): Promise<boolean> }} AssetSource
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {string} tag */
export function assertTag(tag) {
  if (!TAG_RE.test(tag) || tag.includes("..")) {
    throw new Error(`invalid tag ${JSON.stringify(tag)}`);
  }
}

/** @param {Uint8Array} bytes */
export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** @param {string} hex 64 lowercase hex */
function publicKeyFromHex(hex) {
  if (!SHA256_RE.test(hex)) {
    throw new Error("public key must be 64 lowercase hex characters");
  }
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(hex, "hex")]),
    format: "der",
    type: "spki",
  });
}

/**
 * Ed25519 over DOMAIN || exact manifest bytes, against a pinned key set (any one key verifies).
 * Throws on any failure.
 * @param {readonly string[]} pubkeysHex
 * @param {Uint8Array} manifestBytes
 * @param {Uint8Array} sigFile contents of manifest.json.sig (128 lowercase hex, optional newline)
 */
export function verifyManifestSignature(pubkeysHex, manifestBytes, sigFile) {
  const sigText = Buffer.from(sigFile).toString("latin1");
  if (!SIG_RE.test(sigText)) {
    throw new Error(
      "manifest.json.sig is not exactly 128 lowercase hex characters (plus an optional newline)",
    );
  }
  if (pubkeysHex.length === 0) {
    throw new Error("no manifest public keys pinned");
  }
  const msg = Buffer.concat([DOMAIN, manifestBytes]);
  const sig = Buffer.from(sigText.trim(), "hex");
  const ok = pubkeysHex.some((k) => verify(null, msg, publicKeyFromHex(k), sig));
  if (!ok) {
    throw new Error("manifest signature does not verify against any pinned key");
  }
}

/**
 * Strict JSON parse that rejects duplicate object keys (at any depth).
 * @param {string} text
 * @returns {unknown}
 */
export function parseJsonStrict(text) {
  let i = 0;
  const fail = (/** @type {string} */ m) => new Error(`JSON: ${m} at ${String(i)}`);
  const ws = () => {
    while (i < text.length && " \t\n\r".includes(text.charAt(i))) i++;
  };
  const str = () => {
    const start = i;
    i++;
    while (i < text.length && text.charAt(i) !== '"') {
      i += text.charAt(i) === "\\" ? 2 : 1;
    }
    if (i >= text.length) throw fail("unterminated string");
    i++;
    /** @type {unknown} */
    const v = JSON.parse(text.slice(start, i));
    if (typeof v !== "string") throw fail("bad string");
    return v;
  };
  /** @returns {unknown} */
  const value = () => {
    ws();
    const c = text.charAt(i);
    if (c === "{") {
      i++;
      /** @type {unknown} */
      const created = Object.create(null);
      const obj = /** @type {Record<string, unknown>} */ (created);
      ws();
      if (text.charAt(i) === "}") {
        i++;
        return obj;
      }
      for (;;) {
        ws();
        if (text.charAt(i) !== '"') throw fail("expected key");
        const k = str();
        if (Object.hasOwn(obj, k)) throw new Error(`JSON: duplicate key ${JSON.stringify(k)}`);
        ws();
        if (text.charAt(i++) !== ":") throw fail("expected ':'");
        obj[k] = value();
        ws();
        const d = text.charAt(i++);
        if (d === "}") return obj;
        if (d !== ",") throw fail("expected ',' or '}'");
      }
    }
    if (c === "[") {
      i++;
      /** @type {unknown[]} */
      const arr = [];
      ws();
      if (text.charAt(i) === "]") {
        i++;
        return arr;
      }
      for (;;) {
        arr.push(value());
        ws();
        const d = text.charAt(i++);
        if (d === "]") return arr;
        if (d !== ",") throw fail("expected ',' or ']'");
      }
    }
    if (c === '"') return str();
    const m = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i));
    if (m === null) throw fail("unexpected token");
    i += m[0].length;
    /** @type {unknown} */
    const lit = JSON.parse(m[0]);
    return lit;
  };
  const v = value();
  ws();
  if (i !== text.length) throw fail("trailing data");
  return v;
}

/**
 * Validates the parts of the manifest the build relies on. Call only after the signature verified.
 * @param {Uint8Array} manifestBytes
 * @param {string} expectedTag
 * @param {{ prerelease: boolean, otaKeyHex: string }} expect GitHub prerelease flag; pinned OTA key
 * @returns {ParsedManifest}
 */
export function parseManifest(manifestBytes, expectedTag, expect) {
  const doc = parseJsonStrict(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
  if (!isRecord(doc)) {
    throw new Error("manifest is not an object");
  }
  if (doc["format"] !== 1) {
    throw new Error("manifest format must be 1");
  }
  if (doc["tag"] !== expectedTag) {
    throw new Error(
      `manifest tag ${JSON.stringify(doc["tag"])} does not match directory ${JSON.stringify(expectedTag)}`,
    );
  }
  if (doc["prerelease"] !== expect.prerelease) {
    throw new Error(
      `manifest prerelease ${String(doc["prerelease"])} does not match GitHub (${String(expect.prerelease)})`,
    );
  }
  if (doc["otaKey"] !== expect.otaKeyHex) {
    throw new Error("manifest otaKey does not match the pinned OTA key");
  }
  const files = doc["files"];
  if (!Array.isArray(files)) {
    throw new Error("manifest files is not an array");
  }
  /** @type {Entry[]} */
  const out = [];
  const seen = new Set();
  for (const raw of /** @type {unknown[]} */ (files)) {
    if (!isRecord(raw)) {
      throw new Error("manifest file entry is not an object");
    }
    const p = raw["path"];
    if (typeof p !== "string" || !PATH_RE.test(p) || p.split("/").some((s) => /^\.+$/.test(s))) {
      throw new Error(`manifest path not allowed: ${JSON.stringify(p)}`);
    }
    if (seen.has(p)) {
      throw new Error(`duplicate manifest path ${p}`);
    }
    seen.add(p);
    const size = raw["size"];
    if (typeof size !== "number" || !Number.isInteger(size) || size < 0 || size > MAX_FILE_SIZE) {
      throw new Error(`bad size for ${p}`);
    }
    const sha = raw["sha256"];
    if (typeof sha !== "string" || !SHA256_RE.test(sha)) {
      throw new Error(`bad sha256 for ${p}`);
    }
    const kind = raw["kind"];
    if (typeof kind !== "string") {
      throw new Error(`bad kind for ${p}`);
    }
    out.push({ path: p, size, sha256: sha, kind });
  }
  return { format: 1, tag: expectedTag, files: out };
}

/**
 * @param {Entry} entry
 * @param {Uint8Array} bytes
 */
export function checkEntryBytes(entry, bytes) {
  if (bytes.length !== entry.size) {
    throw new Error(
      `${entry.path}: size ${String(bytes.length)} != manifest ${String(entry.size)}`,
    );
  }
  if (sha256Hex(bytes) !== entry.sha256) {
    throw new Error(`${entry.path}: sha256 mismatch`);
  }
}

/**
 * Minimal ustar/GNU/pax reader. Returns regular files whose normalised name is in `wanted`.
 * Everything else in the archive is ignored. A wanted name that appears twice is an error.
 * @param {Uint8Array} gz gzip data
 * @param {Set<string>} wanted
 * @returns {Map<string, Uint8Array>}
 */
export function extractFromTarGz(gz, wanted) {
  const tar = gunzipSync(gz, { maxOutputLength: MAX_TARBALL_SIZE });
  /** @type {Map<string, Uint8Array>} */
  const found = new Map();
  /** @type {string | null} */
  let nextName = null;
  let off = 0;
  const cstr = (/** @type {number} */ a, /** @type {number} */ b) => {
    const s = tar.subarray(a, b);
    const z = s.indexOf(0);
    return Buffer.from(z < 0 ? s : s.subarray(0, z)).toString("utf8");
  };
  while (off + 512 <= tar.length) {
    if (tar.subarray(off, off + 512).every((b) => b === 0)) {
      break;
    }
    const sizeText = cstr(off + 124, off + 136).trim();
    if (!/^[0-7]+$/.test(sizeText)) {
      throw new Error("tar: bad size field");
    }
    const size = parseInt(sizeText, 8);
    const type = String.fromCharCode(tar[off + 156] ?? 0);
    const prefix = cstr(off + 345, off + 500);
    const baseName = cstr(off, off + 100);
    const dataStart = off + 512;
    if (dataStart + size > tar.length) {
      throw new Error("tar: truncated");
    }
    const data = tar.subarray(dataStart, dataStart + size);
    off = dataStart + Math.ceil(size / 512) * 512;
    if (type === "L") {
      nextName = Buffer.from(data).toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    if (type === "x") {
      const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(Buffer.from(data).toString("utf8"));
      if (m?.[1] !== undefined) {
        nextName = m[1];
      }
      continue;
    }
    if (type === "g") {
      continue;
    }
    const full = nextName ?? (prefix === "" ? baseName : `${prefix}/${baseName}`);
    nextName = null;
    if (type !== "0" && type !== "\0") {
      continue;
    }
    const name = full.replace(/^(\.\/)+/, "");
    if (!wanted.has(name)) {
      continue;
    }
    if (found.has(name)) {
      throw new Error(`tar: duplicate entry ${name}`);
    }
    found.set(name, Uint8Array.from(data));
  }
  return found;
}

/**
 * Downloads and verifies one tag. Returns the verified files; writes nothing.
 * @param {{ tag: string, source: AssetSource, pubkeysHex: readonly string[], otaKeyHex: string, wantKinds?: (kind: string) => boolean }} o
 * @returns {Promise<{ manifestBytes: Uint8Array, sigBytes: Uint8Array, manifest: ParsedManifest,
 *   files: Map<string, Uint8Array>, toolsTarball: Uint8Array | null }>}
 *   `files` holds the tools/ members unpacked; `toolsTarball` is the bundle itself (null when no
 *   wanted entry is in it), as published.
 */
export async function loadVerifiedTag(o) {
  assertTag(o.tag);
  const manifestBytes = await o.source.getAsset("manifest.json");
  const sigBytes = await o.source.getAsset("manifest.json.sig");
  verifyManifestSignature(o.pubkeysHex, manifestBytes, sigBytes);
  const manifest = parseManifest(manifestBytes, o.tag, {
    prerelease: await o.source.isPrerelease(),
    otaKeyHex: o.otaKeyHex,
  });
  const want = o.wantKinds ?? ((kind) => KNOWN_KINDS.has(kind));
  const entries = manifest.files.filter((e) => want(e.kind));
  /** @type {Map<string, Uint8Array>} */
  const files = new Map();
  const tools = entries.filter((e) => e.path.startsWith("tools/"));
  for (const e of entries.filter((x) => !x.path.startsWith("tools/"))) {
    const bytes = await o.source.getAsset(e.path);
    checkEntryBytes(e, bytes);
    files.set(e.path, bytes);
  }
  /** @type {Uint8Array | null} */
  let toolsTarball = null;
  if (tools.length > 0) {
    const tarball = await o.source.getAsset(`embermesh-tools-${o.tag}.tar.gz`);
    toolsTarball = tarball;
    const got = extractFromTarGz(tarball, new Set(tools.map((e) => e.path)));
    for (const e of tools) {
      const bytes = got.get(e.path);
      if (bytes === undefined) {
        throw new Error(`${e.path}: not found in tools tarball`);
      }
      checkEntryBytes(e, bytes);
      files.set(e.path, bytes);
    }
  }
  return { manifestBytes, sigBytes, manifest, files, toolsTarball };
}

/**
 * Release assets read from `<dir>/<tag>/` (tests and --fixture-dir).
 * @param {string} dir
 * @param {string} tag
 * @returns {AssetSource}
 */
export function dirSource(dir, tag) {
  assertTag(tag);
  return {
    async getAsset(name) {
      if (!PATH_RE.test(name) || name.includes("/")) {
        throw new Error(`bad asset name ${JSON.stringify(name)}`);
      }
      return new Uint8Array(await readFile(path.join(dir, tag, name)));
    },
    async isPrerelease() {
      /** @type {unknown} */
      const meta = JSON.parse(await readFile(path.join(dir, tag, "release.json"), "utf8"));
      if (!isRecord(meta) || typeof meta["prerelease"] !== "boolean") {
        throw new Error("release.json needs a boolean prerelease");
      }
      return meta["prerelease"];
    },
  };
}

/**
 * Release assets from the GitHub API (server side; no CORS).
 * @param {{ repo: string, tag: string, token?: string }} o
 * @returns {AssetSource}
 */
export function githubSource(o) {
  assertTag(o.tag);
  /** @type {Record<string, string>} */
  const base = { "User-Agent": "embermesh-flasher-build", "X-GitHub-Api-Version": "2022-11-28" };
  if (o.token !== undefined && o.token !== "") {
    base["Authorization"] = `Bearer ${o.token}`;
  }
  /** @type {Promise<{ assets: Map<string, { url: string, size: number }>, prerelease: boolean }> | null} */
  let release = null;
  const list = async () => {
    const res = await fetch(`https://api.github.com/repos/${o.repo}/releases/tags/${o.tag}`, {
      headers: { ...base, Accept: "application/vnd.github+json" },
    });
    if (!res.ok) {
      throw new Error(`GitHub release ${o.tag}: HTTP ${String(res.status)}`);
    }
    /** @type {unknown} */
    const doc = await res.json();
    if (!isRecord(doc) || !Array.isArray(doc["assets"])) {
      throw new Error("unexpected GitHub release response");
    }
    /** @type {Map<string, { url: string, size: number }>} */
    const map = new Map();
    for (const a of /** @type {unknown[]} */ (doc["assets"])) {
      if (isRecord(a) && typeof a["name"] === "string" && typeof a["url"] === "string") {
        const size = typeof a["size"] === "number" ? a["size"] : Infinity;
        map.set(a["name"], { url: a["url"], size });
      }
    }
    if (typeof doc["prerelease"] !== "boolean") {
      throw new Error("GitHub release response has no boolean prerelease");
    }
    return { assets: map, prerelease: doc["prerelease"] };
  };
  return {
    async isPrerelease() {
      release ??= list();
      return (await release).prerelease;
    },
    async getAsset(name) {
      release ??= list();
      const a = (await release).assets.get(name);
      if (a === undefined) {
        throw new Error(`release ${o.tag} has no asset ${name}`);
      }
      if (a.size > MAX_TARBALL_SIZE) {
        throw new Error(`asset ${name} is too large`);
      }
      const res = await fetch(a.url, { headers: { ...base, Accept: "application/octet-stream" } });
      if (!res.ok) {
        throw new Error(`asset ${name}: HTTP ${String(res.status)}`);
      }
      return new Uint8Array(await res.arrayBuffer());
    },
  };
}
