// Make real VerifiedImage instances by running a signed manifest through loadRelease.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { vi } from "vitest";
import { tarGzOf } from "../../scripts/lib/tar.mjs";
import { loadRelease, type VerifiedImage } from "../../src/catalog/manifest";
import { cfg } from "./keys-mock";

export interface Spec {
  path: string;
  bytes: Uint8Array;
  kind: string;
  board: string | null;
  role: string | null;
  /** More fields of the manifest entry (dfu, maintProtocol, bootloader). */
  extra?: Record<string, unknown>;
}

export async function verified(specs: Spec[]): Promise<VerifiedImage[]> {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const x = publicKey.export({ format: "jwk" }).x;
  if (x === undefined) throw new Error("no key");
  cfg.keys = [Buffer.from(x, "base64url").toString("hex")];
  const tag = "v1.0.0";
  const text = JSON.stringify({
    format: 1,
    tag,
    version: "1.0.0",
    prerelease: false,
    commit: "c".repeat(40),
    created: "2026-12-07T10:00:00Z",
    otaKey: cfg.ota,
    files: specs.map((s) => ({
      path: s.path,
      size: s.bytes.length,
      sha256: createHash("sha256").update(s.bytes).digest("hex"),
      kind: s.kind,
      board: s.board,
      role: s.role,
      ...s.extra,
    })),
  });
  const sig = sign(
    null,
    Buffer.concat([Buffer.from("EMBERMESH-MANIFEST-1\0"), Buffer.from(text)]),
    privateKey,
  ).toString("hex");
  // tools/ files are served inside the tools bundle, as the release publishes them.
  const toolsBundle = tarGzOf(
    Object.fromEntries(
      specs.filter((s) => s.path.startsWith("tools/")).map((s) => [s.path, s.bytes]),
    ),
  );
  vi.stubGlobal("fetch", (url: string): Promise<Response> => {
    const reply = (b: BodyInit | null, status = 200): Promise<Response> =>
      Promise.resolve(new Response(b, { status }));
    if (url === `/firmware/${tag}/manifest.json`) return reply(text);
    if (url === `/firmware/${tag}/manifest.json.sig`) return reply(sig);
    if (url === `/firmware/${tag}/embermesh-tools-${tag}.tar.gz`)
      return reply(new Uint8Array(toolsBundle));
    const hit = specs.find(
      (s) => !s.path.startsWith("tools/") && url === `/firmware/${tag}/${s.path}`,
    );
    return hit ? reply(hit.bytes.slice()) : reply("no", 404);
  });
  const rel = await loadRelease(tag);
  const out: VerifiedImage[] = [];
  for (const s of specs) {
    const entry = rel.manifest.files.find((f) => f.path === s.path);
    if (entry === undefined) throw new Error("entry missing");
    out.push(await rel.fetchVerified(entry));
  }
  return out;
}
