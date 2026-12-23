// The settings the form knows: how each one is read, checked and written. No DOM here.
//
// Every command, range and reply was taken from the firmware (embermesh src/cli/common.rs and
// src/cli/roles.rs). The node's own refusal always has the last word: a check here only saves a
// round trip.
import { byteLength, lineProblem, visible } from "./lines";

export type FormRole = "repeater" | "companion";

export function isFormRole(role: string | null): role is FormRole {
  return role === "repeater" || role === "companion";
}

/** Longest command line per role, in bytes (embermesh src/cli_console.rs: 256 and 128, less one). */
export function lineLimit(role: string | null): number {
  return role === "companion" ? 127 : 255;
}

/** What a check may look at besides the value itself. */
export interface CheckContext {
  role: FormRole;
  /** The board's highest transmit power, once the node has named it in a refusal. */
  txMax: number | null;
  /** The new passwords typed so far: the node wants them to differ. */
  passwords: Readonly<Partial<Record<FieldId, string>>>;
}

export interface Field {
  id: FieldId;
  /** The name shown in the review and, with "New" in front for a secret, in the form. */
  label: string;
  note: string;
  roles: readonly FormRole[];
  get: string | null;
  set(value: string): string;
  /** The value in a `get` reply, or null when the reply is not one. */
  parse(reply: string): string | null;
  /** The form in which values are compared and sent. */
  clean(typed: string): string;
  /** What is wrong with a clean value, or "". */
  check(value: string, c: CheckContext): string;
  /** Whether the node accepted the value. */
  accepted(reply: string, value: string): boolean;
  options?: readonly (readonly [value: string, text: string])[];
  secret?: boolean;
  /** The roles that only use a new value after a restart. */
  restart?: readonly FormRole[];
  /** Not kept in a template: personal, or tied to one board. */
  local?: boolean;
  /** Takes the whole row. */
  wide?: boolean;
}

export type FieldId =
  | "name"
  | "lat"
  | "lon"
  | "owner"
  | "tz"
  | "radio"
  | "tx"
  | "hash"
  | "guest"
  | "ro"
  | "pass"
  | "repeat"
  | "floodMax"
  | "loop"
  | "floodAdvert"
  | "nearAdvert"
  | "advertLoc"
  | "filter"
  | "rate"
  | "twin"
  | "gap"
  | "floodRate"
  | "leds"
  | "wifiOn"
  | "ssid"
  | "wifiPw";

const BOTH: readonly FormRole[] = ["repeater", "companion"];
const REPEATER: readonly FormRole[] = ["repeater"];
const COMPANION: readonly FormRole[] = ["companion"];
const ON_OFF = [
  ["on", "On"],
  ["off", "Off"],
] as const;

/** A `get` reply's value: `> value`. Null for `??: key`, `Unknown command` and other errors. */
function value(reply: string): string | null {
  const m = /^> ?(.*)$/.exec(reply);
  return m?.[1] ?? null;
}

const isOk = (reply: string): boolean => /^OK\b/.test(reply);
const trim = (s: string): string => s.trim();
const same = (s: string): string => s;

function number(text: string): number | null {
  return /^-?\d{1,6}(?:\.\d+)?$/.test(text) ? Number(text) : null;
}

/** Degrees as the node keeps and prints them: 6 decimals, about 10 cm. */
function degreesText(text: string): string {
  const n = number(text.trim());
  return n === null ? text.trim() : String(Number(n.toFixed(6)) + 0);
}

/** A number without the zeros a reply pads it with: `39.739200` is 39.7392. */
function plainNumber(text: string): string {
  const n = number(text.trim());
  // Adding 0 turns -0 into 0.
  return n === null ? text.trim() : String(n + 0);
}

function whole(lo: number, hi: number, message: string) {
  return (v: string): string =>
    /^-?\d{1,6}$/.test(v) && Number(v) >= lo && Number(v) <= hi ? "" : message;
}

function atMost(max: number, what: string, v: string): string {
  if (byteLength(v) <= max) return "";
  return `${what} At most ${String(max)} characters. Accented letters and emoji count as more than one.`;
}

