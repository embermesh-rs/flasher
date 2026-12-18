import { generateKeyPairSync, createHash, sign } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { gzipSync } from "node:zlib";
import { makeTar, tarGzOf } from "../../scripts/lib/tar.mjs";
import { loadEm } from "../../test/load-em";
import type { ImageSource } from "../ops/types";

const cfg = vi.hoisted(() => ({
  keys: [] as string[],
  ota: "",
}));
vi.mock("../config/keys", () => ({
  get MANIFEST_PUBKEYS_HEX() {
    return cfg.keys;
  },
  get OTA_PUBKEY_HEX() {
    return cfg.ota;
  },
  KEY_PLACEHOLDER: "0".repeat(64),
}));

import {
  assertVerified,
  localImage,
  ManifestError,
  parseSig,
  VerifiedImage,
  loadRelease,
} from "./manifest";

function newKey(): { pub: string; priv: ReturnType<typeof generateKeyPairSync>["privateKey"] } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const x = publicKey.export({ format: "jwk" }).x;
  if (x === undefined) throw new Error("no key");
  return { pub: Buffer.from(x, "base64url").toString("hex"), priv: privateKey };
}

const TAG = "v1.0.0.1-rc.1";
const FILE = new TextEncoder().encode("firmware bytes");
const sha = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const signer = newKey();
const other = newKey();
const OTA = "ab".repeat(32);

type Json = Record<string, unknown>;
function manifest(over: Json = {}, entryOver: Json = {}): Json {
  return {
    format: 1,
    tag: TAG,
    version: "1.0.0",
    prerelease: true,
    commit: "c".repeat(40),
    created: "2026-12-07T10:00:00Z",
    otaKey: OTA,
    files: [
      {
        path: "xiao_esp32s3_companion.ota",
        size: FILE.length,
        sha256: sha(FILE),
        kind: "esp-ota",
        board: "xiao-esp32s3",
        role: "companion",
        ...entryOver,
      },
      {
        path: "future.bin",
        size: 1,
        sha256: "0".repeat(64),
        kind: "from-the-future",
        board: null,
        role: null,
      },
    ],
    ...over,
  };
}

function sigOf(bytes: Uint8Array, key = signer.priv): string {
  return (
    sign(null, Buffer.concat([Buffer.from("EMBERMESH-MANIFEST-1\0"), bytes]), key).toString("hex") +
    "\n"
  );
}

interface Served {
  text: string;
  sig: string;
  file?: Uint8Array;
}
function serve(s: Served): void {
  vi.stubGlobal("fetch", (url: string) => {
    const reply = (body: BodyInit | null, status = 200): Promise<Response> =>
      Promise.resolve(new Response(body, { status }));
    if (url === `/firmware/${TAG}/manifest.json`) return reply(s.text);
    if (url === `/firmware/${TAG}/manifest.json.sig`) return reply(s.sig);
    if (url === `/firmware/${TAG}/xiao_esp32s3_companion.ota`)
      return reply((s.file ?? FILE).slice());
    return reply("no", 404);
  });
}
function serveSigned(m: Json | string, key = signer.priv): Served {
  const text = typeof m === "string" ? m : JSON.stringify(m);
  const served = { text, sig: sigOf(new TextEncoder().encode(text), key) };
  serve(served);
  return served;
}

beforeAll(loadEm);
beforeEach(() => {
  cfg.keys = [signer.pub];
  cfg.ota = OTA;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ManifestError) return e.code;
    throw e;
  }
  return "none";
}

