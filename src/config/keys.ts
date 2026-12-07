// scripts/fetch-firmware.mjs reads these constants from this file with a regex, so keep each one a
// plain string literal (or array of string literals) in this form.

/** Ed25519 public keys (64 lowercase hex each) that may sign release manifests. Rotate by editing the set. */
export const MANIFEST_PUBKEYS_HEX: readonly string[] = [
  "54b12e8c14d82997f26a8c35c94bd6c57cc750ff5cb7bbfaa840d9806cfd3586",
];

/** Ed25519 public key (64 lowercase hex) of the OTA signing key; manifest.otaKey must equal it. */
export const OTA_PUBKEY_HEX = "80bd50455e15ca6f0ffb1e8b6d7c5d74fca7d6483f5978bfc2cd1b7990416ab2";

/** The unset value. fetch-firmware refuses to build with it (unless --allow-placeholder). */
export const KEY_PLACEHOLDER = "0000000000000000000000000000000000000000000000000000000000000000";
