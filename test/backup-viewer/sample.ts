// A small backup payload, written the way em-sdstore's export.rs writes it.
const lines: object[] = [
  {
    type: "meta",
    format: 1,
    node: 'Ember "Base", north',
    public_key: "ab".repeat(32),
    firmware: "1.2.3",
    created: 1_780_000_000,
  },
  {
    type: "contact",
    public_key: "ab0102030405" + "00".repeat(26),
    name: "Zoë =SUM(1)",
    kind: 1,
    flags: 0,
    sync_since: 0,
    out_path_len: 2,
    last_advert: 1_779_000_000,
    out_path: "00".repeat(64),
    lastmod: 5,
    lat: 52_370_216,
    lon: -4_895_168,
  },
  { type: "channel", idx: 0, name: "Public", secret: "11".repeat(32) },
  { type: "channel", idx: 1, name: "Hikers, \u{1F97E}", secret: "22".repeat(32) },
  {
    type: "message",
    uid: "18446744073709551615",
    time: 1_779_500_000,
    conv: "dm:ab0102030405",
    direction: "out",
    sender: "me",
    text: 'line one\nline "two", with a comma \u{1F525}',
    delivery: "sent",
    route: "direct",
    snr: -3.25,
    flood: false,
  },
  {
    type: "message",
    uid: "2",
    time: 1_779_500_100,
    conv: "channel:1",
    direction: "in",
    sender: "Zoë",
    text: "-2 degrees",
    delivery: "none",
    route: 3,
    snr: 5.5,
    flood: true,
  },
  { type: "delivery", uid: "18446744073709551615", time: 1_779_500_050, delivery: "delivered" },
  { type: "read", uid: "2", time: 1_779_500_200, conv: "channel:1" },
  { type: "future-thing", x: 1 },
];

export const IDENTITY_LINE = { type: "identity", private_key: "cd".repeat(64) };

export function sampleJsonl(withIdentity = false): Uint8Array {
  const all = withIdentity ? [lines[0], IDENTITY_LINE, ...lines.slice(1)] : lines;
  return new TextEncoder().encode(all.map((l) => JSON.stringify(l)).join("\n") + "\n");
}
