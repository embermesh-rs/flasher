// Which commands carry or print a secret, and how it is hidden. The names are those of the
// firmware's own list (embermesh src/cli_console.rs, `is_secret_entry`), plus the bridge secret and
// a few that do not exist but that people type.
//
// Lines come in without terminal sequences, see `stripAnsi` in lines.ts.

export const MASK = "********";

/** The dot in the name of a setting, or the space that some people type for it. */
const DOT = "(?:\\.|\\s+)";
const KEYS = `(?:(?:(?:guest|ro|admin)${DOT})?password|prv${DOT}key|wifi${DOT}(?:pwd|psk)|(?:uplink${DOT})?mqtt\\d*${DOT}password|uplink${DOT}wifi${DOT}psk|bridge${DOT}secret|pin)`;
/**
 * Spaces, prompt signs and a request tag (`a7|`) that may stand before a command. The firmware
 * counts the tag in bytes, so one accented letter fills it (`take_tag` in src/cli/roles.rs).
 */
const LEAD = "^[\\s>$#]*(?:[^|]{1,2}\\|\\s*)?";

// The value goes to the end of the line, whatever is in it, so one match hides all that follows.
const PASSWORD = new RegExp(`(${LEAD}password\\s+)(\\S.*)$`, "is");
// Anywhere in the line, as an echo can follow other text; not in the hint "(set wifi.pwd too, ...".
const SET_KEY = new RegExp(`((?<!\\()\\bset\\s+${KEYS}\\s+)(\\S.*)$`, "is");
// An older firmware that does not know a setting repeats it with its value.
const UNKNOWN_KEY = new RegExp(`(unknown config:\\s+${KEYS}\\s+)(\\S.*)$`, "is");
const PASSWORD_NOW = /(password now:\s*)(\S.*)$/is;
const OTA_KEY = /(WPA2 key\s+)([^\s)]+)/gi;
/** A private key: 64 bytes in hex. */
const PRIVATE_KEY = /()(?<![0-9a-f])([0-9a-f]{128})(?![0-9a-f])/gi;

const PATTERNS = [PASSWORD, SET_KEY, UNKNOWN_KEY, PASSWORD_NOW, OTA_KEY, PRIVATE_KEY];

/** A known secret shorter than this is only hidden as a word of its own, not inside other words. */
const MIN_KNOWN = 4;
const WORD = /[\p{L}\p{N}]/u;

function maskWord(text: string, word: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const at = text.indexOf(word, from);
    if (at === -1) return out + text.slice(from);
    const end = at + word.length;
    const inside = WORD.test(text.charAt(at - 1)) || WORD.test(text.charAt(end));
    out += text.slice(from, at) + (inside ? word : MASK);
    from = end;
  }
}

/** `text` with every secret replaced: those the patterns find, and those in `known`. */
export function maskText(text: string, known: Iterable<string> = []): string {
  let out = text;
  for (const p of PATTERNS) out = out.replace(p, `$1${MASK}`);
  // The longest first: a shorter one inside it would leave the rest of it readable.
  for (const s of [...known].sort((a, b) => b.length - a.length)) {
    if (s.length >= MIN_KNOWN) out = out.replaceAll(s, MASK);
    else if (s.trim() !== "") out = maskWord(out, s);
  }
  return out;
}

const LEAD_RE = new RegExp(LEAD, "s");
/** Words that look like the name of a secret, also when it is misspelt. */
const LOOKS_SECRET = /pas+|pw|psk|prv|priv|secret|pin$/i;

/** The first part of a setting's name, when a space was typed for the dot: `set guest password`. */
const NAME_START = /^(?:(?:guest|ro|admin|wifi|mqtt\d*|uplink|bridge|prv)(?:\.|$))+$/i;