/** A companion's console takes plain ASCII only and drops the rest without a word (usb_demux.rs). */
function asciiOnly(v: string, c: CheckContext): string {
  return c.role === "companion" && /[^\x20-\x7e]/.test(v)
    ? "Over USB a companion takes only plain letters, digits and signs. Set this in the phone app."
    : "";
}

const PASSWORD_IDS: readonly FieldId[] = ["guest", "ro", "pass"];

/** 16 bytes with the end mark in the firmware's settings; a longer one is cut without a word. */
function checkPassword(id: FieldId) {
  return (v: string, c: CheckContext): string => {
    if (v === "") return "";
    if (v.trim() !== v) return "A password cannot start or end with a space.";
    if (id === "pass" && v === "password") return "This is the public default. Choose another one.";
    if (PASSWORD_IDS.some((o) => o !== id && c.passwords[o] === v))
      return "Each password must be different.";
    return atMost(15, "Too long.", v);
  };
}

/** The bandwidths of the firmware's radios in kHz (docs/cli.md, `set radio`). */
const BANDWIDTHS = [
  7.8, 10.4, 15.6, 20.8, 31.25, 41.7, 62.5, 125, 203, 250, 406, 500, 812, 1000,
] as const;

/**
 * More decimals in a frequency than the node shows (`radio_get` in common.rs prints 3). It would
 * transmit on a slightly different frequency than the one this page can read back.
 */
function tooFine(radio: string): boolean {
  const decimals = /^\s*\d{1,4}\.(\d+)\s*,/.exec(radio)?.[1] ?? "";
  return /[1-9]/.test(decimals.slice(3));
}

/** `910.525,62.5,7,5` in the form the node prints it, or null when it is not four such numbers. */
export function cleanRadio(text: string): string | null {
  const m =
    /^\s*(\d{1,4}(?:\.\d+)?)\s*,\s*(\d{1,4}(?:\.\d{1,3})?)\s*,\s*(\d{1,2})\s*,\s*(\d{1,2})\s*$/.exec(
      text,
    );
  if (m === null || tooFine(text)) return null;
  return `${Number(m[1]).toFixed(3)},${String(Number(m[2]))},${String(Number(m[3]))},${String(Number(m[4]))}`;
}

function checkRadio(v: string): string {
  if (v === "") return "Choose a region, or fill in the settings.";
  if (tooFine(v))
    return "The frequency can have at most 3 decimals, because the node shows no more.";
  const radio = cleanRadio(v);
  if (radio === null) return "Four values with commas, for example 910.525,62.5,7,5.";
  const [f = 0, bw = 0, sf = 0, cr = 0] = radio.split(",").map(Number);
  if (f < 150 || f > 2500) return "The frequency is 150 to 2500 MHz, as far as the radio allows.";
  if (!BANDWIDTHS.some((b) => b === bw))
    return `The bandwidth is one of ${BANDWIDTHS.join(", ")} kHz.`;
  if (sf < 5 || sf > 12) return "The spreading factor is 5 to 12.";
  if (cr < 5 || cr > 8) return "The coding rate is 5 to 8.";
  return "";
}

function degrees(max: number) {
  return (v: string): string => {
    const n = number(v);
    return n !== null && Math.abs(n) <= max
      ? ""
      : `Use degrees from -${String(max)} to ${String(max)}, with a point: 39.7392.`;
  };
}

/** `0` for off, `off` from a reply, or a number. */
function offOrNumber(reply: string): string | null {
  const v = value(reply);
  return v === "off" ? "0" : v;
}

/** The word before the first comma: `> on, 3 refused` and the replies of `filter`. */
function firstWord(reply: string): string | null {
  const v = value(reply)?.split(",")[0];
  return v === "on" || v === "off" ? v : null;
}

type Partly = Partial<Field> & Pick<Field, "id" | "label" | "note" | "roles">;

/** A setting with the usual pair `get <key>` and `set <key> <value>`. */
function setting(key: string, f: Partly): Field {
  return {
    get: `get ${key}`,
    set: (v) => `set ${key} ${v}`,
    parse: value,
    clean: trim,
    check: () => "",
    accepted: isOk,
    ...f,
  };
}

