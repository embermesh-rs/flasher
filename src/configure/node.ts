// What the form does with a node: find out what it is, read its settings, save changes, restart it.
// No DOM here. Everything a node says is text to show or to compare, never more.
import { cleanText, parseRole, parseVersionText } from "../drivers/node-version";
import { field, fieldsOf, isFormRole, type Field, type FieldId, type FormRole } from "./fields";
import { maskText } from "./secrets";
import { SessionError, type AskOptions } from "./session";

export interface Asker {
  ask(command: string, o?: AskOptions): Promise<string>;
}

/** `get radio.active` (embermesh src/tx_guard.rs, `TxGate::label`). */
export type Transmit = "open" | "not configured" | "pending reboot" | "settings not applied" | null;

export type Found =
  | { kind: "node"; role: FormRole; board: string; version: string; key: string }
  | { kind: "no-form"; role: string }
  | { kind: "foreign"; version: string }
  | { kind: "silent" };

/** The wait after silence. An idle companion takes text again after 2 s (usb_demux.rs). */
const QUIET_MS = 2200;

function isTimeout(e: unknown): boolean {
  return e instanceof SessionError && e.code === "TIMEOUT";
}

async function askOrNull(s: Asker, command: string, o?: AskOptions): Promise<string | null> {
  try {
    return await s.ask(command, o);
  } catch (e) {
    if (isTimeout(e)) return null;
    throw e;
  }
}

/** A second try waits longer than a slow node needs (about 5 s for one reply). */
const PATIENT = 2.4;

