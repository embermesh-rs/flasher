// QA attacks on the tools bundle path (G6): loadRelease().fetchVerified for tools/ entries.
import { generateKeyPairSync, createHash, sign } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { makeTar } from "../../scripts/lib/tar.mjs";
import { loadEm } from "../../test/load-em";

const cfg = vi.hoisted(() => ({ keys: [] as string[], ota: "" }));
vi.mock("../config/keys", () => ({
  get MANIFEST_PUBKEYS_HEX() {
    return cfg.keys;
  },
  get OTA_PUBKEY_HEX() {
    return cfg.ota;
  },
  KEY_PLACEHOLDER: "0".repeat(64),
}));
import { loadRelease, ManifestError } from "./manifest";

const kp = generateKeyPairSync("ed25519");
const x = kp.publicKey.export({ format: "jwk" }).x ?? "";
const TAG = "v1.2.3.4";
const OTA = "ab".repeat(32);
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const sha = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const TOOL = enc("wipe uf2 bytes");
const P = "tools/xiao_nrf52840_wipe.uf2";

async function release(
  bundle: Uint8Array | (() => Response),
  size = TOOL.length,
  hash = sha(TOOL),
) {
  const text = JSON.stringify({
    format: 1,
    tag: TAG,
    version: "1.2.3",
    prerelease: false,
    commit: "c".repeat(40),
    created: "2026-12-07T10:00:00Z",
    otaKey: OTA,
    files: [{ path: P, size, sha256: hash, kind: "wipe-uf2", board: "xiao-nrf52840", role: null }],
  });
  const sig =
    sign(
      null,
      Buffer.concat([Buffer.from("EMBERMESH-MANIFEST-1\0"), Buffer.from(text)]),
      kp.privateKey,
    ).toString("hex") + "\n";
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const r = (b: BodyInit | null, s = 200): Promise<Response> =>
      Promise.resolve(new Response(b, { status: s }));
    if (url === `/firmware/${TAG}/manifest.json`) return r(text);
    if (url === `/firmware/${TAG}/manifest.json.sig`) return r(sig);
    if (url === `/firmware/${TAG}/embermesh-tools-${TAG}.tar.gz`) {
      const sg = init?.signal;
      if (sg)
        return new Promise<Response>((res, rej) => {
          const go = (): void => {
            res(new Response(typeof bundle === "function" ? bundle().body : bundle.slice()));
          };
          const stop = (): void => {
            rej(new DOMException("aborted", "AbortError"));
          };
          if (sg.aborted) stop();
          else {
            sg.addEventListener("abort", stop);
            setTimeout(go, 20);
          }
        });
    }
    if (url === `/firmware/${TAG}/embermesh-tools-${TAG}.tar.gz`)
      return Promise.resolve(
        typeof bundle === "function" ? bundle() : new Response(bundle.slice()),
      );
    return r("no", 404);
  });
  const rel = await loadRelease(TAG);
  const entry = rel.manifest.files[0];
  if (!entry) throw new Error("no entry");
  return { rel, entry };
}
async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ManifestError) return e.code;
    return `other:${String(e)}`;
  }
  return "none";
}
const gz = (
  name: string,
  data: Uint8Array,
  extra: Partial<{ type: string; prefix: string }> = {},
) => gzipSync(makeTar([{ name, data, ...extra }]));

beforeAll(loadEm);
beforeEach(() => {
  cfg.keys = [x ? Buffer.from(x, "base64url").toString("hex") : ""];
  cfg.ota = OTA;
});
afterEach(() => vi.unstubAllGlobals());

