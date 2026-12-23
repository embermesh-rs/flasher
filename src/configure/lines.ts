// Turning the bytes of a serial port into lines of text, and lines into text that is safe to show.

/**
 * A log line of the firmware: `[012.345] INFO target: text` (embermesh em-app/src/log.rs,
 * `format_line`), or of Zephyr, as in ZephCore: `[00:00:12.345,678] <inf> target: text`. The log
 * and the console share the port, so one can start in the middle of a reply or of the echo of a
 * command.
 */
const LOG =
  /\[\d{3,}\.\d{3}\] (?:TRACE|DEBUG|INFO|WARN|ERROR) [\w:.-]+: |\[\d{2,}:\d\d:\d\d\.\d{3},\d{3}\] <(?:dbg|inf|wrn|err)> [\w:./-]+: /;

/* eslint-disable no-control-regex -- the escape character is what these look for */
/** Terminal sequences: colours and cursor moves, window titles, and the short two-character ones. */
const ANSI =
  /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[()][0-9A-Z]|\u001b[=>78]/g;
/** The start of a sequence whose end has not come in yet. */
const ANSI_START = /(?:\u001b\[|\u009b)[0-?]*[ -/]*$|\u001b$/;
/* eslint-enable no-control-regex */

/**
 * `text` without terminal sequences. This page does not colour anything, and a colour in the middle
 * of a line would keep a log line, a reply or a secret from being recognised. It is done here, for
 * every line, so that nothing after this has to think of it.
 */
export function stripAnsi(text: string): string {
  return text.includes("\u001b") || text.includes("\u009b") ? text.replace(ANSI, "") : text;
}

/** A line longer than this is cut, so a device that never ends its lines cannot fill the memory. */
export const MAX_LINE = 4096;

/**
 * Bytes in, complete lines out. A character or a line end may be split over two chunks. A line
 * that a log line interrupted is put together again: the log line comes out first.
 */
export class LineReader {
  readonly #dec = new TextDecoder("utf-8", { ignoreBOM: true });
  #tail = "";
  #afterCr = false;

  /** The text after the last line end: an unfinished line. */
  get tail(): string {
    return stripAnsi(this.#tail).replace(ANSI_START, "");
  }

  push(bytes: Uint8Array): string[] {
    let text = this.#dec.decode(bytes, { stream: true });
    if (text === "") return [];
    // CR LF is one line end, also when the LF comes in the next chunk.
    if (this.#afterCr && text.startsWith("\n")) text = text.slice(1);
    this.#afterCr = text === "" ? false : text.endsWith("\r");
    const out: string[] = [];
    const parts = text.split(/\r\n|\r|\n/);
    parts.forEach((part, i) => {
      this.#tail += part;
      while (this.#tail.length > MAX_LINE) {
        out.push(stripAnsi(this.#tail.slice(0, MAX_LINE)));
        this.#tail = this.#tail.slice(MAX_LINE);
      }
      if (i === parts.length - 1) return;
      this.#tail = stripAnsi(this.#tail);
      const log = LOG.exec(this.#tail);
      if (log !== null && log.index > 0) {
        out.push(this.#tail.slice(log.index));
        this.#tail = this.#tail.slice(0, log.index);
      } else {
        out.push(this.#tail);
        this.#tail = "";
      }
    });
    return out;
  }
}

/** Direction marks and invisible characters: they could make a line read as something else. */
const INVISIBLE = /[\u0080-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/**
 * Text from a device with every control character made visible (ESC becomes the symbol for it), so
 * that nothing in it can act on the page or hide other text. Tabs stay.
 */
export function visible(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex -- control characters are what this replaces
      .replace(/[\u0000-\u0008\u000a-\u001f]/g, (c) =>
        String.fromCharCode(0x2400 + c.charCodeAt(0)),
      )
      .replace(/\u007f/g, "\u2421")
      .replace(
        INVISIBLE,
        (c) => `<U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}>`,
      )
  );
}

/** Text of unknown direction for a place that takes plain text only: it cannot reorder the rest. */
export function isolated(text: string): string {
  return `\u2068${visible(text)}\u2069`;
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Why `text` cannot be sent as part of one line, or "" when it can. A line end or another control
 * character in a value would end the command early and start a second one.
 */
export function lineProblem(text: string): string {
  if (/[\p{Cc}\u2028\u2029]/u.test(text)) return "Leave out line breaks and control characters.";
  if (/\p{Cs}/u.test(text)) return "This text holds a broken character. Type it again.";
  return "";
}