/** Ask, and ask once more when no answer came. One lost line must not decide anything. */
async function askTwice(s: Asker, command: string, o: AskOptions = {}): Promise<string | null> {
  return (
    (await askOrNull(s, command, o)) ?? (await askOrNull(s, command, { patience: PATIENT, ...o }))
  );
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface RoleReply {
  /** Null when nothing gave a role. */
  role: string | null;
  /** Something answered, whatever it said. */
  answered: boolean;
}

/**
 * Ask for the role. A node that just started gets time to answer, and a slow one gets a longer wait
 * every other time. Any reply counts, so the late one to the first try is taken in the second.
 */
async function readRole(s: Asker, tries: number, quietMs: number): Promise<RoleReply> {
  let answered = false;
  for (let i = 0; i < tries; i++) {
    if (i > 0) await pause(quietMs);
    const reply = await askOrNull(s, "get role", {
      untagged: true,
      slowEnter: true,
      patience: i % 2 === 1 ? PATIENT : 1,
    });
    if (reply !== null) answered = true;
    // An unknown reply is possible when a half-typed line stood in front: ask again.
    const role = reply === null ? null : parseRole(reply);
    if (role !== null) return { role, answered };
  }
  return { role: null, answered };
}

/**
 * Ask for the version without a tag, for a firmware that does not know tags. Any line counts as the
 * reply then, also a late one to an earlier command: such a one is passed over and asked again.
 */
async function readUntaggedVersion(s: Asker): Promise<string | null> {
  for (let i = 0; i < 2; i++) {
    const o = { untagged: true, slowEnter: true, patience: PATIENT };
    // The late reply to a try that had a tag still carries it.
    const reply = (await askOrNull(s, "ver", o))?.replace(/^[0-9a-z]{2}\|/, "") ?? null;
    if (reply === null) return null;
    // `> value` and `??: name` answer a `get`, and an observer gives its role without the sign.
    if (!/^(?:>|\?\?:)/.test(reply) && parseRole(reply) === null) return reply;
  }
  return null;
}

/** Find out what is at the other end. Only reads. */
export async function identify(s: Asker, quietMs = QUIET_MS): Promise<Found> {
  const { role, answered } = await readRole(s, 3, quietMs);
  if (role === "observer" || role === "kiss") return { kind: "no-form", role };
  // Once without a tag too, for a firmware that does not know tags. A port that said nothing so
  // far is asked only once more.
  const reply = answered
    ? ((await askTwice(s, "ver")) ?? (await readUntaggedVersion(s)))
    : await askOrNull(s, "ver");
  // Silence says nothing about which firmware it is.
  if (reply === null) return { kind: "silent" };
  const v = parseVersionText(reply);
  if (v?.product !== "EmberMesh") return { kind: "foreign", version: cleanText(reply) ?? "" };
  if (!isFormRole(role))
    return role === null && !answered ? { kind: "silent" } : { kind: "no-form", role: role ?? "" };
  const board = cleanText((await askTwice(s, "board")) ?? "") ?? "Unknown board";
  return { kind: "node", role, board, version: v.version ?? "", key: await readKey(s) };
}

/** The public key, which tells whether the same node is still there. "" when it gave none. */
async function readKey(s: Asker): Promise<string> {
  const m = /^> ([0-9a-fA-F]{64})$/.exec((await askTwice(s, "get public.key")) ?? "");
  return m?.[1] ?? "";
}

/**
 * Whether the node started after `since` (as `Date.now()`), by its own count of seconds. Null when
 * it does not say, or when it answered so slowly that both are possible: it read its clock at some
 * moment between the question and the answer. A port that went away and came back is no proof: behind a USB bridge, or with a
 * battery, the node may have kept running.
 */
export async function startedAfter(s: Asker, since: number): Promise<boolean | null> {
  for (const patience of [1, PATIENT]) {
    const asked = Date.now();
    const reply = await askOrNull(s, "stats-core", { patience });
    if (reply === null) continue;
    const answered = Date.now();
    const m = /"uptime_secs":(\d{1,10})\b/.exec(reply);
    if (m === null) return null;
    const upMs = Number(m[1]) * 1000;
    const byAsked = upMs < asked - since;
    const byAnswered = upMs < answered - since;
    return byAsked === byAnswered ? byAsked : null;
  }
  return null;
}

export async function readTransmit(s: Asker): Promise<Transmit> {
  const reply = (await askTwice(s, "get radio.active")) ?? "";
  const label = /tx_enabled=[01] \(([a-z ]+)\)/.exec(reply)?.[1];
  switch (label) {
    case "open":
    case "not configured":
    case "pending reboot":
    case "settings not applied":
      return label;
    default:
      return null;
  }
}

/** What the node said about its settings. */
export interface Settings {
  /** Never a secret's value: for a password the node can show, only "set" or "". */
  values: Map<FieldId, string>;
  /** Settings the node does not have. */
  missing: Set<FieldId>;
  /** Settings it did not answer for. */
  unread: Set<FieldId>;
  transmit: Transmit;
}

/** Replies of a node that lacks a setting (embermesh src/cli/common.rs; "not supported" by role). */
const LACKS = /^(?:\?\?:|unknown (?:command|config)|err(?:or)?\b.*\bnot supported|not available)/i;

export async function readSettings(
  s: Asker,
  role: FormRole,
  progress: (done: number, total: number) => void = () => undefined,
): Promise<Settings> {
  const out: Settings = {
    values: new Map(),
    missing: new Set(),
    unread: new Set(),
    transmit: await readTransmit(s),
  };
  const fields = fieldsOf(role);
  let done = 0;
  for (const f of fields) {
    if (f.get !== null) {
      const o = f.secret === true ? { secretReply: true } : {};
      const reply = await askTwice(s, f.get, o);
      const v = reply === null ? null : f.parse(reply);
      if (reply === null) out.unread.add(f.id);
      else if (v === null || LACKS.test(reply)) out.missing.add(f.id);
      else out.values.set(f.id, f.secret === true ? (v === "" ? "" : "set") : v);
    }
    progress(++done, fields.length);
  }
  // A new node prints the factory preset here though nobody chose it, and does not transmit on it.
  if (out.transmit === "not configured" && out.values.has("radio")) out.values.set("radio", "");
  // A password that cannot be read: it is there when the setting that goes with it is.
  if (out.missing.has("ssid")) out.missing.add("wifiPw");
  return out;
}

export interface Change {
  id: FieldId;
  value: string;
}

export interface SaveResult {
  saved: FieldId[];
  /** Saved, but the node then showed something else, or nothing. */
  unconfirmed: { id: FieldId; now: string | null }[];
  /** The one that stopped the save. `reply` is null when the node did not answer. */
  failed: { id: FieldId; reply: string | null } | null;
  unsent: FieldId[];
}

/** Whether the node now has `value`; null when it does not say. */
async function readBack(
  s: Asker,
  f: Field,
  v: string,
): Promise<{ ok: boolean; now: string } | null> {
  if (f.get === null) return null;
  const reply = await askOrNull(s, f.get, f.secret === true ? { secretReply: true } : {});
  const now = reply === null ? null : f.parse(reply);
  if (now === null) return null;
  return { ok: now === v, now: f.secret === true ? "" : now };
}

/**
 * Send the changes one by one and read each back. Stops at the first one the node refuses or does
 * not answer; the rest are not sent. Rejects only when the connection is lost, with what was saved
 * so far given to `progress`.
 */
export async function save(
  s: Asker,
  changes: readonly Change[],
  progress: (saved: readonly FieldId[]) => void = () => undefined,
): Promise<SaveResult> {
  const out: SaveResult = { saved: [], unconfirmed: [], failed: null, unsent: [] };
  for (const [i, { id, value }] of changes.entries()) {
    const f = field(id);
    // The settings go to flash, which takes longer than a read.
    const reply = await askOrNull(s, f.set(value), { timeoutMs: 6000 });
    const refused = reply !== null && !f.accepted(reply, value);
    const back = refused ? null : await readBack(s, f, value);
    // No answer, but the node has the value: it did save it.
    if (refused || (reply === null && back?.ok !== true)) {
      out.failed = {
        id,
        reply: reply === null ? null : maskText(reply, [f.secret === true ? value : ""]),
      };
      out.unsent = changes.slice(i + 1).map((c) => c.id);
      return out;
    }
    out.saved.push(id);
    if (f.get !== null && back?.ok !== true)
      out.unconfirmed.push({ id, now: back === null ? null : back.now });
    progress(out.saved);
  }
  return out;
}

/** A save that the connection did not survive. */
export interface CutSave {
  /** The node confirmed these. */
  saved: FieldId[];
  /**
   * On its way when the connection was lost: the node may have it or not. The value is null for a
   * password, which is not kept.
   */
  doubt: { id: FieldId; value: string | null } | null;
  unsent: FieldId[];
  /** When the one in doubt was sent, as `Date.now()`. */
  at: number;
}

/** What to remember of a save of `changes` that was cut off after `saved`. */
export function cutOff(changes: readonly Change[], saved: readonly FieldId[], at: number): CutSave {
  const next = changes[saved.length];
  return {
    saved: [...saved],
    doubt:
      next === undefined
        ? null
        : { id: next.id, value: field(next.id).secret === true ? null : next.value },
    unsent: changes.slice(saved.length + 1).map((c) => c.id),
    at,
  };
}

/** The commands of a save as the person sees them, without the values of secrets. */
export function commandsShown(changes: readonly Change[], restart: boolean): string[] {
  const out = changes.map(({ id, value }) => {
    const f = field(id);
    return maskText(f.set(value), [f.secret === true ? value : ""]);
  });
  return restart ? [...out, "reboot", "get radio.active"] : out;
}

/** The highest power in the node's refusal: `Error: range -9 to 22 dBm, or default`. */
export function txMaxFrom(reply: string | null): number | null {
  const m = /range -?\d+ to (\d+) dBm/.exec(reply ?? "");
  return m === null ? null : Number(m[1]);
}

export type Back =
  /** `key` is given when it was not known before, `unsure` when the node did not give one now. */
  | { kind: "ok"; transmit: Transmit; key?: string; unsure?: true }
  | { kind: "silent" }
  | { kind: "other" };

/** After the port was away: wait until the node answers, and see that it is the same one. */
export async function checkBack(s: Asker, key: string, quietMs = QUIET_MS): Promise<Back> {
  if ((await readRole(s, 8, quietMs)).role === null) return { kind: "silent" };
  const now = await readKey(s);
  // Only two keys that differ make it another node; no answer does not.
  if (now !== "" && key !== "" && now !== key) return { kind: "other" };
  const transmit = await readTransmit(s);
  if (now === "" || key === "")
    return { kind: "ok", transmit, unsure: true, ...(now === "" ? {} : { key: now }) };
  return { kind: "ok", transmit };
}
