// Which commands carry or print a secret, and how it is hidden. The names are those of the
// firmware's own list (embermesh src/cli_console.rs, `is_secret_entry`), plus the bridge secret.

export const MASK = "********";

const KEYS =
  "(?:guest\\.password|ro\\.password|prv\\.key|wifi\\.(?:pwd|psk)|(?:uplink\\.)?mqtt\\d*\\.password|uplink\\.wifi\\.psk|bridge\\.secret)";
/** Spaces, prompt signs and a request tag (`a7|`) that may stand before a command. */
const LEAD = "^[\\s>$#]*(?:..\\|)?\\s*";

const PASSWORD = new RegExp(`(${LEAD}password )(.+)$`);
// Anywhere in the line, as an echo can follow other text; not in the hint "(set wifi.pwd too, ...".
const SET_KEY = new RegExp(`((?<!\\()\\bset ${KEYS} )(.+)$`);
// An older firmware that does not know a setting repeats it with its value.
const UNKNOWN_KEY = new RegExp(`(unknown config: ${KEYS} )(.+)$`);
const PASSWORD_NOW = /(password now: )(.+)$/;
const OTA_KEY = /(WPA2 key )([^\s)]+)/;
/** A private key: 64 bytes in hex. */
const PRIVATE_KEY = /(^|[^0-9a-fA-F])([0-9a-fA-F]{128})(?![0-9a-fA-F])/;

const PATTERNS = [PASSWORD, SET_KEY, UNKNOWN_KEY, PASSWORD_NOW, OTA_KEY, PRIVATE_KEY];

/** Below this length a known secret is not looked for everywhere: it would match ordinary text. */
const MIN_KNOWN = 4;

/** `text` with every secret replaced: those the patterns find, and those in `known`. */
export function maskText(text: string, known: Iterable<string> = []): string {
  let out = text;
  for (const p of PATTERNS) out = out.replace(p, `$1${MASK}`);
  for (const s of known) if (s.length >= MIN_KNOWN) out = out.replaceAll(s, MASK);
  return out;
}

/** The secret typed in a command, or null. */
export function secretIn(command: string): string | null {
  return (PASSWORD.exec(command) ?? SET_KEY.exec(command))?.[2] ?? null;
}

export interface Weight {
  /** What the person is told before a second Enter sends it. */
  warning: string;
  /** The reply shows a secret. */
  reveals: boolean;
}

// The firmware matches most commands by their start (`get prv.keyx` prints the key too), so these
// do as well. `erase` is matched whole there; here its start is enough to ask.
const WEIGHTY: readonly (readonly [string, string, boolean])[] = [
  ["erase", "This wipes the node: identity, contacts and settings.", false],
  ["get prv\\.key", "This shows the private key on screen.", true],
  [
    "set prv\\.key",
    "This replaces the node's identity. Without a backup the old one is lost.",
    false,
  ],
  [
    "get (?:guest\\.password|ro\\.password|wifi\\.pwd|bridge\\.secret)",
    "This shows a password on screen.",
    true,
  ],
  [
    "start ota",
    "This starts an update over the air. Most nodes restart for it, and it can show a hotspot key.",
    true,
  ],
  ["start dfu", "This stops the node and leaves it in its bootloader.", false],
  ["(?:poweroff|shutdown)", "This turns the node off. Some boards need a button to wake.", false],
  ["set wifi\\.clear", "This clears the WiFi network and its password.", false],
];
const WEIGHTY_RE = WEIGHTY.map(
  ([start, warning, reveals]) =>
    [new RegExp(`^\\s*(?:..\\|)?\\s*${start}`), { warning, reveals }] as const,
);

/** Whether a command needs a second Enter, and why. */
export function weightOf(command: string): Weight | null {
  return WEIGHTY_RE.find(([re]) => re.test(command))?.[1] ?? null;
}
