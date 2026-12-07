// Mutable stand-in for src/config/keys.ts, installed with vi.mock in each test file that needs it.
export const cfg = { keys: [] as string[], ota: "ab".repeat(32) };
export const mock = {
  get MANIFEST_PUBKEYS_HEX(): string[] {
    return cfg.keys;
  },
  get OTA_PUBKEY_HEX(): string {
    return cfg.ota;
  },
  KEY_PLACEHOLDER: "0".repeat(64),
};
