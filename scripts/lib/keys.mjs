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