describe("QA tools bundle", () => {
  it("accepts a bundle written by the system tar (gnu and pax formats), names as tools/<file>", async () => {
    for (const fmt of ["gnu", "pax", "ustar"]) {
      const d = mkdtempSync(path.join(tmpdir(), "qa-tar-"));
      mkdirSync(path.join(d, "src/tools"), { recursive: true });
      writeFileSync(path.join(d, "src/tools/xiao_nrf52840_wipe.uf2"), TOOL);
      const out = path.join(d, "b.tar.gz");
      execFileSync("tar", [
        "--sort=name",
        `--format=${fmt}`,
        "-C",
        path.join(d, "src"),
        "-czf",
        out,
        "tools/xiao_nrf52840_wipe.uf2",
      ]);
      const { rel, entry } = await release(readFileSync(out));
      expect((await rel.fetchVerified(entry)).bytes).toEqual(TOOL);
    }
  });
  it("tampered member (same size) is E_FILE_HASH", async () => {
    const { rel, entry } = await release(gz(P, enc("WIPE uf2 bytes")));
    expect(await code(rel.fetchVerified(entry))).toBe("E_FILE_HASH");
  });
  it("truncated member and truncated gzip are E_TOOLS_FORMAT", async () => {
    const full = gzipSync(makeTar([{ name: P, data: TOOL }]));
    const { rel, entry } = await release(full.subarray(0, full.length - 10));
    expect(await code(rel.fetchVerified(entry))).toBe("E_TOOLS_FORMAT");
    const tar = makeTar([{ name: P, data: new Uint8Array(2000).fill(1) }]);
    const r2 = await release(
      gzipSync(tar.subarray(0, 700)),
      2000,
      sha(new Uint8Array(2000).fill(1)),
    );
    expect(await code(r2.rel.fetchVerified(r2.entry))).toBe("E_TOOLS_FORMAT");
  });
  it("oversized tar size field (8 GiB) does not allocate or hang: E_TOOLS_FORMAT", async () => {
    const tar = Buffer.from(makeTar([{ name: P, data: TOOL }]));
    tar.write("77777777777\0", 124);
    const { rel, entry } = await release(gzipSync(tar));
    expect(await code(rel.fetchVerified(entry))).toBe("E_TOOLS_FORMAT");
  });
  it("garbage size fields (negative, hex, base-256, empty) are E_TOOLS_FORMAT", async () => {
    for (const f of [
      "-0000000001\0",
      "0x0000000f\0\0\0",
      "\x80\0\0\0\0\0\0\0\0\0\0\x10",
      "\0\0\0\0\0\0\0\0\0\0\0\0",
    ]) {
      const tar = Buffer.from(makeTar([{ name: P, data: TOOL }]));
      tar.fill(0, 124, 136);
      tar.write(f, 124, "latin1");
      const { rel, entry } = await release(gzipSync(tar));
      expect(await code(rel.fetchVerified(entry)), JSON.stringify(f)).toBe("E_TOOLS_FORMAT");
    }
  });
  it("path confusion: ./ prefix, absolute, .. and case variants never satisfy tools/<file>", async () => {
    for (const n of [
      "./" + P,
      "/" + P,
      "tools/../" + P,
      "TOOLS/xiao_nrf52840_wipe.uf2",
      P + "\\",
      "tools//xiao_nrf52840_wipe.uf2",
    ]) {
      const { rel, entry } = await release(gz(n, TOOL));
      expect(await code(rel.fetchVerified(entry)), n).toBe("E_TOOLS_FORMAT");
    }
  });
  it("a prefix field that splits the legit name is accepted only for ustar magic", async () => {
    const ok = await release(gz("xiao_nrf52840_wipe.uf2", TOOL, { prefix: "tools" }));
    expect(await code(ok.rel.fetchVerified(ok.entry))).toBe("none");
  });
  it("a pax/GNU long-name extension header carrying the name is not taken for the file", async () => {
    for (const type of ["x", "g", "L", "K", "5", "1", "2"]) {
      const { rel, entry } = await release(gz(P, TOOL, { type }));
      expect(await code(rel.fetchVerified(entry)), type).toBe("E_TOOLS_FORMAT");
    }
  });
  it("first of two same-named members decides: tampered first, good second is refused", async () => {
    const tar = makeTar([
      { name: P, data: enc("EVIL") },
      { name: P, data: TOOL },
    ]);
    const { rel, entry } = await release(gzipSync(tar));
    expect(await code(rel.fetchVerified(entry))).toBe("E_FILE_SIZE");
  });
  it("more than 256 members before the file: clear E_TOOLS_FORMAT", async () => {
    const many = Array.from({ length: 300 }, (_, i) => ({
      name: `tools/f${String(i)}`,
      data: enc("x"),
    }));
    const { rel, entry } = await release(gzipSync(makeTar([...many, { name: P, data: TOOL }])));
    expect(await code(rel.fetchVerified(entry))).toBe("E_TOOLS_FORMAT");
  });
  it("gzip with trailing garbage, concatenated members, or empty body", async () => {
    const good = gz(P, TOOL);
    const a = await release(Buffer.concat([good, Buffer.from("junkjunk")]));
    const c1 = await code(a.rel.fetchVerified(a.entry));
    expect(["E_TOOLS_FORMAT", "none"]).toContain(c1);
    const b = await release(new Uint8Array(0));
    expect(await code(b.rel.fetchVerified(b.entry))).toBe("E_TOOLS_FORMAT");
    const c = await release(new Uint8Array([0x1f, 0x8b, 0x08]));
    expect(await code(c.rel.fetchVerified(c.entry))).toBe("E_TOOLS_FORMAT");
  });
  it("a caller that aborts must not fail an unrelated concurrent caller sharing the bundle download", async () => {
    let n = 0;
    const { rel, entry } = await release(() => {
      n++;
      return new Response(gz(P, TOOL));
    });
    const ac = new AbortController();
    // first caller starts the shared download with its signal, then aborts
    const first = rel.fetchVerified(entry, ac.signal);
    const second = rel.fetchVerified(entry);
    ac.abort();
    await first.catch(() => undefined);
    expect(await code(second)).toBe("none");
    expect(n).toBeGreaterThan(0);
  });
});
