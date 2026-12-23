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
import { secretIn } from "./secrets";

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

/** A line from the device. */
export interface DeviceLine {
  text: string;
  /** It answers a command whose reply is a secret, or it can repeat a secret that was sent. */
  secret: boolean;
  /** It answers a command of `ask`, not one that was typed in the terminal. */
  asked?: boolean;
}

export interface SessionListener {
  state?(s: SessionState): void;
  line?(l: DeviceLine): void;
  /** The unfinished last line changed; "" when there is none, or when it could hold a secret. */
  tail?(text: string): void;
}

export interface AskOptions {
  timeoutMs?: number;
  /** Wait this many times as long as usual, as for a second try. */
  patience?: number;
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

/** Two characters, 0 to 9 and a to z. */
const TAGS = 36 * 36;
/** The longest wait that is learned from a slow node, in times of the usual one. */
const MAX_LEARNED = 4;

interface Tagged {
  /** Whether the reply is a secret (`reply`), or the command held one (`typed`). */
  secret: "no" | "reply" | "typed";
  at: number;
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
  /** Tags are used in turn, so a late reply never carries the tag of a newer command. */
  #nextTag = crypto.getRandomValues(new Uint16Array(1))[0] ?? 0;
  /** What was asked with each tag. Kept when the port closes: a reply can still come after that. */
  readonly #tags = new Map<string, Tagged>();
  /** How long this node has shown to need for an answer, with room to spare. */
  #learnedMs = 0;
  /** Counts `open` and `close`, so that an `open` still waiting notices a later one. */
  #turn = 0;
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
    const closing = this.close();
    const turn = this.#turn;
    // Also when the state is "closed" already: the browser may still be closing the port, and
    // opening it again in that time fails.
    await closing;
    if (turn !== this.#turn) throw new SessionError("CLOSED", "The connection is closed.");
    this.#port = port;
    this.#baud = baud;
    this.#reopens = 0;
    this.#learnedMs = 0;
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
      await this.#ended;
      if (this.#abort !== abort) throw gone();
      await this.#connect(abort, 0);
    } catch (e) {
      if (this.#abort === abort) this.#set("lost");
      throw e;
    }
  }

  async close(): Promise<void> {
    this.#turn++;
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
      const at = Date.now();
      const tag = o.untagged === true ? null : this.#newTag();
      if (tag !== null) {
        const typed = secretIn(command) !== null;
        this.#tags.set(tag, {
          secret: typed ? "typed" : o.secretReply === true ? "reply" : "no",
          at,
        });
      }
      const waitMs = Math.max(
        o.timeoutMs ?? this.#times.replyMs * (o.patience ?? 1),
        this.#learnedMs,
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const reply = new Promise<string>((resolve, reject) => {
        this.#waiting = { tag, resolve, reject };
        timer = setTimeout(() => {
          reject(new SessionError("TIMEOUT", "The node did not answer in time."));
        }, waitMs);
      });
      try {
        const write = this.#write(io, (tag === null ? "" : `${tag}|`) + command, o.slowEnter);
        // A device that stops taking data leaves the write pending: the timeout still counts.
        write.catch(() => undefined);
        await Promise.race([write, reply]);
        const answer = await reply;
        this.#learn(at);
        return answer;
      } finally {
        clearTimeout(timer);
        this.#waiting = null;
      }
    });
  }

  /**
   * Send a line as typed in the terminal. Resolves once it is written; replies come as lines.
   * `writing` is called when its turn has come, just before the first byte.
   */
  send(line: string, writing: () => void = () => undefined): Promise<void> {
    const problem = lineProblem(line);
    if (problem !== "") return Promise.reject(new SessionError("BAD_INPUT", problem));
    return this.#enqueue(async (io) => {
      writing();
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
   * reset. The caller asks the node something to see that it is up. `accepted` is called when the
   * node says it will restart; the port may not come back after that.
   */
  async restart(accepted: () => void = () => undefined): Promise<string> {
    const reply = await this.ask("reboot");
    if (!/^OK\b/.test(reply)) return reply;
    accepted();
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
      const line = this.#lineOf(text);
      for (const l of this.#listeners) l.line?.(line);
      this.#match(text);
    }
    // An unfinished line can be the first half of a secret reply: hold it back until it is whole.
    const { tail } = this.#reader;
    const hide = this.#tailHides(tail);
    for (const l of this.#listeners) l.tail?.(hide ? "" : tail);
  }

  #newTag(): string {
    const n = this.#nextTag++ % TAGS;
    return n.toString(36).padStart(2, "0");
  }

  /** A reply that took long, also one that came too late, makes the page wait longer from now on. */
  #learn(since: number): void {
    const took = Math.min(2 * (Date.now() - since), MAX_LEARNED * this.#times.replyMs);
    this.#learnedMs = Math.max(this.#learnedMs, took);
  }

  #lineOf(text: string): DeviceLine {
    let secret = false;
    let asked = false;
    for (const m of text.matchAll(/(-> )?([0-9a-z]{2})\|/g)) {
      const tag = m[2] ?? "";
      const t = this.#tags.get(tag);
      if (t === undefined) continue;
      const isReply = m[1] !== undefined;
      if (isReply) {
        asked = true;
        this.#learn(t.at);
        // Only the first reply says how long it took.
        t.at = Number.POSITIVE_INFINITY;
      }
      // The echo and the reply of a command with a secret; a plain OK has nothing to hide.
      if (t.secret === "typed" && !text.includes(`-> ${tag}|OK`)) secret = true;
      if (t.secret === "reply" && isReply) secret = true;
    }
    return { text, secret, asked };
  }

  #tailHides(tail: string): boolean {
    const secrets = [...this.#tags].filter(([, t]) => t.secret !== "no");
    return (
      (secrets.length > 0 && tail.includes("->")) ||
      secrets.some(([tag, t]) => t.secret === "typed" && tail.includes(`${tag}|`))
    );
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
