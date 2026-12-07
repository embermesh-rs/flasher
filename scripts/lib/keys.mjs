import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PLACEHOLDER_PUBKEY } from "./release.mjs";

/**
 * Reads the pinned keys out of src/config/keys.ts.
 * @param {string} root repo root
 * @returns {Promise<{ pubkeysHex: string[], otaKeyHex: string }>}
 */
export async function readPinnedKeys(root) {
  const text = await readFile(path.join(root, "src/config/keys.ts"), "utf8");
  const set = /MANIFEST_PUBKEYS_HEX[^=]*=\s*\[([^\]]*)\]/.exec(text);
  const ota = /OTA_PUBKEY_HEX[^=]*=\s*"([0-9a-f]{64})"/.exec(text);
  if (set?.[1] === undefined || ota?.[1] === undefined) {
    throw new Error("cannot read pinned keys from src/config/keys.ts");
  }
  const pubkeysHex = [...set[1].matchAll(/"([0-9a-f]{64})"/g)].map((m) => m[1] ?? "");
  if (pubkeysHex.length === 0) {
    throw new Error("MANIFEST_PUBKEYS_HEX is empty");
  }
  return { pubkeysHex, otaKeyHex: ota[1] };
}

/**
 * Refuses the placeholder keys at build time.
 * @param {{ pubkeysHex: string[], otaKeyHex: string }} keys
 * @param {boolean} allowPlaceholder
 */
export function assertKeysPinned(keys, allowPlaceholder) {
  if (allowPlaceholder) return;
  if (keys.pubkeysHex.includes(PLACEHOLDER_PUBKEY) || keys.otaKeyHex === PLACEHOLDER_PUBKEY) {
    throw new Error(
      "src/config/keys.ts still has the placeholder key; pin the real keys (tests: --allow-placeholder)",
    );
  }
}

/**
 * True in CI or inside a container build, where key overrides must never be used.
 * The Dockerfile sets EMBERMESH_DOCKER_BUILD=1; /.dockerenv covers a plain container.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function inLockedDownEnv(env = process.env) {
  const ci = env["CI"];
  return (
    (ci !== undefined && ci !== "" && ci !== "0" && ci.toLowerCase() !== "false") ||
    env["EMBERMESH_DOCKER_BUILD"] === "1" ||
    existsSync("/.dockerenv")
  );
}

/**
 * The keys a script verifies against: the ones pinned in src/config/keys.ts, unless the test-only
 * override flags are given. The override is refused in CI and in Docker builds. The key actually
 * used is always logged, so a build log records it.
 * @param {string} root
 * @param {Record<string, string | boolean | undefined>} flags parsed CLI values
 * @param {string} who script name for log lines
 * @param {{ env?: NodeJS.ProcessEnv, log?: (s: string) => void }} [o]
 * @returns {Promise<{ pubkeysHex: string[], otaKeyHex: string }>}
 */
export async function resolveKeys(root, flags, who, o = {}) {
  const log =
    o.log ??
    ((/** @type {string} */ s) => {
      console.log(s);
    });
  const allow = flags["allow-placeholder"] === true;
  const pub = flags["pubkey-hex"];
  const ota = flags["ota-key-hex"];
  const overriding = allow || pub !== undefined || ota !== undefined;
  if (overriding && inLockedDownEnv(o.env)) {
    throw new Error(
      "--allow-placeholder/--pubkey-hex/--ota-key-hex are for local tests only; refused in CI and Docker builds",
    );
  }
  let keys = await readPinnedKeys(root);
  if (!overriding) {
    assertKeysPinned(keys, false);
    log(`${who}: verifying against the keys pinned in src/config/keys.ts`);
  } else {
    if ((pub === undefined) !== (ota === undefined)) {
      throw new Error("--pubkey-hex and --ota-key-hex must be given together");
    }
    if (typeof pub === "string" && typeof ota === "string") {
      if (!allow) throw new Error("--pubkey-hex/--ota-key-hex need --allow-placeholder");
      keys = { pubkeysHex: pub.split(","), otaKeyHex: ota };
      log(`${who}: WARNING verifying against OVERRIDE keys from the command line (test only)`);
    } else {
      log(`${who}: WARNING placeholder check disabled (test only)`);
    }
  }
  log(`${who}: manifest key(s): ${keys.pubkeysHex.join(", ")}`);
  log(`${who}: OTA key: ${keys.otaKeyHex}`);
  return keys;
}
