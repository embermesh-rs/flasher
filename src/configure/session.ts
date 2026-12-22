// One open serial port, shared by the settings form and the terminal. It reads all the time, sends
// one command at a time, and always lets go of the port.
//
// Replies are matched with a request tag: the firmware takes `a7|` off the front of a command and
// puts it at the start of the reply (embermesh src/cli/roles.rs, `take_tag`; the same in MeshCore).
// So neither a log line nor the late reply of an earlier command can pass for an answer.
//
// Nothing here is logged to the browser's console: lines can hold names, positions and passwords.
import { cliReplies } from "../drivers/nrf52/app-query";
import { DeviceError } from "../drivers/types";
import {
  serialNumberOf,
  sleep,
  waitBack,
  withPort,
  type PortIO,
  type SerialLike,
} from "../transport/serial";
import { LineReader, lineProblem } from "./lines";

export type SessionErrorCode = "CLOSED" | "TIMEOUT" | "LOST" | "BAD_INPUT" | "OPEN_FAILED";

export class SessionError extends Error {
  readonly code: SessionErrorCode;
  constructor(code: SessionErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SessionError";
    this.code = code;
  }
}

/**
 * - `away`: the port is gone and the page is waiting for it to come back.
 * - `lost`: it did not come back by itself; `resume` takes a port the person picked.
 */
export type SessionState = "closed" | "opening" | "open" | "away" | "lost";

/** Where the page gets its ports from: the browser, or the demo. */
export interface Ports {
  serial: SerialLike;
  /** Ask the person for a port. Call from a click; an empty list offers every port. */
  request(filters: SerialPortFilter[]): Promise<SerialPort>;
}

/** A line from the device. `secret`: it answers a command whose reply is a secret. */
export interface DeviceLine {
  text: string;
  secret: boolean;
}

export interface SessionListener {
  state?(s: SessionState): void;
  line?(l: DeviceLine): void;
  /** The unfinished last line changed; "" when there is none, or when it could hold a secret. */
  tail?(text: string): void;
}

export interface AskOptions {
  timeoutMs?: number;
  /** Send no request tag and take the first reply. For a node whose role is not known yet. */
  untagged?: boolean;
  /** Pause before the line end. See ENTER_PAUSE_MS. */
  slowEnter?: boolean;
  /** The reply holds a secret: it is marked so in every line event. */
  secretReply?: boolean;
}

export interface SessionTimes {
  /** Quiet time after opening: the firmware drops input in the first 50 ms. */
  settleMs: number;
  /** How long to look for a port that went away before asking the person. */
  returnMs: number;
  /** How long after `reboot` the port may still be there (the firmware waits 2 s, then resets). */
  leaveMs: number;
  replyMs: number;
}

const TIMES: SessionTimes = { settleMs: 120, returnMs: 60_000, leaveMs: 5000, replyMs: 2500 };

/**
 * An ESP32-S3 or nRF54L15 companion that an app has used ignores a line that is complete within
 * 50 ms, as that is not typing (embermesh em-app/src/link/usb_demux.rs, `CONSOLE_QUIET_MS`).
 */
const ENTER_PAUSE_MS = 70;

/** Errors a port recovers from: Web Serial then offers a new stream on the same open port. */
const PASSING_ERRORS = ["BreakError", "FramingError", "ParityError", "BufferOverrunError"];
const MAX_REOPENS = 5;

const TAG_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";

function newTag(previous: string): string {
  for (;;) {
    const r = crypto.getRandomValues(new Uint8Array(2));
    const tag = Array.from(r, (b) => TAG_CHARS[b % TAG_CHARS.length] ?? "a").join("");
    if (tag !== previous) return tag;
  }
}

interface Waiting {
  /** Null: any reply will do. */
  tag: string | null;
  resolve(reply: string): void;
  reject(e: SessionError): void;
}

const gone = (): SessionError => new SessionError("LOST", "The connection to the node was lost.");

export class SerialSession {
  readonly #serial: SerialLike;
  readonly #times: SessionTimes;
  readonly #listeners = new Set<SessionListener>();
  readonly #enc = new TextEncoder();
  #state: SessionState = "closed";
  #port: SerialPort | null = null;
  #baud = 115200;
  #abort: AbortController | null = null;
  #ended: Promise<void> = Promise.resolve();
  #io: PortIO | null = null;
  #readyAt = 0;
  #reader = new LineReader();
  #waiting: Waiting | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  #tag = "";
  /** Tags whose replies are secret, for as long as the port is ours: a reply can come late. */
  #secretTags = new Set<string>();
  #reopens = 0;

  constructor(serial: SerialLike, times: Partial<SessionTimes> = {}) {
    this.#serial = serial;
    this.#times = { ...TIMES, ...times };
  }

  get state(): SessionState {
    return this.#state;
  }
  get baud(): number {
    return this.#baud;
  }