describe("loadRelease", () => {
  it("accepts a good manifest and drops unknown kinds", async () => {
    serveSigned(manifest());
    const r = await loadRelease(TAG);
    expect(r.manifest.files.map((f) => f.path)).toEqual(["xiao_esp32s3_companion.ota"]);
  });
  it("with a policy, refuses a signed tag that is excluded or below the minimum", async () => {
    serveSigned(manifest());
    expect(await code(loadRelease(TAG, undefined, { exclude: [TAG] }))).toBe("E_RELEASE_EXCLUDED");
    expect(await code(loadRelease(TAG, undefined, { exclude: [], minimum: "v99.0.0.0" }))).toBe(
      "E_RELEASE_TOO_OLD",
    );
    expect(await code(loadRelease(TAG, undefined, { exclude: [], minimum: TAG }))).toBe("none");
  });
  it("accepts a signature from any key of the set, first or last", async () => {
    cfg.keys = [other.pub, signer.pub];
    serveSigned(manifest());
    await expect(loadRelease(TAG)).resolves.toBeDefined();
    cfg.keys = [signer.pub, other.pub];
    await expect(loadRelease(TAG)).resolves.toBeDefined();
  });
  it("rejects a signature from a key outside the set", async () => {
    serveSigned(manifest(), other.priv);
    expect(await code(loadRelease(TAG))).toBe("E_MANIFEST_SIG_BAD");
  });
  it("rejects a manifest changed after signing", async () => {
    const s = serveSigned(manifest());
    serve({ ...s, text: s.text.replace("1.0.0", "1.0.1") });
    expect(await code(loadRelease(TAG))).toBe("E_MANIFEST_SIG_BAD");
  });
  it("rejects duplicate or malformed pinned keys, and an empty set", async () => {
    serveSigned(manifest());
    cfg.keys = [signer.pub, signer.pub];
    expect(await code(loadRelease(TAG))).toBe("E_MANIFEST_KEYS");
    cfg.keys = ["zz"];
    expect(await code(loadRelease(TAG))).toBe("E_MANIFEST_KEYS");
    cfg.keys = [];
    expect(await code(loadRelease(TAG))).toBe("E_MANIFEST_KEYS");
  });
  it("rejects a malformed .sig", async () => {
    const s = serveSigned(manifest());
    for (const sig of [
      s.sig.toUpperCase(),
      s.sig.slice(2),
      s.sig + "00",
      s.sig.trim() + "\n\n",
      "",
    ]) {
      serve({ ...s, sig });
      expect(await code(loadRelease(TAG)), JSON.stringify(sig.slice(0, 4))).toBe(
        "E_MANIFEST_SIG_FORMAT",
      );
    }
    expect(() => parseSig("a".repeat(128))).not.toThrow();
  });
  it("rejects an otaKey that is not the pinned one", async () => {
    serveSigned(manifest({ otaKey: "cd".repeat(32) }));
    expect(await code(loadRelease(TAG))).toBe("E_MANIFEST_OTA_KEY");
  });
  it("rejects a manifest for another tag", async () => {
    serveSigned(manifest({ tag: "v9.9.9" }));
    expect(await code(loadRelease(TAG))).toBe("E_MANIFEST_TAG");
  });
  it("rejects a tag that could leave the firmware directory", async () => {
    expect(await code(loadRelease("../x"))).toBe("E_MANIFEST_TAG");
  });
  it.each(["../evil.bin", "/abs.bin", "a/b.bin", "tools/sub/c.bin", "sp ace.bin", ""])(
    "rejects the path %j",
    async (path) => {
      serveSigned(manifest({}, { path }));
      expect(await code(loadRelease(TAG))).toBe("E_MANIFEST_ENTRY");
    },
  );
  it("accepts a tools/ path", async () => {
    serveSigned(manifest({}, { path: "tools/m.zip" }));
    await expect(loadRelease(TAG)).resolves.toBeDefined();
  });
  it("rejects bad sizes, a bad sha256, a duplicate path and a wrong format", async () => {
    for (const o of [
      { size: 64 * 1024 * 1024 + 1 },
      { size: -1 },
      { size: 1.5 },
      { sha256: "AB" },
    ]) {
      serveSigned(manifest({}, o));
      expect(await code(loadRelease(TAG)), JSON.stringify(o)).toBe("E_MANIFEST_ENTRY");
    }
    const m = manifest();
    const files = m["files"] as Json[];
    serveSigned({ ...m, files: [...files, { ...files[0], kind: "nrf-dfu" }] });
    expect(await code(loadRelease(TAG))).toBe("E_MANIFEST_ENTRY");
    serveSigned(manifest({ format: 2 }));
    expect(await code(loadRelease(TAG))).toBe("E_MANIFEST_FORMAT");
  });
  it("rejects duplicate JSON keys and trailing data even when signed", async () => {
    const good = JSON.stringify(manifest());
    serveSigned(good.replace('"format":1', '"format":1,"format":1'));
    expect(await code(loadRelease(TAG))).toBe("E_MANIFEST_FORMAT");
    serveSigned(good + " x");
    expect(await code(loadRelease(TAG))).toBe("E_MANIFEST_FORMAT");
  });
  it("reports a missing manifest", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("", { status: 404 })));
    expect(await code(loadRelease(TAG))).toBe("E_MANIFEST_FETCH");
  });
});

