// Web Serial shim over the npm `serialport` package, for one device given by its by-id path.
// Semantics follow the Web Serial spec (open({baudRate}), readable/writable streams,
// setSignals, getInfo, close; no setBaudRate). The port object is replaced when the device
// re-enumerates (disconnect on the old one, connect on navigator.serial for the new one), as in
// Chrome.
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { SerialPort as NodeSerialPort } from "serialport";

const SIGNALS_PY = fileURLToPath(new URL("./signals.py", import.meta.url));
const POLL_MS = 20;

function domError(name, message) {
  return new DOMException(message, name);
}

/** Identity of the device node: changes when the device re-enumerates. */
function nodeId(path) {
  try {
    const s = statSync(path);
    return `${s.rdev}:${s.ino}`;
  } catch {
    return null;
  }
}

class Signals {
  #proc;
  #rl;
  #waiting = [];
  constructor(path) {
    this.#proc = spawn("python3", ["-I", SIGNALS_PY, path], { stdio: ["pipe", "pipe", "inherit"] });
    this.#rl = createInterface({ input: this.#proc.stdout });
    this.#rl.on("line", (l) => this.#waiting.shift()?.(l));
    this.#proc.on("exit", () => {
      for (const w of this.#waiting.splice(0)) w("err helper exited");
    });
    this.ready = new Promise((r) => this.#waiting.push(r));
  }
  async set(dtr, rts) {
    await this.ready;
    const res = await new Promise((r) => {
      this.#waiting.push(r);
      this.#proc.stdin.write(`${dtr} ${rts}\n`);
    });
    if (res !== "ok") throw new Error(`setSignals: ${res}`);
  }
  close() {
    this.#proc.stdin.end();
  }
}

/** A `connect` event whose target is the port, as it is in Chrome after bubbling. */
class PortConnectEvent extends Event {
  #port;
  constructor(port) {
    super("connect");
    this.#port = port;
  }
  get target() {
    return this.#port;
  }
}

export class ShimPort extends EventTarget {
  #path;
  #id;
  #sp = null;
  #signals = null;
  #readable = null;
  #writable = null;
  #gone = false;
  /** Bytes moved, for the run summary. */
  stats = { rx: 0, tx: 0, opens: 0 };

  constructor(path, id) {
    super();
    this.#path = path;
    this.#id = id;
  }

  get nodeId() {
    return this.#id;
  }
  get readable() {
    return this.#readable;
  }
  get writable() {
    return this.#writable;
  }
  get connected() {
    return !this.#gone;
  }
  getInfo() {
    // Only Espressif USB-Serial/JTAG is ever offered (checked in FakeSerial).
    return { usbVendorId: 0x303a, usbProductId: 0x1001 };
  }