const list: readonly Field[] = [
  setting("name", {
    id: "name",
    label: "Name",
    note: "Other nodes see this name.",
    roles: BOTH,
    local: true,
    // 32 bytes with the end mark (prefs `node_name`).
    check: (v, c) => {
      if (v === "") return "Give the node a name.";
      if (/[[\]\\:,?*]/.test(v)) return "Leave out [ ] \\ : , ? and *";
      return asciiOnly(v, c) || atMost(31, "Too long.", v);
    },
  }),
  setting("lat", {
    id: "lat",
    label: "Latitude",
    note: "Degrees, for example 39.7392",
    roles: REPEATER,
    local: true,
    parse: (r) => value(r) && degreesText(value(r) ?? ""),
    clean: degreesText,
    check: degrees(90),
  }),
  setting("lon", {
    id: "lon",
    label: "Longitude",
    note: "Degrees, for example -104.9903",
    roles: REPEATER,
    local: true,
    parse: (r) => value(r) && degreesText(value(r) ?? ""),
    clean: degreesText,
    check: degrees(180),
  }),
  setting("owner.info", {
    id: "owner",
    label: "Owner info",
    note: "Optional. Anyone who asks the repeater can read it. Use | for a new line.",
    roles: REPEATER,
    local: true,
    wide: true,
    // 120 bytes with the end mark (prefs `owner_info`).
    check: (v) => atMost(119, "Too long.", v),
  }),
  setting("tz.offset", {
    id: "tz",
    label: "Time zone (hours from UTC)",
    note: "For the clock on a screen. It does not follow daylight saving time.",
    roles: COMPANION,
    parse: (r) => value(r) && plainNumber(value(r) ?? ""),
    clean: plainNumber,
    check: (v) => {
      const n = number(v);
      // Quarter hours: the clock rounds to them, and the reply shows only these exactly.
      return n !== null && n >= -12 && n <= 14 && Number.isInteger(n * 4)
        ? ""
        : "Use -12 to 14 in steps of a quarter hour, for example -7 or 5.75.";
    },
  }),
  // The passwords are sent before the radio, so a save that stops halfway does not leave a node that
  // goes on air with the public default password.
  setting("guest.password", {
    id: "guest",
    label: "Guest password",
    note: "",
    roles: REPEATER,
    secret: true,
    clean: same,
    check: checkPassword("guest"),
  }),
  setting("ro.password", {
    id: "ro",
    label: "Read-only password",
    note: "",
    roles: REPEATER,
    secret: true,
    clean: same,
    check: checkPassword("ro"),
  }),
  setting("", {
    id: "pass",
    label: "Admin password",
    note: "The node never shows it. Leave empty to keep the current one.",
    roles: REPEATER,
    secret: true,
    get: null,
    set: (v) => `password ${v}`,
    clean: same,
    check: checkPassword("pass"),
    // The reply repeats the password, cut to what the node stored.
    accepted: (r, v) => r === `password now: ${v}`,
  }),
  setting("radio", {
    id: "radio",
    label: "Region",
    note: "Ask your local mesh if you are not sure.",
    roles: BOTH,
    restart: BOTH,
    parse: (r) => cleanRadio(value(r) ?? ""),
    clean: (v) => cleanRadio(v) ?? v.trim(),
    check: checkRadio,
  }),
  setting("tx", {
    id: "tx",
    label: "Transmit power (dBm)",
    note: "The radio chip's setting, from -9 up to the board's limit, which the node checks. A board with an amplifier puts out more than this says. Stay within your local limit.",
    roles: BOTH,
    // A repeater uses it at once (embermesh src/roles/companion/mod.rs, `run_cli`: "none of these
    // live").
    restart: COMPANION,
    local: true,
    clean: plainNumber,
    // 30 is the firmware's own cap for a board that names none; the node knows the real one.
    check: (v, c) => {
      const max = c.txMax ?? 30;
      return whole(-9, max, `Use a whole number from -9 to ${String(max)}.`)(v);
    },
  }),
  setting("path.hash.mode", {
    id: "hash",
    label: "Path hash size",
    note: "Match your mesh. 2 bytes is the default.",
    roles: REPEATER,
    options: [
      ["0", "1 byte"],
      ["1", "2 bytes"],
      ["2", "3 bytes"],
    ],
  }),
  setting("repeat", {
    id: "repeat",
    label: "Forward packets",
    note: "Off makes this node stop repeating.",
    roles: REPEATER,
    options: ON_OFF,
  }),
  setting("flood.max", {
    id: "floodMax",
    label: "Most hops for a flood",
    note: "0 to 64",
    roles: REPEATER,
    clean: plainNumber,
    check: whole(0, 64, "Use a whole number from 0 to 64."),
  }),
  setting("loop.detect", {
    id: "loop",
    label: "Loop detection",
    note: "Stops packets that circle.",
    roles: REPEATER,
    options: [
      ["off", "Off"],
      ["minimal", "Minimal"],
      ["moderate", "Moderate"],
      ["strict", "Strict"],
    ],
  }),
  setting("flood.advert.interval", {
    id: "floodAdvert",
    label: "Flood advert every (hours)",
    note: "3 to 168, or 0 for off",
    roles: REPEATER,
    clean: plainNumber,
    check: (v) => (v === "0" ? "" : whole(3, 168, "Use 0 for off, or 3 to 168.")(v)),
  }),
  setting("advert.interval", {
    id: "nearAdvert",
    label: "Nearby advert every (minutes)",
    note: "Even numbers from 60 to 240, or 0 for off",
    roles: REPEATER,
    clean: plainNumber,
    // Stored in steps of 2 minutes: the node would round an odd number down.
    check: (v) =>
      v === "0" || (whole(60, 240, "x")(v) === "" && Number(v) % 2 === 0)
        ? ""
        : "Use 0 for off, or an even number from 60 to 240.",
  }),
  setting("advert.loc", {
    id: "advertLoc",
    label: "Position in adverts",
    note: "What other nodes learn about where this one is.",
    roles: REPEATER,
    options: [
      ["prefs", "The position set above"],
      ["share", "The GPS position"],
      ["none", "None"],
    ],
  }),
  setting("", {
    id: "filter",
    label: "Dead request filter",
    note: "Holds back requests to nodes that never answer.",
    roles: REPEATER,
    get: "filter",
    set: (v) => `filter ${v}`,
    parse: firstWord,
    options: ON_OFF,
  }),
  setting("", {
    id: "rate",
    label: "Request rate limit",
    note: "Slows clients that poll every few seconds.",
    roles: REPEATER,
    get: "filter rate",
    set: (v) => `filter rate ${v}`,
    parse: firstWord,
    options: ON_OFF,
  }),
  setting("twin.guard", {
    id: "twin",
    label: "Twin guard",
    note: "Does not repeat damaged copies.",
    roles: REPEATER,
    parse: firstWord,
    options: ON_OFF,
  }),
  setting("flood.advert.gap", {
    id: "gap",
    label: "Advert gap (minutes)",
    note: "0 to 1440 between adverts from one node. 0 is off.",
    roles: REPEATER,
    parse: offOrNumber,
    clean: plainNumber,
    check: whole(0, 1440, "Use a whole number from 0 to 1440."),
  }),
  setting("flood.rate", {
    id: "floodRate",
    label: "Floods per minute, per source",
    note: "0 to 255. 0 is off. A low limit lets anyone silence a channel here.",
    roles: REPEATER,
    parse: offOrNumber,
    clean: plainNumber,
    check: whole(0, 255, "Use a whole number from 0 to 255."),
  }),
  setting("leds", {
    id: "leds",
    label: "LEDs",
    note: "All lights on the board.",
    roles: REPEATER,
    options: ON_OFF,
  }),
  setting("wifi.enabled", {
    id: "wifiOn",
    label: "WiFi",
    note: "It is switched off on this node.",
    roles: COMPANION,
    restart: COMPANION,
    parse: (r) => ({ "0": "off", "1": "on" })[value(r) ?? ""] ?? null,
    set: (v) => `set wifi.enabled ${v === "on" ? "1" : "0"}`,
    accepted: (r) => r.startsWith("> wifi.enabled is now "),
    options: ON_OFF,
  }),
  setting("wifi.ssid", {
    id: "ssid",
    label: "WiFi network",
    note: "Optional. Lets the app connect over WiFi (2.4 GHz only).",
    roles: COMPANION,
    restart: COMPANION,
    clean: same,
    parse: (r) => (value(r) === "(not set)" ? "" : value(r)),
    // 33 bytes with the end mark (prefs `wifi_ssid`).
    check: (v, c) => asciiOnly(v, c) || atMost(32, "Too long.", v),
    accepted: (r) => r.startsWith("> wifi.ssid is now "),
  }),
  setting("wifi.pwd", {
    id: "wifiPw",
    label: "WiFi password",
    note: "Leave empty to keep the current one.",
    roles: COMPANION,
    secret: true,
    restart: COMPANION,
    get: null,
    clean: same,
    check: (v, c) =>
      asciiOnly(v, c) ||
      (v === "" || (v.length >= 8 && v.length <= 63) ? "" : "8 to 63 characters."),
    accepted: (r) => r.startsWith("> wifi.pwd updated"),
  }),
];

