// What the terminal shows: a bounded list of lines, with secrets already taken out. No DOM here.
import { visible } from "./lines";
import { maskText, secretIn, weightOf } from "./secrets";
import type { DeviceLine } from "./session";

export const MAX_ROWS = 2000;

/** How long a typed secret, or the wish to see one, is remembered for the lines that follow. */
const WINDOW_MS = 30_000;

export interface Row {
  readonly id: number;
  /** `22:33:41` */
  readonly time: string;
  readonly kind: "in" | "sent" | "note";
  /** For the screen. Differs from `safe` only for a secret the person asked to see. */
  shown: string;
  /** For copying and saving: never a secret. */
  readonly safe: string;
}

function clock(d: Date): string {
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

export class Scrollback {
  readonly #now: () => Date;
  #rows: Row[] = [];
  #tail = "";
  #nextId = 1;
  /** The device repeats what it is sent; the page shows its own copy, so that one is left out. */
  #echo: { masked: string; until: number } | null = null;
  #secret: { text: string; until: number } | null = null;
  #revealUntil = 0;
  #epoch = 0;
  onChange: () => void = () => undefined;

  constructor(now: () => Date = () => new Date()) {
    this.#now = now;
  }

  get rows(): readonly Row[] {
    return this.#rows;
  }
  /** Changes when rows already shown are no longer right. */
  get epoch(): number {
    return this.#epoch;
  }
  /** The unfinished last line, masked. */
  get tail(): string {
    return this.#tail;
  }

  /** A command the person sent from the terminal. */
  sent(command: string): void {
    const until = this.#now().getTime() + WINDOW_MS;
    const secret = secretIn(command);
    this.#secret = secret === null ? null : { text: secret, until };
    this.#revealUntil = weightOf(command)?.reveals === true ? until : 0;
    this.#echo = command === "" ? null : { masked: maskText(command), until };
    this.#add("sent", visible(maskText(command)));
  }

  /** Returns the row, or null for an echo that is not shown twice. */
  line(l: DeviceLine): Row | null {
    this.#tail = "";
    const now = this.#now().getTime();
    const masked = this.#mask(l.text, now);
    if (this.#echo !== null) {
      const echo = this.#echo;
      if (now > echo.until) this.#echo = null;
      else if (masked === echo.masked) {
        this.#echo = null;
        this.onChange();
        return null;
      }
    }
    const reply = /^(.*?-> ?)(.+)$/.exec(l.text);
    if (reply !== null) {
      // The answer is here, so nothing more of what was typed can follow.
      this.#echo = null;
      this.#secret = null;
    }
    if (reply !== null && (l.secret || now < this.#revealUntil)) {
      const hidden = visible(`${reply[1] ?? ""}********`);
      return this.#add("in", l.secret ? hidden : visible(l.text), hidden);
    }
    return this.#add("in", visible(masked));
  }

  setTail(text: string): void {
    const now = this.#now().getTime();
    const masked = this.#mask(text, now);
    // The echo as it comes in, and a reply that is a secret, wait until the line is whole.
    const wait =
      (now < this.#revealUntil && text.includes("->")) ||
      (this.#echo !== null && text !== "" && this.#echo.masked.startsWith(masked)) ||
      (this.#echo !== null && this.#secret !== null);
    const next = wait ? "" : visible(masked);
    if (next === this.#tail) return;
    this.#tail = next;
    this.onChange();
  }

  note(text: string): void {
    this.#add("note", text);
  }

  clear(): void {
    this.#rows = [];
    this.#tail = "";
    this.#epoch++;
    this.onChange();
  }

  /** The connection ended: forget every secret, also those the person had put on the screen. */
  forget(): void {
    this.#echo = null;
    this.#secret = null;
    this.#revealUntil = 0;
    this.#tail = "";
    for (const r of this.#rows) r.shown = r.safe;
    this.#epoch++;
    this.onChange();
  }

  /** The lines for a copy or a file. */
  text(times: boolean): string {
    return this.#rows
      .map((r) => `${times ? `${r.time} ` : ""}${r.kind === "sent" ? "> " : ""}${r.safe}\n`)
      .join("");
  }

  #mask(text: string, now: number): string {
    if (this.#secret !== null && now > this.#secret.until) this.#secret = null;
    return maskText(text, this.#secret === null ? [] : [this.#secret.text]);
  }

  #add(kind: Row["kind"], shown: string, safe = shown): Row {
    const row: Row = { id: this.#nextId++, time: clock(this.#now()), kind, shown, safe };
    this.#rows.push(row);
    if (this.#rows.length > MAX_ROWS) this.#rows.splice(0, this.#rows.length - MAX_ROWS);
    this.onChange();
    return row;
  }
}