  listen(l: SessionListener): () => void {
    this.#listeners.add(l);
    return () => this.#listeners.delete(l);
  }

  /** Open a port the person picked. Sends nothing. */
  async open(port: SerialPort, baud: number): Promise<void> {
    if (this.#state !== "closed") await this.close();
    this.#port = port;
    this.#baud = baud;
    this.#reopens = 0;
    this.#set("opening");
    const abort = new AbortController();
    this.#abort = abort;
    try {
      await this.#connect(abort, 0);
    } catch (e) {
      if (this.#abort === abort) this.#release();
      throw e;
    }
  }

  /** Carry on with a port the person picked after the old one did not come back. */
  async resume(port: SerialPort): Promise<void> {
    if (this.#state !== "away" && this.#state !== "lost") return;
    this.#abort?.abort();
    const abort = new AbortController();
    this.#abort = abort;
    this.#port = port;
    this.#set("opening");
    try {
      await this.#connect(abort, 0);
    } catch (e) {
      if (this.#abort === abort) this.#set("lost");
      throw e;
    }
  }

  async close(): Promise<void> {
    const ended = this.#ended;
    this.#release();
    await ended;
  }

  /** Let go of everything now; the port itself is closed by withPort, which `close` waits for. */
  #release(): void {
    this.#abort?.abort();
    this.#abort = null;
    this.#io = null;
    this.#port = null;
    this.#secretTags.clear();
    this.#fail(new SessionError("CLOSED", "The connection is closed."));
    this.#set("closed");
  }

  /**
   * Send a command and give its reply, without the tag. Commands wait for each other. Rejects with
   * TIMEOUT when no reply came: the node may or may not have run it.
   */
  ask(command: string, o: AskOptions = {}): Promise<string> {
    const problem = lineProblem(command);
    if (problem !== "") return Promise.reject(new SessionError("BAD_INPUT", problem));
    return this.#enqueue(async (io) => {
      const tag = o.untagged === true ? null : (this.#tag = newTag(this.#tag));
      if (tag !== null && o.secretReply === true) this.#secretTags.add(tag);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const reply = new Promise<string>((resolve, reject) => {
        this.#waiting = { tag, resolve, reject };
        timer = setTimeout(() => {
          reject(new SessionError("TIMEOUT", "The node did not answer in time."));
        }, o.timeoutMs ?? this.#times.replyMs);
      });
      try {
        const write = this.#write(io, (tag === null ? "" : `${tag}|`) + command, o.slowEnter);
        // A device that stops taking data leaves the write pending: the timeout still counts.
        write.catch(() => undefined);
        await Promise.race([write, reply]);
        return await reply;
      } finally {
        clearTimeout(timer);
        this.#waiting = null;
      }
    });
  }

  /** Send a line as typed in the terminal. Resolves once it is written; replies come as lines. */
  send(line: string): Promise<void> {
    const problem = lineProblem(line);
    if (problem !== "") return Promise.reject(new SessionError("BAD_INPUT", problem));
    return this.#enqueue(async (io) => {
      const write = this.#write(io, line, true);
      write.catch(() => undefined);
      await Promise.race([
        write,
        sleep(this.#times.replyMs).then(() => {
          throw new SessionError("TIMEOUT", "The device does not take any data.");
        }),
      ]);
    });
  }

  /** Open the same port again at another speed. */
  async changeBaud(baud: number): Promise<void> {
    const port = this.#port;
    if (port === null) throw gone();
    await this.open(port, baud);
  }

  /**
   * Restart the node and wait until its port is usable again. Behind a USB bridge the port never
   * goes away, so this also resolves when it is simply still there after the node had time to
   * reset. The caller asks the node something to see that it is up.
   */
  async restart(): Promise<string> {
    const reply = await this.ask("reboot");
    if (!/^OK\b/.test(reply)) return reply;
    await new Promise<void>((resolve, reject) => {
      const stayed = setTimeout(() => {
        if (this.#state === "open") done(resolve);
      }, this.#times.leaveMs);
      let left = false;
      const done = (f: () => void): void => {
        clearTimeout(stayed);
        stop();
        f();
      };
      const stop = this.listen({
        state: (s) => {
          if (s === "away") left = true;
          else if (s === "open" && left) done(resolve);
          else if (s === "closed" || s === "lost") {
            done(() => {
              reject(gone());
            });
          }
        },
      });
    });
    return reply;
  }

  #enqueue<T>(job: (io: PortIO) => Promise<T>): Promise<T> {
    const abort = this.#abort;
    const run = async (): Promise<T> => {
      const io = this.#io;
      // A command queued before the link was lost must not reach whatever is there afterwards.
      if (io === null || abort === null || abort !== this.#abort) throw gone();
      const wait = this.#readyAt - Date.now();
      if (wait > 0) await sleep(wait);
      if (io !== this.#io) throw gone();
      return job(io);
    };
    const result = this.#queue.then(run, run);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  async #write(io: PortIO, line: string, slowEnter = false): Promise<void> {
    if (slowEnter && line !== "") {
      await io.write(this.#enc.encode(line));
      await sleep(ENTER_PAUSE_MS);
      await io.write(this.#enc.encode("\r"));
    } else {
      await io.write(this.#enc.encode(`${line}\r`));
    }
  }

  /** Open the port and start reading. Resolves once it is open; reading goes on after that. */
  #connect(abort: AbortController, busyRetryMs: number): Promise<void> {
    const port = this.#port;
    if (port === null) return Promise.reject(gone());
    return new Promise<void>((resolve, reject) => {
      let opened = false;
      this.#ended = withPort(
        port,
        { baudRate: this.#baud, signal: abort.signal, busyRetryMs },
        async (io) => {
          // Closed again while the port was still opening.
          if (this.#abort !== abort) throw gone();
          opened = true;
          this.#io = io;
          this.#readyAt = Date.now() + this.#times.settleMs;
          this.#reader = new LineReader();
          this.#set("open");
          resolve();
          for (;;) this.#take(await io.read());
        },
      ).then(
        () => undefined,
        (e: unknown) => {
          if (!opened) {
            reject(
              new SessionError(
                "OPEN_FAILED",
                e instanceof DeviceError ? e.message : "The port could not be opened.",
                { cause: e },
              ),
            );
          } else if (this.#abort === abort) this.#lost(abort, e);
        },
      );
    });
  }

  #take(bytes: Uint8Array): void {
    for (const text of this.#reader.push(bytes)) {
      const secret = [...this.#secretTags].some((t) => text.includes(`-> ${t}|`));
      for (const l of this.#listeners) l.line?.({ text, secret });
      this.#match(text);
    }
    // An unfinished line can be the first half of a secret reply: hold it back until it is whole.
    const tail = this.#secretTags.size > 0 && this.#reader.tail.includes("->");
    for (const l of this.#listeners) l.tail?.(tail ? "" : this.#reader.tail);
  }

  #match(line: string): void {
    const w = this.#waiting;
    if (w === null) return;
    if (w.tag === null) {
      const [reply] = cliReplies(`${line}\n`);
      if (reply !== undefined) w.resolve(reply);
      return;
    }
    const mark = `-> ${w.tag}|`;
    const at = line.indexOf(mark);
    if (at !== -1) w.resolve(line.slice(at + mark.length));
  }

  #fail(e: SessionError): void {
    this.#waiting?.reject(e);
    this.#waiting = null;
  }

  #lost(old: AbortController, e: unknown): void {
    this.#io = null;
    const cause = e instanceof DeviceError ? e.cause : e;
    const passing = cause instanceof Error && PASSING_ERRORS.includes(cause.name);
    // A new controller: what was queued for the old link is refused, see #enqueue.
    const abort = passing && this.#reopens < MAX_REOPENS ? old : new AbortController();
    this.#abort = abort;
    if (abort === old) {
      this.#reopens++;
      this.#connect(abort, 1000).catch(() => {
        if (this.#abort === abort) this.#goAway();
      });
      return;
    }
    this.#goAway();
  }

  #goAway(): void {
    const abort = new AbortController();
    this.#abort = abort;
    this.#io = null;
    this.#fail(gone());
    this.#set("away");
    this.#comeBack(abort).catch(() => {
      if (this.#abort === abort) this.#set("lost");
    });
  }

  /** Wait for the port to appear again and open it. No click is needed for a port once allowed. */
  async #comeBack(abort: AbortController): Promise<void> {
    const old = this.#port;
    if (old === null) throw gone();
    const { usbVendorId, usbProductId } = old.getInfo();
    // Without USB ids any port would match, so only the person can say which it is.
    if (usbVendorId === undefined) throw gone();
    const serialNumber = serialNumberOf(old);
    const until = Date.now() + this.#times.returnMs;
    for (;;) {
      const port = await waitBack([{ usbVendorId, usbProductId }], until - Date.now(), {
        serial: this.#serial,
        signal: abort.signal,
        ...(serialNumber === null ? {} : { serialNumber }),
      });
      if (this.#abort !== abort) return;
      this.#port = port;
      try {
        this.#reopens = 0;
        await this.#connect(abort, 2000);
        return;
      } catch (e) {
        // The old port can still be listed for a moment after it went away.
        if (Date.now() >= until || abort.signal.aborted) throw e;
        await sleep(250, abort.signal);
      }
    }
  }

  #set(s: SessionState): void {
    if (s === this.#state) return;
    this.#state = s;
    for (const l of [...this.#listeners]) l.state?.(s);
  }
}
