// Web Serial transport (FLASHER-DESIGN.md, "transport/serial.ts").
//
// What this relies on, and no more:
// - getPorts() returns the ports already granted and currently attached; open() needs no gesture.
// - "connect" fires for a granted port that re-appears; it bubbles from the port to navigator.serial,
//   so event.target is the port. "disconnect" fires on the port and bubbles the same way.
// - getInfo() gives usbVendorId/usbProductId only. A board that re-enumerates with a new PID is a
//   different, ungranted device, so it needs a picker (ui.pickPort). If an implementation also
//   offers a string `serialNumber` on getInfo(), it is used to tell identical boards apart; where
//   it does not, several matching ports are ambiguous and the picker decides.
// - open() rejects with NetworkError when the port is held by another tab or program, and with
//   InvalidStateError when it is already open here.
import { DeviceError, type DeviceState, type RunCtx } from "../drivers/types";

export type SerialErrorCode =
  | "SERIAL_UNSUPPORTED"
  | "SERIAL_BUSY"
  | "SERIAL_OPEN_FAILED"
  | "SERIAL_LOST"
  | "SERIAL_TIMEOUT"
  | "SERIAL_ABORTED"
  | "SERIAL_IO";

/** The part of navigator.serial the broker uses (also what tests fake). */
export interface SerialLike {
  getPorts(): Promise<SerialPort[]>;
  addEventListener(type: "connect" | "disconnect", listener: (ev: Event) => void): void;
  removeEventListener(type: "connect" | "disconnect", listener: (ev: Event) => void): void;
}

export interface WaitOptions {
  serial?: SerialLike;
  signal?: AbortSignal;
  /** Ports to ignore (the stale pre-reset port object). */
  exclude?: readonly SerialPort[];
  /** Prefer the port whose getInfo() serialNumber equals this, when getInfo() offers one. */
  serialNumber?: string;
  /** What the device state is, for the DeviceError raised. Default "untouched". */
  state?: DeviceState;
}

export interface GetOptions extends WaitOptions {
  /** Text for the picker. */
  purpose?: string;
  /** How long to wait for a "connect" event before asking the user. Default 1500 ms. */
  graceMs?: number;
  /** Called when the user is asked to pick a port. */
  onAsk?: () => void;
}

const POLL_MS = 200;
/** How long releasing a port waits on a write the device never took (see withPort). */
const STUCK_RELEASE_MS = 2000;

function err(
  code: SerialErrorCode,
  message: string,
  state: DeviceState | undefined,
  cause?: unknown,
): DeviceError {
  return new DeviceError(
    code,
    state ?? "untouched",
    message,
    cause === undefined ? undefined : { cause },
  );
}

function defaultSerial(state?: DeviceState): SerialLike {
  if (typeof navigator !== "undefined" && "serial" in navigator) return navigator.serial;
  throw err(
    "SERIAL_UNSUPPORTED",
    "Web Serial is not available in this browser (use Chrome or Edge).",
    state,
  );
}

// A function call, so control-flow analysis does not assume the flag stays as last checked.
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function abortError(state?: DeviceState): DeviceError {
  return err("SERIAL_ABORTED", "Cancelled.", state);
}

/** Resolve after ms, or reject with SERIAL_ABORTED if the signal fires first. */
export function sleep(ms: number, signal?: AbortSignal, state?: DeviceState): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(abortError(state));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(t);
      reject(abortError(state));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Whether a port's USB ids satisfy any filter (an empty list matches everything). */
export function matchesFilters(port: SerialPort, filters: readonly SerialPortFilter[]): boolean {
  if (filters.length === 0) return true;
  const info = port.getInfo();
  return filters.some(
    (f) =>
      (f.usbVendorId === undefined || f.usbVendorId === info.usbVendorId) &&
      (f.usbProductId === undefined || f.usbProductId === info.usbProductId),
  );
}

/** The USB serial number getInfo() offers (not every browser does), or null. */
export function serialNumberOf(port: SerialPort): string | null {
  const info: object = port.getInfo();
  return "serialNumber" in info && typeof info.serialNumber === "string" ? info.serialNumber : null;
}

function isPort(x: unknown): x is SerialPort {
  return (
    typeof x === "object" &&
    x !== null &&
    "getInfo" in x &&
    typeof x.getInfo === "function" &&
    "open" in x &&
    typeof x.open === "function"
  );
}