describe("fetchVerified", () => {
  async function release(file?: Uint8Array) {
    const s = serveSigned(manifest());
    const r = await loadRelease(TAG);
    if (file) serve({ ...s, file });
    const entry = r.manifest.files[0];
    if (!entry) throw new Error("no entry");
    return { r, entry };
  }

  it("returns a VerifiedImage holding the hashed bytes", async () => {
    const { r, entry } = await release();
    const img = await r.fetchVerified(entry);
    expect(img).toBeInstanceOf(VerifiedImage);
    expect(img.verified).toBe(true);
    expect(Array.from(img.bytes)).toEqual(Array.from(FILE));
    expect(img.entry.path).toBe(entry.path);
    expect(assertVerified(img)).toBe(img);
  });
  it("rejects a file whose bytes do not match the hash", async () => {
    const { r, entry } = await release(new TextEncoder().encode("firmware byteZ"));
    expect(await code(r.fetchVerified(entry))).toBe("E_FILE_HASH");
  });
  it("rejects a file of the wrong size", async () => {
    const { r, entry } = await release(new TextEncoder().encode("short"));
    expect(await code(r.fetchVerified(entry))).toBe("E_FILE_SIZE");
  });
  it("rejects an entry the manifest does not list", async () => {
    const { r, entry } = await release();
    expect(await code(r.fetchVerified({ ...entry, sha256: "1".repeat(64) }))).toBe(
      "E_MANIFEST_ENTRY",
    );
    expect(await code(r.fetchVerified({ ...entry, path: "other.ota" }))).toBe("E_MANIFEST_ENTRY");
  });
  it("reports a failed download", async () => {
    const { r, entry } = await release();
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("", { status: 500 })));
    expect(await code(r.fetchVerified(entry))).toBe("E_FILE_FETCH");
  });
});