export const FIELDS: ReadonlyMap<FieldId, Field> = new Map(list.map((f) => [f.id, f]));

export function field(id: FieldId): Field {
  const f = FIELDS.get(id);
  if (f === undefined) throw new Error(`No setting called ${id}`);
  return f;
}

/** Whether a node of this role only uses a new value after a restart. */
export function needsRestart(id: FieldId, role: FormRole): boolean {
  return field(id).restart?.includes(role) === true;
}

/** Every setting of a role, in the order they are sent. */
export function fieldsOf(role: FormRole): readonly Field[] {
  return list.filter((f) => f.roles.includes(role));
}

/** Everything that is wrong with a clean value, the length of the whole command included. */
export function problem(f: Field, v: string, c: CheckContext): string {
  // Sent with a request tag of 3 bytes in front.
  const room = lineLimit(c.role) - 3;
  return (
    lineProblem(v) ||
    (f.options !== undefined && !f.options.some(([o]) => o === v)
      ? "Choose one of the list."
      : "") ||
    f.check(v, c) ||
    (byteLength(f.set(v)) > room ? "Too long for one command." : "")
  );
}

/** A value for people. */
export function display(f: Field, v: string): string {
  if (v === "") return "empty";
  return f.options?.find(([o]) => o === v)?.[1] ?? visible(v);
}