/** Choose among matching candidates: one, or the one with the wanted serial; else null (ambiguous). */
function choose(candidates: SerialPort[], serialNumber: string | undefined): SerialPort | null {
  if (serialNumber !== undefined) {
    const exact = candidates.filter((p) => serialNumberOf(p) === serialNumber);
    if (exact.length === 1) return exact[0] ?? null;
  }
  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

async function candidatesNow(
  serial: SerialLike,
  filters: readonly SerialPortFilter[],
  exclude: readonly SerialPort[] | undefined,
): Promise<SerialPort[]> {
  const ports = await serial.getPorts();
  return ports.filter((p) => !(exclude?.includes(p) ?? false) && matchesFilters(p, filters));
}

/** Granted ports that match, right now: the single match, or null if none or ambiguous. */
async function findNow(
  serial: SerialLike,
  filters: readonly SerialPortFilter[],
  o: WaitOptions,
): Promise<SerialPort | null> {
  return choose(await candidatesNow(serial, filters, o.exclude), o.serialNumber);
}

/**
 * Wait until a granted port matching `filters` is present (already there, or it fires "connect").
 * Rejects with SERIAL_TIMEOUT after `ms` and SERIAL_ABORTED on the signal.
 */
export async function waitBack(
  filters: readonly SerialPortFilter[],
  ms: number,
  o: WaitOptions = {},
): Promise<SerialPort> {
  const serial = o.serial ?? defaultSerial(o.state);
  if (o.signal?.aborted === true) throw abortError(o.state);
  const existing = await findNow(serial, filters, o);
  if (existing) return existing;

  return new Promise<SerialPort>((resolve, reject) => {
    const finish = (fn: () => void): void => {
      clearInterval(poll);
      clearTimeout(timer);
      serial.removeEventListener("connect", onConnect);
      o.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const recheck = (): void => {
      findNow(serial, filters, o).then(
        (p) => {
          if (p)
            finish(() => {
              resolve(p);
            });
        },
        (e: unknown) => {
          finish(() => {
            reject(err("SERIAL_IO", "Listing serial ports failed.", o.state, e));
          });
        },
      );
    };
    // A connect event is only a hint: re-list so the choice rule (exclude, serial) is applied once.
    const onConnect = (ev: Event): void => {
      if (isPort(ev.target) && !(o.exclude?.includes(ev.target) ?? false)) recheck();
    };
    const onAbort = (): void => {
      finish(() => {
        reject(abortError(o.state));
      });
    };
    serial.addEventListener("connect", onConnect);
    o.signal?.addEventListener("abort", onAbort, { once: true });
    // Some Chromium builds miss connect for a port that re-enumerated; poll as a backstop.
    const poll = setInterval(recheck, POLL_MS);
    const timer = setTimeout(() => {
      finish(() => {
        reject(
          err(
            "SERIAL_TIMEOUT",
            `No matching serial port appeared within ${String(ms)} ms.`,
            o.state,
          ),
        );
      });
    }, ms);
  });
}

/**
 * Wait until `port` has gone away (a "disconnect" on it, or it is no longer in getPorts()).
 * Rejects with SERIAL_TIMEOUT after `ms` and SERIAL_ABORTED on the signal.
 */
export async function waitGone(port: SerialPort, ms: number, o: WaitOptions = {}): Promise<void> {
  const serial = o.serial ?? defaultSerial(o.state);
  if (o.signal?.aborted === true) throw abortError(o.state);
  const gone = async (): Promise<boolean> => !(await serial.getPorts()).includes(port);
  if (await gone()) return;

  return new Promise<void>((resolve, reject) => {
    const finish = (fn: () => void): void => {
      clearInterval(poll);
      clearTimeout(timer);
      port.removeEventListener("disconnect", onDisc);
      o.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onDisc = (): void => {
      finish(resolve);
    };
    const onAbort = (): void => {
      finish(() => {
        reject(abortError(o.state));
      });
    };
    port.addEventListener("disconnect", onDisc);
    o.signal?.addEventListener("abort", onAbort, { once: true });
    const poll = setInterval(() => {
      gone().then(
        (g) => {
          if (g) finish(resolve);
        },
        (e: unknown) => {
          finish(() => {
            reject(err("SERIAL_IO", "Listing serial ports failed.", o.state, e));
          });
        },
      );
    }, POLL_MS);
    const timer = setTimeout(() => {
      finish(() => {
        reject(
          err(
            "SERIAL_TIMEOUT",
            `The serial port did not go away within ${String(ms)} ms.`,
            o.state,
          ),
        );
      });
    }, ms);
  });
}

function isDomError(e: unknown, name: string): boolean {
  return e instanceof Error && e.name === name;
}

/** How long, and how often, an open that reports "busy" is retried. */
export interface BusyRetry {
  /** Total time to keep retrying. 0 or absent: one attempt. */
  ms?: number;
  /** Pause between attempts. Default 250 ms. */
  everyMs?: number;
  signal?: AbortSignal;
}

/**
 * Open a port, turning "held elsewhere" into a clear DeviceError. With `retry.ms`, an open that
 * fails with InvalidStateError or NetworkError (a stale handle of this page or the OS still
 * letting go of the device after a re-enumeration) is tried again for that long; a stale open of
 * this page is closed first.
 */
export async function openPort(
  port: SerialPort,
  options: SerialOptions,
  state?: DeviceState,
  retry: BusyRetry = {},
): Promise<void> {
  const until = Date.now() + (retry.ms ?? 0);
  for (;;) {
    try {
      await openOnce(port, options, state);
      return;
    } catch (e) {
      if (!(e instanceof DeviceError && e.code === "SERIAL_BUSY") || Date.now() >= until) throw e;
      if (isDomError(e.cause, "InvalidStateError")) {
        try {
          await port.close();
        } catch {
          // Streams still locked or already gone; the next attempt reports what is left.
        }
      }
      await sleep(retry.everyMs ?? 250, retry.signal, state);
    }
  }
}

async function openOnce(
  port: SerialPort,
  options: SerialOptions,
  state?: DeviceState,
): Promise<void> {
  try {
    await port.open(options);
  } catch (e) {
    if (isDomError(e, "InvalidStateError")) {
      throw err("SERIAL_BUSY", "The serial port is already open in this page.", state, e);
    }
    if (isDomError(e, "NetworkError")) {
      throw err(
        "SERIAL_BUSY",
        "Could not open the serial port. Another tab or program (a serial monitor, another flasher) is probably using it; close it and retry.",
        state,
        e,
      );
    }
    throw err("SERIAL_OPEN_FAILED", "Could not open the serial port.", state, e);
  }
}

export interface TouchOptions {
  signal?: AbortSignal;
  state?: DeviceState;
  /** Time the port stays open at 1200 baud. Default 100 ms (MeshCore flasher). */
  holdMs?: number;
  /** Time to wait after closing, for the board to reset. Default 1500 ms (MeshCore flasher). */
  settleMs?: number;
}

/**
 * The 1200-baud touch: open at 1200 baud, wait, close, wait. The board then re-enumerates, so
 * `port` is stale afterwards; follow with waitGone and PortBroker.get.
 */
export async function touch1200(port: SerialPort, o: TouchOptions = {}): Promise<void> {
  await openPort(port, { baudRate: 1200 }, o.state);
  try {
    await sleep(o.holdMs ?? 100, o.signal, o.state);
  } finally {
    try {
      await port.close();
    } catch {
      // The touch makes the board reset, so it may drop off the bus before close() returns.
      // That is the expected outcome, not a failure; waitGone checks that it really left.
    }
  }
  await sleep(o.settleMs ?? 1500, o.signal, o.state);
}

export class PortBroker {
  readonly #serial: SerialLike | undefined;

  constructor(serial?: SerialLike) {
    this.#serial = serial;
  }

  /** `waitGone` on this broker's serial. */
  waitGone(port: SerialPort, ms: number, o: WaitOptions = {}): Promise<void> {
    return waitGone(port, ms, { ...o, serial: o.serial ?? this.#serial });
  }

  /** `waitBack` on this broker's serial: unlike `get`, it never asks the user. */
  waitBack(
    filters: readonly SerialPortFilter[],
    ms: number,
    o: WaitOptions = {},
  ): Promise<SerialPort> {
    return waitBack(filters, ms, { ...o, serial: o.serial ?? this.#serial });
  }

  /**
   * A port matching `filters`: a granted one if there is exactly one (or one with the wanted serial
   * number), else one that appears within graceMs, else the user's pick via ctx.ui.pickPort.
   */
  async get(
    filters: SerialPortFilter[],
    ctx: Pick<RunCtx, "signal" | "ui">,
    o: GetOptions = {},
  ): Promise<SerialPort> {
    const serial = o.serial ?? this.#serial ?? defaultSerial(o.state);
    const signal = o.signal ?? ctx.signal;
    const wo: WaitOptions = { ...o, serial, signal };
    if (signal.aborted) throw abortError(o.state);

    const granted = await findNow(serial, filters, wo);
    if (granted) return granted;

    try {
      return await waitBack(filters, o.graceMs ?? 1500, wo);
    } catch (e) {
      if (!(e instanceof DeviceError && e.code === "SERIAL_TIMEOUT")) throw e;
    }

    if (isAborted(signal)) throw abortError(o.state);
    o.onAsk?.();
    const port = await ctx.ui.pickPort({ purpose: o.purpose ?? "Select the device", filters });
    if (isAborted(signal)) throw abortError(o.state);
    return port;
  }
}

export interface PortIO {
  /** The next chunk. SERIAL_LOST if the port vanished, SERIAL_TIMEOUT / SERIAL_ABORTED otherwise. */
  read(o?: { timeoutMs?: number; signal?: AbortSignal }): Promise<Uint8Array>;
  write(data: Uint8Array): Promise<void>;
}

export interface WithPortOptions {
  baudRate: number;
  signal?: AbortSignal;
  state?: DeviceState;
  /** Retry an open that reports SERIAL_BUSY for this long (ms). Default: no retry. */
  busyRetryMs?: number;
}

/**
 * Open `port`, run `fn` with a reader and writer, and on every path (return, throw, abort, device
 * vanishing) cancel the reader, release both locks, and close the port.
 */
export async function withPort<T>(
  port: SerialPort,
  o: WithPortOptions,
  fn: (io: PortIO) => Promise<T>,
): Promise<T> {
  await openPort(port, { baudRate: o.baudRate }, o.state, {
    ms: o.busyRetryMs ?? 0,
    signal: o.signal,
  });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  const link = { lost: false };
  // Writes not yet taken by the device. One still pending at the end means the device stopped
  // reading (fn gave up on it): then the port is released without waiting for it to drain.
  let writing = 0;
  const onDisc = (): void => {
    link.lost = true;
  };
  port.addEventListener("disconnect", onDisc);
  let result: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    if (!port.readable || !port.writable) {
      throw err("SERIAL_BUSY", "The serial port streams are locked or unavailable.", o.state);
    }
    try {
      reader = port.readable.getReader();
      writer = port.writable.getWriter();
    } catch (e) {
      throw err("SERIAL_BUSY", "The serial port streams are already locked.", o.state, e);
    }
    const r = reader;
    const w = writer;
    // A read stays pending across a timeout so the next read() gets its bytes, not a lost chunk.
    let pending: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
    const io: PortIO = {
      async read(ro = {}) {
        const signal = ro.signal ?? o.signal;
        if (signal?.aborted === true) throw abortError(o.state);
        pending ??= r.read();
        const p = pending;
        let cancel: (() => void) | undefined;
        const gates: Promise<never>[] = [];
        if (signal) {
          gates.push(
            new Promise<never>((_, rej) => {
              const h = (): void => {
                rej(abortError(o.state));
              };
              signal.addEventListener("abort", h, { once: true });
              cancel = (): void => {
                signal.removeEventListener("abort", h);
              };
            }),
          );
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        if (ro.timeoutMs !== undefined) {
          const ms = ro.timeoutMs;
          gates.push(
            new Promise<never>((_, rej) => {
              timer = setTimeout(() => {
                rej(
                  err(
                    "SERIAL_TIMEOUT",
                    `No data from the device within ${String(ms)} ms.`,
                    o.state,
                  ),
                );
              }, ms);
            }),
          );
        }
        let res: ReadableStreamReadResult<Uint8Array>;
        try {
          res = await Promise.race([p, ...gates]);
        } catch (e) {
          if (e instanceof DeviceError) throw e;
          pending = null;
          throw err("SERIAL_LOST", "The device went away while reading.", o.state, e);
        } finally {
          clearTimeout(timer);
          cancel?.();
        }
        pending = null;
        if (res.done) {
          throw err(
            "SERIAL_LOST",
            link.lost ? "The device was unplugged or reset." : "The serial stream ended.",
            o.state,
          );
        }
        return res.value;
      },
      async write(data) {
        writing++;
        try {
          await w.write(data);
        } catch (e) {
          throw err("SERIAL_LOST", "The device went away while writing.", o.state, e);
        } finally {
          writing--;
        }
      },
    };
    result = { ok: true, value: await fn(io) };
  } catch (e) {
    result = { ok: false, error: e };
  }

  const stuck = writing > 0;
  // With a stuck write, abort() and close() may wait for data the device will never take (the
  // abort waits for the write in flight; the OS close waits for the output to drain). Give each
  // a short bound and move on; their late outcome is ignored.
  const settle = async (p: Promise<unknown>): Promise<void> => {
    if (!stuck) {
      await p;
      return;
    }
    p.catch(() => undefined);
    await Promise.race([p, sleep(STUCK_RELEASE_MS)]);
  };
  let closeError: unknown;
  try {
    // cancel() settles any pending read, so releaseLock() cannot be refused for a pending read.
    await reader?.cancel().catch(() => undefined);
    reader?.releaseLock();
    // abort() discards queued data (Web Serial flushes the transmit buffer) and fails the write.
    if (writer) await settle(writer.abort().catch(() => undefined));
    writer?.releaseLock();
  } catch (e) {
    closeError = e;
  }
  port.removeEventListener("disconnect", onDisc);
  try {
    await settle(port.close());
  } catch (e) {
    // A vanished device cannot be closed cleanly; that is not worth reporting on top of a failure.
    if (!link.lost) closeError ??= e;
  }
  if (!result.ok) throw result.error;
  if (closeError !== undefined) {
    throw err("SERIAL_IO", "Releasing the serial port failed.", o.state, closeError);
  }
  return result.value;
}