describe("fetchVerified for tools/ entries (tools bundle)", () => {
  const TOOL_PATH = "tools/xiao_nrf52840_maint-ota.zip";
  const TOOL = new TextEncoder().encode("maint package bytes");
  const OTHER = new TextEncoder().encode("another tool");

  /** Serve a signed manifest with two tools entries and `bundle` as the tools bundle. */
  async function toolsRelease(bundle: Uint8Array | (() => Response) | null, entryOver: Json = {}) {
    const m = manifest();
    m["files"] = [
      {
        path: TOOL_PATH,
        size: TOOL.length,
        sha256: sha(TOOL),
        kind: "maint-dfu",
        board: "xiao-nrf52840",
        role: null,
        ...entryOver,
      },
      {
        path: "tools/other.zip",
        size: OTHER.length,
        sha256: sha(OTHER),
        kind: "maint-dfu",
        board: "xiao-nrf52840",
        role: null,
      },
    ];
    const text = JSON.stringify(m);
    const sig = sigOf(new TextEncoder().encode(text));
    const urls: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      urls.push(url);
      const reply = (body: BodyInit | null, status = 200): Promise<Response> =>
        Promise.resolve(new Response(body, { status }));
      if (url === `/firmware/${TAG}/manifest.json`) return reply(text);
      if (url === `/firmware/${TAG}/manifest.json.sig`) return reply(sig);
      if (url === `/firmware/${TAG}/embermesh-tools-${TAG}.tar.gz`) {
        if (bundle === null) return reply("no", 404);
        return Promise.resolve(
          typeof bundle === "function" ? bundle() : new Response(bundle.slice()),
        );
      }
      return reply("no", 404);
    });
    const r = await loadRelease(TAG);
    const entries = r.manifest.files;
    return { r, entries, urls };
  }
  const good = (): Uint8Array =>
    tarGzOf({
      [TOOL_PATH]: TOOL,
      "tools/other.zip": OTHER,
      "tools/unlisted.bin": new Uint8Array(3),
    });

  it("verifies a tools file read from the bundle, and downloads the bundle once", async () => {
    const { r, entries, urls } = await toolsRelease(good());
    const [a, b] = entries;
    if (!a || !b) throw new Error("entries");
    const first = await r.fetchVerified(a);
    const second = await r.fetchVerified(b);
    expect(first).toBeInstanceOf(VerifiedImage);
    expect(Array.from(first.bytes)).toEqual(Array.from(TOOL));
    expect(Array.from(second.bytes)).toEqual(Array.from(OTHER));
    expect(urls.filter((u) => u.endsWith(".tar.gz"))).toHaveLength(1);
    // Not fetched as a loose file.
    expect(urls.some((u) => u.endsWith(TOOL_PATH))).toBe(false);
  });
  it("shares one download between concurrent calls", async () => {
    const { r, entries, urls } = await toolsRelease(good());
    const [a, b] = entries;
    if (!a || !b) throw new Error("entries");
    await Promise.all([r.fetchVerified(a), r.fetchVerified(b)]);
    expect(urls.filter((u) => u.endsWith(".tar.gz"))).toHaveLength(1);
  });
  it("rejects a tools file whose bytes do not match the manifest", async () => {
    const bundle = tarGzOf({ [TOOL_PATH]: new TextEncoder().encode("maint package byteZ") });
    const { r, entries } = await toolsRelease(bundle);
    expect(await code(r.fetchVerified(entries[0] ?? ({} as never)))).toBe("E_FILE_HASH");
  });
  it("rejects a tools file of the wrong size", async () => {
    const { r, entries } = await toolsRelease(tarGzOf({ [TOOL_PATH]: TOOL.slice(0, 4) }));
    expect(await code(r.fetchVerified(entries[0] ?? ({} as never)))).toBe("E_FILE_SIZE");
  });
  it("rejects a file the bundle does not hold (also a different member name)", async () => {
    const bundle = tarGzOf({ "xiao_nrf52840_maint-ota.zip": TOOL, "tools/other.zip": OTHER });
    const { r, entries } = await toolsRelease(bundle);
    expect(await code(r.fetchVerified(entries[0] ?? ({} as never)))).toBe("E_TOOLS_FORMAT");
  });
  it("does not take a link or directory member for the file", async () => {
    const bundle = gzipSync(
      makeTar([
        { name: TOOL_PATH, data: TOOL, type: "2" },
        { name: "tools/other.zip", data: OTHER },
      ]),
    );
    const { r, entries } = await toolsRelease(bundle);
    expect(await code(r.fetchVerified(entries[0] ?? ({} as never)))).toBe("E_TOOLS_FORMAT");
  });
  it("reports a missing or failing bundle as E_TOOLS_FETCH", async () => {
    const missing = await toolsRelease(null);
    expect(await code(missing.r.fetchVerified(missing.entries[0] ?? ({} as never)))).toBe(
      "E_TOOLS_FETCH",
    );
    const down = await toolsRelease(() => {
      throw new TypeError("network down");
    });
    expect(await code(down.r.fetchVerified(down.entries[0] ?? ({} as never)))).toBe(
      "E_TOOLS_FETCH",
    );
  });
  it("retries the download after a failure", async () => {
    let calls = 0;
    const { r, entries } = await toolsRelease(() => {
      calls++;
      return calls === 1 ? new Response("", { status: 503 }) : new Response(good().slice());
    });
    const entry = entries[0] ?? ({} as never);
    expect(await code(r.fetchVerified(entry))).toBe("E_TOOLS_FETCH");
    await expect(r.fetchVerified(entry)).resolves.toBeInstanceOf(VerifiedImage);
  });
  it("refuses a bundle over 32 MiB, by header and by bytes read", async () => {
    const big = 32 * 1024 * 1024 + 1;
    const byHeader = await toolsRelease(
      () => new Response("x", { headers: { "content-length": String(big) } }),
    );
    expect(await code(byHeader.r.fetchVerified(byHeader.entries[0] ?? ({} as never)))).toBe(
      "E_TOOLS_FETCH",
    );
    const byBytes = await toolsRelease(() => new Response(new Uint8Array(big)));
    expect(await code(byBytes.r.fetchVerified(byBytes.entries[0] ?? ({} as never)))).toBe(
      "E_TOOLS_FETCH",
    );
  });
  it("aborts a gzip that unpacks past 128 MiB", async () => {
    const bomb = gzipSync(new Uint8Array(129 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(32 * 1024 * 1024);
    const { r, entries } = await toolsRelease(bomb);
    expect(await code(r.fetchVerified(entries[0] ?? ({} as never)))).toBe("E_TOOLS_FORMAT");
  });
  it("rejects data that is not gzip, and a tar that is cut short", async () => {
    const notGzip = await toolsRelease(new TextEncoder().encode("this is not gzip data at all"));
    expect(await code(notGzip.r.fetchVerified(notGzip.entries[0] ?? ({} as never)))).toBe(
      "E_TOOLS_FORMAT",
    );
    const tar = makeTar([{ name: TOOL_PATH, data: TOOL }]);
    const cut = await toolsRelease(gzipSync(tar.subarray(0, 512 + 5)));
    expect(await code(cut.r.fetchVerified(cut.entries[0] ?? ({} as never)))).toBe("E_TOOLS_FORMAT");
  });
  it("still rejects an entry that is not in the manifest, without fetching the bundle", async () => {
    const { r, entries, urls } = await toolsRelease(good());
    const entry = entries[0] ?? ({} as never);
    expect(await code(r.fetchVerified({ ...entry, sha256: "1".repeat(64) }))).toBe(
      "E_MANIFEST_ENTRY",
    );
    expect(urls.some((u) => u.endsWith(".tar.gz"))).toBe(false);
  });
});