export interface Section {
  id: string;
  name: string;
  text: string;
  fields: readonly FieldId[];
}

/** The form of a role; `more` is folded away. */
export const FORMS: Readonly<
  Record<FormRole, { sections: readonly Section[]; more: readonly Section[] }>
> = {
  repeater: {
    sections: [
      {
        id: "basics",
        name: "Basics",
        text: "Who and where this repeater is.",
        fields: ["name", "lat", "lon", "owner"],
      },
      {
        id: "radio",
        name: "Radio",
        text: "Every node on your mesh must use the same region settings.",
        fields: ["radio", "tx", "hash"],
      },
      {
        id: "access",
        name: "Passwords",
        text: "Who can log in to this repeater over the mesh.",
        fields: ["pass", "guest", "ro"],
      },
      {
        id: "forwarding",
        name: "Forwarding and adverts",
        text: "The defaults suit most repeaters.",
        fields: ["repeat", "floodMax", "loop", "floodAdvert", "nearAdvert", "advertLoc"],
      },
    ],
    more: [
      {
        id: "spam",
        name: "Spam rules",
        text: "Limits on what this repeater passes on.",
        fields: ["filter", "rate", "twin", "gap", "floodRate"],
      },
      { id: "hardware", name: "Hardware", text: "", fields: ["leds"] },
    ],
  },
  companion: {
    sections: [
      {
        id: "basics",
        name: "Name and time",
        text: "How this node shows up, and the clock on its screen.",
        fields: ["name", "tz"],
      },
      {
        id: "radio",
        name: "Radio",
        text: "Every node on your mesh must use the same region settings.",
        fields: ["radio", "tx"],
      },
      {
        id: "wifi",
        name: "WiFi",
        text: "This board has WiFi. Bluetooth and USB keep working without it. The app link over WiFi has no password, so anyone who can reach the node on that network can use it as the app does.",
        fields: ["wifiOn", "ssid", "wifiPw"],
      },
    ],
    more: [],
  },
};

/** The settings of a role in the order the form shows them. */
export function formOrder(role: FormRole): readonly FieldId[] {
  return [...FORMS[role].sections, ...FORMS[role].more].flatMap((s) => s.fields);
}