  /** Called by FakeSerial when the device node vanished. */
  _markGone() {
    if (this.#gone) return;
    this.#gone = true;
    this.#sp?.destroy();
    this.dispatchEvent(new Event("disconnect"));
  }

  async open(options) {
    if (this.#gone) throw domError("NetworkError", "Failed to open serial port.");
    if (this.#sp !== null) throw domError("InvalidStateError", "The port is already open.");
    if (!options || !Number.isInteger(options.baudRate) || options.baudRate <= 0) {
      throw new TypeError("baudRate is required");
    }
    const sp = new NodeSerialPort({
      path: this.#path,
      baudRate: options.baudRate,
      autoOpen: false,
      lock: true,
    });
    try {
      await new Promise((res, rej) => sp.open((e) => (e ? rej(e) : res())));
    } catch (e) {
      throw domError("NetworkError", `Failed to open serial port: ${e.message}`);
    }
    this.stats.opens++;
    this.#sp = sp;
    this.#signals = new Signals(this.#path);
    await this.#signals.ready;
    this.#makeStreams(sp);
  }

  #makeStreams(sp) {
    let ended = false;
    this.#readable = new ReadableStream(
      {
        start: (c) => {
          sp.on("data", (buf) => {
            if (ended) return;
            this.stats.rx += buf.length;
            c.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.length).slice());
            if ((c.desiredSize ?? 1) <= 0) sp.pause();
          });
          sp.on("error", (e) => {
            if (ended) return;
            ended = true;
            c.error(domError("NetworkError", `The device has been lost: ${e.message}`));
          });
          sp.on("close", (e) => {
            if (ended) return;
            ended = true;
            if (e && e.disconnected) {
              c.error(domError("NetworkError", "The device has been lost."));
            } else {
              try {
                c.close();
              } catch {
                // already closed
              }
            }
          });
        },
        pull: () => {
          sp.resume();
        },
        cancel: () => {
          ended = true;
        },
      },
      { highWaterMark: 64 * 1024, size: (c) => c.byteLength },
    );
    this.#writable = new WritableStream({
      write: (chunk) =>
        new Promise((res, rej) => {
          this.stats.tx += chunk.length;
          sp.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length), (e) => {
            if (e) return rej(domError("NetworkError", `The device has been lost: ${e.message}`));
            sp.drain((e2) => (e2 ? rej(domError("NetworkError", e2.message)) : res()));
          });
        }),
    });
  }

  async setSignals(s = {}) {
    if (this.#sp === null) throw domError("InvalidStateError", "The port is not open.");
    if (s.break !== undefined) throw new Error("shim: break is deliberately not supported");
    const f = (v) => (v === undefined ? "-" : v ? "1" : "0");
    await this.#signals.set(f(s.dataTerminalReady), f(s.requestToSend));
  }

  async close() {
    if (this.#sp === null) return;
    if (this.#readable?.locked || this.#writable?.locked) {
      throw new TypeError("Cannot close a port with locked streams (release them first).");
    }
    const sp = this.#sp;
    this.#sp = null;
    this.#readable = null;
    this.#writable = null;
    this.#signals?.close();
    this.#signals = null;
    if (sp.isOpen) await new Promise((res) => sp.close(() => res()));
  }
}

/** navigator.serial for exactly one by-id path; no other path is ever listed or opened. */
export class FakeSerial extends EventTarget {
  #path;
  #port = null;
  #lastId = null;
  #timer = null;
  /** Log of enumeration events: {t, event}. */
  events = [];

  constructor(path) {
    super();
    if (!path.startsWith("/dev/serial/by-id/usb-Espressif_")) {
      throw new Error("shim: refusing a path that is not an Espressif by-id entry");
    }
    this.#path = path;
    this.#poll();
    this.#timer = setInterval(() => this.#poll(), POLL_MS);
    this.#timer.unref();
  }

  #poll() {
    const id = existsSync(this.#path) ? nodeId(this.#path) : null;
    if (id === this.#lastId) return;
    const old = this.#port;
    this.#lastId = id;
    if (old) {
      this.#port = null;
      this.events.push({ t: Date.now(), event: "disconnect" });
      old._markGone();
    }
    if (id !== null) {
      this.#port = new ShimPort(this.#path, id);
      this.events.push({ t: Date.now(), event: "connect" });
      const port = this.#port;
      queueMicrotask(() => {
        this.dispatchEvent(new PortConnectEvent(port));
      });
    }
  }

  async getPorts() {
    this.#poll();
    return this.#port ? [this.#port] : [];
  }

  async requestPort(options) {
    const filters = options?.filters ?? [];
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const [p] = await this.getPorts();
      if (p) {
        const i = p.getInfo();
        if (
          filters.length === 0 ||
          filters.some(
            (f) =>
              (f.usbVendorId === undefined || f.usbVendorId === i.usbVendorId) &&
              (f.usbProductId === undefined || f.usbProductId === i.usbProductId),
          )
        ) {
          return p;
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw domError("NotFoundError", "No port selected by the user.");
  }

  dispose() {
    clearInterval(this.#timer);
  }
}

/** Install `navigator.serial` for the path. */
export function installFakeSerial(path) {
  const serial = new FakeSerial(path);
  Object.defineProperty(globalThis.navigator, "serial", { value: serial, configurable: true });
  return serial;
}
