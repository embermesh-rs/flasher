// What the terminal shows: a bounded list of lines, with secrets already taken out. No DOM here.
import { visible } from "./lines";
import { MASK, maskCommand, maskText, secretIn, weightOf } from "./secrets";
import type { DeviceLine } from "./session";

export const MAX_ROWS = 2000;

/**
 * How long a typed secret, or the wish to see one, is remembered after the reply to its command.
 * Until that reply it is remembered without end, as a reply can come very late.
 */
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

/** A command sent from the terminal whose echo and reply can still come. */
interface Pending {
  /** The command as it is shown. The device repeats it, and that copy is left out. */
  readonly masked: string;
  readonly until: number;
  echoed: boolean;
}

/** Something to remember until a while after the reply to its command. */
interface Span {
  until: number;
  /** The commands before it that had no reply yet: the next replies can be theirs. */
  ahead: number;
}

/** A secret that is hidden wherever it turns up. */
interface Known extends Span {
  readonly text: string;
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
  /** The unfinished line as it came in, so that an unchanged one is not looked at again. */
  #rawTail = "";
  #nextId = 1;
  #pending: Pending[] = [];
  /** Each with its own end: a command sent later does not shorten it. */
  #known: Known[] = [];
  /** While one of these lasts, a reply can be the secret that the person asked to see. */
  #reveals: Span[] = [];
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

  /** A command from the terminal is being written to the device now. */
  sent(command: string): void {
    const until = this.#expire() + WINDOW_MS;
    const span = (): Span => ({ until: Number.POSITIVE_INFINITY, ahead: this.#pending.length });
    const secret = secretIn(command);
    if (secret !== null) this.#known.push({ text: secret, ...span() });
    // Replies can come late and out of step, so every reply counts as the secret one until the
    // time is up.
    if (weightOf(command)?.reveals === true) this.#reveals.push(span());
    const masked = maskCommand(command);
    if (command !== "") this.#pending.push({ masked, until, echoed: false });
    this.#add("sent", visible(masked));
  }

  /**
   * Hide these texts wherever they turn up, as while the form sends them. The function it returns
   * ends that, after a while in which a late reply can still come.
   */
  hold(secrets: readonly string[]): () => void {
    // The replies to what was typed here do not end it: the function below does.
    const held = secrets
      .filter((s) => s !== "")
      .map((text): Known => ({ text, until: Number.POSITIVE_INFINITY, ahead: Infinity }));
    this.#known.push(...held);
    return () => {
      const until = this.#now().getTime() + WINDOW_MS;
      for (const k of held) k.until = until;
    };
  }

  /** Returns the row, or null for an echo that is not shown twice. */
  line(l: DeviceLine): Row | null {
    this.#tail = "";
    this.#rawTail = "";
    const now = this.#expire();
    const masked = this.#mask(l.text);
    const revealed = this.#reveals.length > 0;
    const own = l.asked !== true;
    const echo = this.#pending.find((p) => !p.echoed);
    if (own && echo !== undefined && masked === echo.masked) {
      echo.echoed = true;
      this.onChange();
      return null;
    }
    const reply = /^(.*?-> ?)(.+)$/s.exec(l.text);
    if (reply === null) {
      // Known to hold a secret, but not where: the whole line is hidden.
      const hide = l.secret && !masked.includes(MASK);
      return this.#add("in", hide ? MASK : visible(masked));
    }
    // A reply to the form's own command says nothing about what was typed here.
    if (own) {
      this.#pending.shift();
      this.#replied(now);
    }
    // In a copy that holds for the form's replies too: a tag is no proof of what is in a line.
    if (!l.secret && !revealed) return this.#add("in", visible(masked));
    const hidden = visible(this.#mask(reply[1] ?? "") + MASK);
    return this.#add("in", l.secret ? hidden : visible(l.text), hidden);
  }

  setTail(text: string): void {
    if (text === this.#rawTail) return;
    this.#rawTail = text;
    this.#expire();
    const masked = this.#mask(text);
    const echo = this.#pending.find((p) => !p.echoed);
    // The echo as it comes in, and a reply that is a secret, wait until the line is whole.
    const wait =
      (this.#reveals.length > 0 && text.includes("->")) ||
      (echo !== undefined &&
        text !== "" &&
        (echo.masked.startsWith(masked) || this.#known.length > 0));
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
    this.#rawTail = "";
    this.#epoch++;
    this.onChange();
  }

  /** The connection ended: forget every secret, also those the person had put on the screen. */
  forget(): void {
    this.#pending = [];
    this.#known = [];
    this.#reveals = [];
    this.#tail = "";
    this.#rawTail = "";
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

  /** A reply to a command from the terminal came: what waited for it lasts only a while more. */
  #replied(now: number): void {
    for (const s of [...this.#known, ...this.#reveals]) {
      if (s.ahead > 0) s.ahead--;
      else if (s.until === Number.POSITIVE_INFINITY) s.until = now + WINDOW_MS;
    }
  }

  /** Drop what is over. Gives the time. */
  #expire(): number {
    const now = this.#now().getTime();
    this.#known = this.#known.filter((k) => k.until >= now);
    this.#reveals = this.#reveals.filter((s) => s.until >= now);
    while (this.#pending[0] !== undefined && this.#pending[0].until < now) this.#pending.shift();
    return now;
  }

  #mask(text: string): string {
    return maskText(
      text,
      this.#known.map((k) => k.text),
    );
  }

  #add(kind: Row["kind"], shown: string, safe = shown): Row {
    const row: Row = { id: this.#nextId++, time: clock(this.#now()), kind, shown, safe };
    this.#rows.push(row);
    if (this.#rows.length > MAX_ROWS) this.#rows.splice(0, this.#rows.length - MAX_ROWS);
    this.onChange();
    return row;
  }
}
