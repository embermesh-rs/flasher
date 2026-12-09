// The backup payload: UTF-8 JSON Lines written by the firmware (em-sdstore, export.rs).
// Line types: meta, contact, channel, message, delivery, read, and an optional identity.
// `uid` is a decimal string. Unknown line types are skipped, so a newer firmware's extra lines
// do not stop an older page from opening the rest.
import { csvText, type Cell } from "./csv";

export class PayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayloadError";
  }
}

export interface BackupSummary {
  node: string;
  publicKey: string;
  firmware: string;
  /** Unix time the backup was made. */
  created: number;
  contacts: number;
  channels: number;
  messages: number;
  /** The backup holds the node's private key. */
  hasNodeKey: boolean;
  /** `damaged` lines by what they say could not be read (data missing from this backup). */
  damaged: DamagedCounts;
}

/** How many unreadable ranges the firmware reported (one `damaged` line each). */
export interface DamagedCounts {
  contacts: number;
  channels: number;
  messages: number;
  /** A `what` this page does not know. */
  other: number;
}

type Line = Record<string, unknown>;

function str(o: Line, k: string): string {
  const v = o[k];
  return typeof v === "string" ? v : "";
}
function num(o: Line, k: string): number {
  const v = o[k];
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Calls `fn` for each JSON object line. A line that is not a JSON object is an error. */
function eachLine(jsonl: Uint8Array, fn: (type: string, o: Line) => void): void {
  const text = new TextDecoder("utf-8").decode(jsonl);
  let n = 0;
  for (const raw of text.split("\n")) {
    n++;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.trim() === "") continue;
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      // The message never carries the line: it may hold keys.
      throw new PayloadError(`Line ${String(n)} of the backup is not valid JSON.`);
    }
    if (typeof v !== "object" || v === null || Array.isArray(v)) {
      throw new PayloadError(`Line ${String(n)} of the backup is not a JSON object.`);
    }
    const o = v as Line;
    const type = o["type"];
    if (typeof type !== "string") {
      throw new PayloadError(`Line ${String(n)} of the backup has no type.`);
    }
    fn(type, o);
  }
}

/** Counts and facts for the page. Reads the whole payload once and keeps none of it. */
export function summarize(jsonl: Uint8Array): BackupSummary {
  const s: BackupSummary = {
    node: "",
    publicKey: "",
    firmware: "",
    created: 0,
    contacts: 0,
    channels: 0,
    messages: 0,
    hasNodeKey: false,
    damaged: { contacts: 0, channels: 0, messages: 0, other: 0 },
  };
  const seen = { meta: false };
  eachLine(jsonl, (type, o) => {
    switch (type) {
      case "meta":
        if (num(o, "format") !== 1) {
          throw new PayloadError(
            "This backup uses a newer format than this page understands. Update the page.",
          );
        }
        seen.meta = true;
        s.node = str(o, "node");
        s.publicKey = str(o, "public_key");
        s.firmware = str(o, "firmware");
        s.created = num(o, "created");
        break;
      case "contact":
        s.contacts++;
        break;
      case "channel":
        s.channels++;
        break;
      case "message":
        s.messages++;
        break;
      case "identity":
        s.hasNodeKey = true;
        break;
      case "damaged":
        switch (str(o, "what")) {
          case "contacts":
            s.damaged.contacts++;
            break;
          case "channels":
            s.damaged.channels++;
            break;
          case "messages":
            s.damaged.messages++;
            break;
          default:
            s.damaged.other++;
        }
        break;
      default:
        break;
    }
  });
  if (!seen.meta) throw new PayloadError("This file opened, but it is not an EmberMesh backup.");
  return s;
}

const plural = (n: number, one: string, many: string): string =>
  `${String(n)} ${n === 1 ? one : many}`;

/** The warning for a backup with unreadable ranges; null when nothing is missing. */
export function damagedWarning(d: DamagedCounts): string | null {
  const parts: string[] = [];
  if (d.messages > 0) parts.push(plural(d.messages, "message range", "message ranges"));
  if (d.contacts > 0) parts.push(plural(d.contacts, "contacts range", "contacts ranges"));
  if (d.channels > 0) parts.push(plural(d.channels, "channels range", "channels ranges"));
  if (d.other > 0) parts.push(plural(d.other, "other range", "other ranges"));
  if (parts.length === 0) return null;
  return `Some data on the card could not be read: ${parts.join(", ")}. This backup is missing that data.`;
}