describe("the verified brand", () => {
  it("cannot be constructed outside the module", () => {
    const entry = {
      path: "a",
      size: 1,
      sha256: "0".repeat(64),
      kind: "esp-ota",
      board: null,
      role: null,
    };
    expect(() => new VerifiedImage(Symbol("guess"), entry, new Uint8Array(1))).toThrow();
    expect(
      () => new VerifiedImage(Symbol.for("mint a verified image"), entry, new Uint8Array(1)),
    ).toThrow();
  });
  it("is not satisfied by a look-alike object or a copy with other bytes", async () => {
    serveSigned(manifest());
    const r = await loadRelease(TAG);
    const entry = r.manifest.files[0];
    if (!entry) throw new Error("no entry");
    const real = await r.fetchVerified(entry);
    // @ts-expect-error a plain object is not a VerifiedImage
    const forged: ImageSource = { verified: true, entry, bytes: new Uint8Array(2) };
    expect(() => assertVerified(forged)).toThrow(ManifestError);
    expect(VerifiedImage.is(forged)).toBe(false);
    const copy: ImageSource = {
      verified: true,
      entry: real.entry,
      bytes: new Uint8Array(2),
    } as unknown as ImageSource;
    expect(() => assertVerified(copy)).toThrow(ManifestError);
    expect(VerifiedImage.is(real)).toBe(true);
  });
  it("makes a local file only with an explicit acknowledgement", () => {
    const img = localImage("my.bin", new Uint8Array(1), true);
    expect(img).toMatchObject({ verified: false, acknowledged: true, name: "my.bin" });
    // @ts-expect-error the acknowledgement must be literally true
    expect(() => localImage("my.bin", new Uint8Array(1), false)).toThrow();
    expect(() => assertVerified(img)).toThrow(ManifestError);
  });
});
