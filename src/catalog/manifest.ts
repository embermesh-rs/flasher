// Release manifests: load, verify, and hand out images whose bytes were checked.
//
// `/firmware/<tag>/manifest.json` is signed as exact bytes (Ed25519 over
// "EMBERMESH-MANIFEST-1\0" || bytes), so the bytes are verified first and parsed after.
// The only way to get an `ImageSource` with `verified: true` is `Release.fetchVerified`: it
// fetches the file, checks size and SHA-256, and returns the very buffer it hashed.
import { MANIFEST_PUBKEYS_HEX, OTA_PUBKEY_HEX } from "../config/keys";
import type { ImageSource } from "../ops/types";
import { verifyManifest } from "../wasm/em";
import { releaseRefusal } from "../../scripts/lib/releases-list.mjs";
import { CapExceededError, gunzipCapped, readBodyCapped } from "./capped";
import type { Manifest, ManifestFile } from "./types";
import { readUstarMember, UstarError } from "./ustar";

export type ManifestErrorCode =
  | "E_MANIFEST_FETCH"
  | "E_MANIFEST_KEYS"
  | "E_MANIFEST_SIG_FORMAT"
  | "E_MANIFEST_SIG_BAD"
  | "E_MANIFEST_FORMAT"
  | "E_MANIFEST_TAG"
  | "E_MANIFEST_OTA_KEY"
  | "E_MANIFEST_ENTRY"
  | "E_FILE_FETCH"
  | "E_FILE_SIZE"
  | "E_FILE_HASH"
  | "E_TOOLS_FETCH"
  | "E_TOOLS_FORMAT"
  | "E_RELEASE_TOO_OLD"
  | "E_RELEASE_EXCLUDED";

export class ManifestError extends Error {
  code: ManifestErrorCode;
  constructor(code: ManifestErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ManifestError";
    this.code = code;
  }
}

const MAX_MANIFEST_BYTES = 1024 * 1024;
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
/** The tools bundle as downloaded (gzip), and as it unpacks. */
const MAX_TOOLS_GZ_BYTES = 32 * 1024 * 1024;
const MAX_TOOLS_TAR_BYTES = 128 * 1024 * 1024;
const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PATH = /^(tools\/)?[A-Za-z0-9._-]+$/;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const SIG = /^[0-9a-f]{128}\n?$/;
const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** Kinds the site acts on; an entry with any other kind is dropped after its checks. */
const KNOWN_KINDS: readonly string[] = [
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
];

// ---------------------------------------------------------------------------------------------
// Strict JSON: like JSON.parse, but a repeated key in one object is an error (a parser that keeps
// the last one lets two readers of the same bytes disagree).

const MAX_DEPTH = 16;

function parseStrictJson(text: string): unknown {
  let i = 0;
  const fail = (why: string): never => {
    throw new SyntaxError(`${why} at ${String(i)}`);
  };
  const ws = (): void => {
    while (i < text.length && " \t\n\r".includes(text.charAt(i))) i++;
  };
  const str = (): string => {
    const start = i;
    i++; // opening quote
    while (i < text.length && text.charAt(i) !== '"') {
      if (text.charAt(i) === "\\") i++;
      i++;
    }
    if (i >= text.length) fail("unterminated string");
    i++;
    const token: unknown = JSON.parse(text.slice(start, i));
    if (typeof token !== "string") fail("bad string");
    return String(token);
  };
  const value = (depth: number): unknown => {
    if (depth > MAX_DEPTH) fail("nested too deep");
    ws();
    const c = text.charAt(i);
    if (c === "{") {
      i++;
      const entries: [string, unknown][] = [];
      const seen = new Set<string>();
      ws();
      if (text.charAt(i) === "}") {
        i++;
        return {};
      }
      for (;;) {
        ws();
        if (text.charAt(i) !== '"') fail("expected a key");
        const k = str();
        if (seen.has(k)) fail(`duplicate key ${JSON.stringify(k)}`);
        seen.add(k);
        ws();
        if (text.charAt(i) !== ":") fail("expected ':'");
        i++;
        entries.push([k, value(depth + 1)]);
        ws();
        const d = text.charAt(i++);
        if (d === "}") return Object.fromEntries(entries);
        if (d !== ",") fail("expected ',' or '}'");
      }
    }
    if (c === "[") {
      i++;
      const items: unknown[] = [];
      ws();
      if (text.charAt(i) === "]") {
        i++;
        return items;
      }
      for (;;) {
        items.push(value(depth + 1));
        ws();
        const d = text.charAt(i++);
        if (d === "]") return items;
        if (d !== ",") fail("expected ',' or ']'");
      }
    }
    if (c === '"') return str();
    const m = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(
      text.slice(i, i + 64),
    );
    if (m === null) return fail("unexpected character");
    i += m[0].length;
    return JSON.parse(m[0]) as unknown;
  };
  const out = value(0);
  ws();
  if (i !== text.length) fail("trailing data");
  return out;
}