/** What stands after a word that looks like a password setting: `set gest.pasword abc`. */
function looseSecret(command: string): string | null {
  let at = LEAD_RE.exec(command)?.[0].length ?? 0;
  let isSet = false;
  for (let i = 0; ; i++) {
    const [, word = "", gap = ""] = /^(\S*)(\s*)/.exec(command.slice(at)) ?? [];
    if (word === "") return null;
    if (i === 0) {
      // Asking for a setting holds no secret.
      if (/^get$/i.test(word)) return null;
      isSet = /^set$/i.test(word);
    }
    const found = LOOKS_SECRET.exec(word.replace(/[=:].*$/s, ""));
    if (found !== null) {
      const sign = word.search(/[=:]/);
      const rest = command.slice(at + (sign === -1 ? word.length : sign + 1)).trimStart();
      return rest === "" ? null : rest;
    }
    // From the third word on this is a value, unless the name of the setting still goes on.
    if (i > 0 && !(isSet && NAME_START.test(word))) return null;
    at += word.length + gap.length;
  }
}

/** The secret typed in a command, up to its end, or null. A misspelt command counts too. */
export function secretIn(command: string): string | null {
  return (PASSWORD.exec(command) ?? SET_KEY.exec(command))?.[2] ?? looseSecret(command);
}

/** A command as it may be shown. Stricter than `maskText`, which must leave ordinary lines alone. */
export function maskCommand(command: string): string {
  const secret = secretIn(command);
  return maskText(secret === null ? command : command.slice(0, -secret.length) + MASK);
}

export interface Weight {
  /** What the person is told before a second Enter sends it. */
  warning: string;
  /** The reply shows a secret. */
  reveals: boolean;
}

const REGIONS = "This changes the region tree, which decides what this node forwards.";

// The firmware matches most commands by their start (`get prv.keyx` prints the key too), so these
// do as well. `erase` is matched whole there; here its start is enough to ask.
const WEIGHTY: readonly (readonly [start: string, warning: string, reveals?: boolean])[] = [
  ["erase", "This wipes the node: identity, contacts and settings."],
  ["get prv\\.key", "This shows the private key on screen.", true],
  ["set prv\\.key", "This replaces the node's identity. Without a backup the old one is lost."],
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
  ["start dfu", "This stops the node and leaves it in its bootloader."],
  ["(?:poweroff|shutdown)", "This turns the node off. Some boards need a button to wake."],
  ["clkreboot", "This sets the clock back to May 2024 and restarts the node."],
  ["set wifi\\.clear", "This clears the WiFi network and its password."],
  [
    "set wifi\\.keyexport (?:1|on)",
    "Anyone who can reach this node over WiFi can then copy its private key.",
  ],
  ["setperm", "This changes who may control this node over the mesh."],
  ["set mqtt\\.ca begin", "This removes the broker's certificate and waits for a new one."],
  ["set mqtt\\.ca clear", "This removes the broker's certificate."],
  [
    "set guest\\.password\\s*$",
    "This removes the guest password. A repeater then lets anyone log in as a guest.",
  ],
  ["set ota\\.ap open", "The update hotspot then has no password: anyone near it can join."],
  ["log erase", "This erases the packet log."],
  ["region (?:remove|load)", REGIONS],
  // Not `region default`, which is another command.
  ["region def(?![a-z])", REGIONS],
  ["filter clear", "This forgets every dead pair and counter of the request filter."],
  ["neighbor\\.remove", "This removes a node from the list of neighbors."],
  ["set crypto reset", "This empties the encryption policy: every contact is back to legacy."],
];
const WEIGHTY_RE = WEIGHTY.map(
  ([start, warning, reveals = false]) =>
    [new RegExp(LEAD + start.replaceAll(" ", "\\s+"), "is"), { warning, reveals }] as const,
);

/** Whether a command needs a second Enter, and why. */
export function weightOf(command: string): Weight | null {
  return WEIGHTY_RE.find(([re]) => re.test(command))?.[1] ?? null;
}

/** Commands that only read, so that the settings the form shows stay true after them. */
const READS = new RegExp(
  `${LEAD}(?:get |ver|board|clock$|power$|stats-|neighbors|filter(?: rate)?$|help)`,
);
export function onlyReads(command: string): boolean {
  return READS.test(command);
}