/** Unix seconds as an ISO 8601 UTC time; empty for 0 (not set). */
export function isoTime(sec: number): string {
  if (sec <= 0) return "";
  const d = new Date(sec * 1000);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

/** A number, not text: a negative coordinate must not be taken for a formula. */
function degrees(millionths: number): number {
  return Number((millionths / 1e6).toFixed(6));
}

export function contactsCsv(jsonl: Uint8Array): string {
  const rows: Cell[][] = [];
  eachLine(jsonl, (type, o) => {
    if (type !== "contact") return;
    rows.push([
      str(o, "public_key"),
      str(o, "name"),
      num(o, "kind"),
      num(o, "flags"),
      num(o, "sync_since"),
      num(o, "out_path_len"),
      num(o, "last_advert"),
      isoTime(num(o, "last_advert")),
      str(o, "out_path"),
      num(o, "lastmod"),
      degrees(num(o, "lat")),
      degrees(num(o, "lon")),
    ]);
  });
  return csvText(
    [
      "public_key",
      "name",
      "kind",
      "flags",
      "sync_since",
      "out_path_len",
      "last_advert",
      "last_advert_utc",
      "out_path",
      "lastmod",
      "lat_deg",
      "lon_deg",
    ],
    rows,
  );
}

/** Channels. The secret column exists only when `secrets` is true. */
export function channelsCsv(jsonl: Uint8Array, secrets: boolean): string {
  const rows: Cell[][] = [];
  eachLine(jsonl, (type, o) => {
    if (type !== "channel") return;
    const row: Cell[] = [num(o, "idx"), str(o, "name")];
    if (secrets) row.push(str(o, "secret"));
    rows.push(row);
  });
  return csvText(secrets ? ["idx", "name", "secret"] : ["idx", "name"], rows);
}

/**
 * Messages in file order. A `delivery` line is a later state of a message: the newest one for
 * each uid replaces the state written on the message line. `conv_name` is the contact or channel
 * name for the conversation, when the backup has it.
 */
export function messagesCsv(jsonl: Uint8Array): string {
  const contacts = new Map<string, string>();
  const channels = new Map<number, string>();
  const latest = new Map<string, { time: number; delivery: string }>();
  eachLine(jsonl, (type, o) => {
    if (type === "contact") contacts.set(str(o, "public_key").slice(0, 12), str(o, "name"));
    else if (type === "channel") channels.set(num(o, "idx"), str(o, "name"));
    else if (type === "delivery") {
      const uid = str(o, "uid");
      const time = num(o, "time");
      const prev = latest.get(uid);
      if (prev === undefined || time >= prev.time) {
        latest.set(uid, { time, delivery: str(o, "delivery") });
      }
    }
  });
  const convName = (conv: string): string => {
    if (conv.startsWith("dm:")) return contacts.get(conv.slice(3)) ?? "";
    if (conv.startsWith("channel:")) return channels.get(Number(conv.slice(8))) ?? "";
    return "";
  };
  const rows: Cell[][] = [];
  eachLine(jsonl, (type, o) => {
    if (type !== "message") return;
    const uid = str(o, "uid");
    const conv = str(o, "conv");
    const route = o["route"];
    const snr = o["snr"];
    rows.push([
      uid,
      num(o, "time"),
      isoTime(num(o, "time")),
      conv,
      convName(conv),
      str(o, "direction"),
      str(o, "sender"),
      str(o, "text"),
      latest.get(uid)?.delivery ?? str(o, "delivery"),
      typeof route === "number" || typeof route === "string" ? route : "",
      typeof snr === "number" ? snr : "",
      o["flood"] === true,
    ]);
  });
  return csvText(
    [
      "uid",
      "time",
      "time_utc",
      "conv",
      "conv_name",
      "direction",
      "sender",
      "text",
      "delivery",
      "route",
      "snr",
      "flood",
    ],
    rows,
  );
}