// ---------------------------------------------------------------------------------------------
// Validation

type Obj = Record<string, unknown>;

function isObj(x: unknown): x is Obj {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function bad(why: string): never {
  throw new ManifestError("E_MANIFEST_FORMAT", `manifest: ${why}`);
}

function str(o: Obj, k: string): string {
  const v = o[k];
  if (typeof v !== "string") return bad(`${k} must be a string`);
  return v;
}

function strOrNull(o: Obj, k: string, what: string): string | null {
  const v = o[k];
  if (v === null) return null;
  if (typeof v !== "string") return bad(`${what}.${k} must be a string or null`);
  return v;
}

function entry(raw: unknown, index: number): ManifestFile {
  const what = `files[${String(index)}]`;
  if (!isObj(raw)) return bad(`${what} must be an object`);
  const path = str(raw, "path");
  if (!PATH.test(path)) {
    throw new ManifestError("E_MANIFEST_ENTRY", `manifest: ${what} has a bad path`);
  }
  const size = raw["size"];
  if (
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    size > MAX_FILE_BYTES
  ) {
    throw new ManifestError("E_MANIFEST_ENTRY", `manifest: ${path} has a bad size`);
  }
  const sha256 = str(raw, "sha256");
  if (!HEX64.test(sha256)) {
    throw new ManifestError("E_MANIFEST_ENTRY", `manifest: ${path} has a bad sha256`);
  }
  const out: ManifestFile = {
    path,
    size,
    sha256,
    kind: str(raw, "kind"),
    board: strOrNull(raw, "board", path),
    role: strOrNull(raw, "role", path),
  };
  const dfu = raw["dfu"];
  if (dfu !== undefined) {
    const req = isObj(dfu) ? dfu["sdReq"] : undefined;
    if (!Array.isArray(req) || !req.every((n) => typeof n === "number" && Number.isInteger(n))) {
      return bad(`${path}.dfu.sdReq must be a list of integers`);
    }
    out.dfu = { sdReq: req.map(Number) };
  }
  const mp = raw["maintProtocol"];
  if (mp !== undefined) {
    if (typeof mp !== "number" || !Number.isInteger(mp)) {
      return bad(`${path}.maintProtocol must be an integer`);
    }
    out.maintProtocol = mp;
  }
  const bl = raw["bootloader"];
  if (bl !== undefined) {
    if (!isObj(bl)) return bad(`${path}.bootloader must be an object`);
    out.bootloader = {
      name: str(bl, "name"),
      version: str(bl, "version"),
      boardId: str(bl, "boardId"),
      softdevice: str(bl, "softdevice"),
      upstreamUrl: str(bl, "upstreamUrl"),
      upstreamSha256: str(bl, "upstreamSha256"),
    };
    const band = bl["band"];
    if (typeof band === "string") out.bootloader.band = band;
    const rep = bl["replacesBoardIds"];
    if (rep !== undefined) {
      if (!Array.isArray(rep) || !rep.every((x) => typeof x === "string")) {
        return bad(`${path}.bootloader.replacesBoardIds must be a list of strings`);
      }
      out.bootloader.replacesBoardIds = rep.map(String);
    }
  }
  return out;
}

/**
 * Check a parsed manifest against the rules the site enforces. Entries of an unknown `kind` are
 * checked like the rest, then dropped from the result.
 */
export function validateManifest(raw: unknown, tag: string): Manifest {
  if (!isObj(raw)) return bad("not an object");
  if (raw["format"] !== 1) return bad("format must be 1");
  const mTag = str(raw, "tag");
  if (mTag !== tag) {
    throw new ManifestError(
      "E_MANIFEST_TAG",
      `manifest is for ${mTag}, but it was served from firmware/${tag}/`,
    );
  }
  const version = str(raw, "version");
  if (typeof raw["prerelease"] !== "boolean") return bad("prerelease must be a boolean");
  const commit = str(raw, "commit");
  if (!HEX40.test(commit)) return bad("commit must be 40 lowercase hex digits");
  const created = str(raw, "created");
  if (!RFC3339_UTC.test(created) || Number.isNaN(Date.parse(created))) {
    return bad("created must be an RFC 3339 UTC time");
  }
  const otaKey = str(raw, "otaKey");
  if (!HEX64.test(otaKey)) return bad("otaKey must be 64 lowercase hex digits");
  if (otaKey !== OTA_PUBKEY_HEX) {
    throw new ManifestError("E_MANIFEST_OTA_KEY", "manifest otaKey is not the key this site pins");
  }
  const list = raw["files"];
  if (!Array.isArray(list)) return bad("files must be a list");
  const files = list.map((e: unknown, i) => entry(e, i));
  const paths = new Set<string>();
  for (const f of files) {
    if (paths.has(f.path)) {
      throw new ManifestError("E_MANIFEST_ENTRY", `manifest: ${f.path} is listed twice`);
    }
    paths.add(f.path);
  }
  return {
    format: 1,
    tag: mTag,
    version,
    prerelease: raw["prerelease"],
    commit,
    created,
    otaKey,
    files: files.filter((f) => KNOWN_KINDS.includes(f.kind)),
  };
}

// ---------------------------------------------------------------------------------------------
// Keys and signature

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** The pinned key set as bytes. A malformed or repeated key is a build error, not a skip. */
function pinnedKeys(): Uint8Array[] {
  const seen = new Set<string>();
  for (const k of MANIFEST_PUBKEYS_HEX) {
    if (!HEX64.test(k))
      throw new ManifestError("E_MANIFEST_KEYS", "a pinned manifest key is malformed");
    if (seen.has(k))
      throw new ManifestError("E_MANIFEST_KEYS", "a pinned manifest key is repeated");
    seen.add(k);
  }
  if (seen.size === 0) throw new ManifestError("E_MANIFEST_KEYS", "no manifest key is pinned");
  return [...seen].map(hexToBytes);
}

function verifiesWith(key: Uint8Array, manifest: Uint8Array, sig: Uint8Array): boolean {
  try {
    return verifyManifest(key, manifest, sig);
  } catch {
    // em-web throws for a key that is not a valid point; that key signed nothing.
    return false;
  }
}

/** 128 lowercase hex characters and an optional newline, nothing else. */
export function parseSig(text: string): Uint8Array {
  if (!SIG.test(text)) {
    throw new ManifestError(
      "E_MANIFEST_SIG_FORMAT",
      "manifest.json.sig is not 128 lowercase hex digits",
    );
  }
  return hexToBytes(text.trimEnd());
}

// ---------------------------------------------------------------------------------------------
// Images

const MINT = Symbol("mint a verified image");

/**
 * An image whose size and SHA-256 matched a signed manifest entry. Only this module can make
 * one: the constructor wants a token that is not exported, and the `#checked` field makes the
 * type nominal, so a look-alike object does not type-check or pass `instanceof`. Consumers test
 * with `instanceof VerifiedImage` (or `assertVerified`), never by reading `verified`.
 */
export class VerifiedImage {
  readonly verified = true as const;
  readonly entry: ManifestFile;
  readonly bytes: Uint8Array;
  readonly #checked = true;

  constructor(token: symbol, entry: ManifestFile, bytes: Uint8Array) {
    if (token !== MINT) throw new Error("a VerifiedImage is made only by the manifest module");
    this.entry = entry;
    this.bytes = bytes;
    Object.freeze(this);
  }

  /** True for a genuine instance (also across realms, unlike a field check). */
  static is(x: unknown): x is VerifiedImage {
    return typeof x === "object" && x !== null && #checked in x;
  }
}

/** Throws unless `img` came out of `Release.fetchVerified`. Call before writing it anywhere. */
export function assertVerified(img: ImageSource): VerifiedImage {
  if (!(img instanceof VerifiedImage)) {
    throw new ManifestError("E_MANIFEST_ENTRY", "this image was not verified against a manifest");
  }
  return img;
}

/**
 * A file the user picked. It is never `verified`; the caller must pass `true` to say the user
 * was shown the warning and agreed.
 */
export function localImage(
  name: string,
  bytes: Uint8Array,
  acknowledged: true,
): Extract<ImageSource, { verified: false }> {
  // The type says `true`; an untyped caller can still pass anything.
  const given: unknown = acknowledged;
  if (given !== true) throw new Error("a local file needs the user's acknowledgement");
  return { verified: false, name, bytes, acknowledged: true };
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

export interface Release {
  readonly tag: string;
  readonly manifest: Manifest;
  /** Fetch a listed file and check it. Rejects an entry that is not in this manifest. */
  fetchVerified(entry: ManifestFile, signal?: AbortSignal): Promise<VerifiedImage>;
}

async function getBytes(
  url: string,
  code: ManifestErrorCode,
  limit: number,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  let res: Response;
  try {
    res = await fetch(url, signal ? { signal } : {});
  } catch (e) {
    throw new ManifestError(code, `could not fetch ${url}`, { cause: e });
  }
  if (!res.ok) throw new ManifestError(code, `${url} answered ${String(res.status)}`);
  try {
    return await readBodyCapped(res, limit);
  } catch (e) {
    if (e instanceof CapExceededError) {
      throw new ManifestError(code, `${url} is larger than expected`, { cause: e });
    }
    throw new ManifestError(code, `could not read ${url}`, { cause: e });
  }
}

/** Download the tools bundle of a release and gunzip it. Returns the tar bytes. */
async function fetchToolsTar(tag: string, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const gz = await getBytes(
    `/firmware/${tag}/embermesh-tools-${tag}.tar.gz`,
    "E_TOOLS_FETCH",
    MAX_TOOLS_GZ_BYTES,
    signal,
  );
  try {
    return await gunzipCapped(gz, MAX_TOOLS_TAR_BYTES);
  } catch (e) {
    const why =
      e instanceof CapExceededError ? "unpacks to more than expected" : "is not valid gzip data";
    throw new ManifestError("E_TOOLS_FORMAT", `the tools bundle ${why}`, { cause: e });
  }
}

/** Settles like `p`, but rejects at once with an AbortError when `signal` aborts. */
function raceAbort<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return p;
  const gone = (): Error =>
    signal.reason instanceof Error ? signal.reason : new DOMException("aborted", "AbortError");
  if (signal.aborted) return Promise.reject(gone());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(gone());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

/** Which signed releases may be used at all: firmware.json's `exclude` and `minimum`. */
export interface ReleasePolicy {
  exclude: readonly string[];
  minimum?: string | undefined;
}

/**
 * Load `/firmware/<tag>/manifest.json`, check its signature and rules, and return the release.
 * With a `policy`, a release whose SIGNED manifest tag is excluded or below the minimum is
 * refused (E_RELEASE_EXCLUDED, E_RELEASE_TOO_OLD): the release list is not trusted to have
 * left such a tag out. The page passes the policy of firmware.json.
 */
export async function loadRelease(
  tag: string,
  signal?: AbortSignal,
  policy?: ReleasePolicy,
): Promise<Release> {
  if (!TAG.test(tag)) throw new ManifestError("E_MANIFEST_TAG", "not a release tag");
  const keys = pinnedKeys();
  const base = `/firmware/${tag}/`;
  const [bytes, sigBytes] = await Promise.all([
    getBytes(`${base}manifest.json`, "E_MANIFEST_FETCH", MAX_MANIFEST_BYTES, signal),
    getBytes(`${base}manifest.json.sig`, "E_MANIFEST_FETCH", 1024, signal),
  ]);
  let sigText: string;
  try {
    sigText = new TextDecoder("utf-8", { fatal: true }).decode(sigBytes);
  } catch (e) {
    throw new ManifestError("E_MANIFEST_SIG_FORMAT", "manifest.json.sig is not text", { cause: e });
  }
  const sig = parseSig(sigText);

  if (!keys.some((k) => verifiesWith(k, bytes, sig))) {
    throw new ManifestError(
      "E_MANIFEST_SIG_BAD",
      "the manifest signature does not match a pinned key",
    );
  }

  let parsed: unknown;
  try {
    parsed = parseStrictJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (e) {
    throw new ManifestError("E_MANIFEST_FORMAT", "manifest.json is not valid JSON", { cause: e });
  }
  const manifest = validateManifest(parsed, tag);
  if (policy !== undefined) {
    const why = releaseRefusal(manifest.tag, policy);
    if (why === "excluded") {
      throw new ManifestError("E_RELEASE_EXCLUDED", `release ${manifest.tag} is withdrawn`);
    }
    if (why !== null) {
      throw new ManifestError("E_RELEASE_TOO_OLD", `release ${manifest.tag} is older than allowed`);
    }
  }

  // One download of the tools bundle per release, however many tools files are asked for. It runs
  // on its own controller, not on the first caller's signal: a caller that gives up must not
  // fail the others. Each caller races its own signal against the shared promise. A failed
  // download is not kept, so the next call tries again. The unpacked tar stays in memory for the
  // life of the release object (at most MAX_TOOLS_TAR_BYTES), so later members need no download.
  let toolsTar: Promise<Uint8Array<ArrayBuffer>> | null = null;
  const tools = (sgn?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> => {
    if (toolsTar === null) {
      const p = fetchToolsTar(tag);
      toolsTar = p;
      p.catch(() => {
        if (toolsTar === p) toolsTar = null;
      });
    }
    return raceAbort(toolsTar, sgn);
  };

  return {
    tag,
    manifest,
    async fetchVerified(wanted, sgn) {
      const own = manifest.files.find((f) => f.path === wanted.path);
      if (own?.sha256 !== wanted.sha256 || own.size !== wanted.size) {
        throw new ManifestError("E_MANIFEST_ENTRY", `${wanted.path} is not in this manifest`);
      }
      let data: Uint8Array<ArrayBuffer>;
      if (own.path.startsWith("tools/")) {
        // The manifest lists the bundle's members by their path in the archive.
        let member: Uint8Array<ArrayBuffer> | null;
        try {
          member = readUstarMember(await tools(sgn), own.path);
        } catch (e) {
          if (e instanceof UstarError) {
            throw new ManifestError("E_TOOLS_FORMAT", `the tools bundle is damaged: ${e.message}`, {
              cause: e,
            });
          }
          throw e;
        }
        if (member === null) {
          throw new ManifestError("E_TOOLS_FORMAT", `${own.path} is not in the tools bundle`);
        }
        data = member;
      } else {
        data = await getBytes(`${base}${own.path}`, "E_FILE_FETCH", own.size, sgn);
      }
      if (data.length !== own.size) {
        throw new ManifestError(
          "E_FILE_SIZE",
          `${own.path} is ${String(data.length)} bytes, expected ${String(own.size)}`,
        );
      }
      if ((await sha256Hex(data)) !== own.sha256) {
        throw new ManifestError(
          "E_FILE_HASH",
          `${own.path} does not match its SHA-256 in the manifest`,
        );
      }
      return new VerifiedImage(MINT, own, data);
    },
  };
}
