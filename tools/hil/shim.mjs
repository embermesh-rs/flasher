// Web Serial shim over the npm `serialport` package, for one device given by its by-id path.
// Semantics follow the Web Serial spec (open({baudRate}), readable/writable streams,
// setSignals, getInfo, close; no setBaudRate). The port object is replaced when the device
// re-enumerates (disconnect on the old one, connect on navigator.serial for the new one), as in
// Chrome.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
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
  /** Writes handed to the OS and not yet drained (or failed). */
  #writing = 0;
  /** A write was aborted before the device took it (its USB receiver stopped). */
  #stalled = false;
  /** Bytes moved, for the run summary. */
  stats = { rx: 0, tx: 0, opens: 0 };

  #info;

  /** `info`: the USB ids getInfo() reports (default: Espressif USB-Serial/JTAG). */
  constructor(path, id, info = { usbVendorId: 0x303a, usbProductId: 0x1001 }) {
    super();
    this.#path = path;
    this.#id = id;
    this.#info = info;
  }

  get path() {
    return this.#path;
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
    // As in Chrome: vendor and product id only (no serial number).
    return { ...this.#info };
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
    // As Chrome's serial sink: abort() (controller.signal) flushes the transmit buffer and fails
    // the write in flight at once, so a device that stopped reading cannot hold the writer.
    let controller = null;
    this.#stalled = false;
    this.#writable = new WritableStream({
      start: (c) => {
        controller = c;
      },
      write: (chunk) =>
        new Promise((res, rej) => {
          this.stats.tx += chunk.length;
          const signal = controller?.signal;
          if (signal?.aborted) return rej(signal.reason);
          this.#writing++;
          let settled = false;
          const done = (e) => {
            if (settled) return;
            settled = true;
            this.#writing--;
            signal?.removeEventListener("abort", onAbort);
            if (e) rej(e);
            else res();
          };
          const onAbort = () => {
            this.#stalled = true;
            sp.flush(() => undefined);
            done(signal.reason ?? domError("AbortError", "The write was aborted."));
          };
          signal?.addEventListener("abort", onAbort, { once: true });
          sp.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length), (e) => {
            if (e) return done(domError("NetworkError", `The device has been lost: ${e.message}`));
            sp.drain((e2) => done(e2 ? domError("NetworkError", e2.message) : undefined));
          });
        }),
      abort: () =>
        new Promise((res) => {
          if (sp.isOpen) sp.flush(() => res());
          else res();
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
    if (!sp.isOpen) return;
    const closed = new Promise((res) => sp.close(() => res()));
    // After a write the device never took, the kernel's close waits up to closing_wait (30 s)
    // for the output to drain. Do not wait for that: the port is already released here.
    if (this.#writing > 0 || this.#stalled) {
      void closed;
      return;
    }
    await closed;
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

// ---------------------------------------------------------------------------------------------
// One board by its USB serial number (nRF52: app, bootloader and maint ports in turn).

const SERIAL_DIR = "/dev/serial/by-id";
const USB_SERIAL = /^[0-9A-F]{16}$/;

/** The serial in a by-id name `usb-<vendor>_<product>_<S>-ifNN` (xtask's port_serial rule). */
export function portSerial(name) {
  const cut = name.lastIndexOf("-if");
  if (!name.startsWith("usb-") || cut < 0) return null;
  const head = name.slice(4, cut);
  const s = head.slice(head.lastIndexOf("_") + 1);
  return USB_SERIAL.test(s) ? s : null;
}

/** USB vendor, product and serial of a tty, from sysfs (the interface's parent is the device). */
export function usbOfTty(path) {
  const tty = basename(realpathSync(path));
  // path.join would fold "device/.." away before the link is followed: resolve, then go up.
  const dev = dirname(realpathSync(join("/sys/class/tty", tty, "device")));
  const rd = (f) => readFileSync(join(dev, f), "utf8").trim();
  return {
    usbVendorId: Number.parseInt(rd("idVendor"), 16),
    usbProductId: Number.parseInt(rd("idProduct"), 16),
    serialNumber: rd("serial"),
  };
}

/**
 * navigator.serial for one board, chosen by its USB serial number. Only by-id entries whose
 * serial is that number (and whose sysfs serial agrees) are ever seen, so no other board's port
 * can be returned. Permissions work as in Chrome: getPorts() lists only ports granted through
 * requestPort(); a grant is per USB device (vendor, product, serial), so it survives a
 * re-enumeration of the same device but not a change of product id (app, bootloader, maint);
 * "connect" fires only for granted ports.
 */
export class BoardSerial extends EventTarget {
  #serial;
  #log;
  /** by-id name -> { id, port, key } */
  #ports = new Map();
  #timer = null;
  /** Granted USB devices, "vid:pid:serial". */
  grants;
  /** Log of enumeration events: {t, event, name, usb}. */
  events = [];

  /**
   * @param {string} serial the board's USB serial (16 upper-case hex digits)
   * @param {{ log: (l: string) => void, grants?: string[] }} o
   */
  constructor(serial, { log, grants = [] }) {
    super();
    if (!USB_SERIAL.test(serial)) {
      throw new Error("shim: the USB serial must be 16 upper-case hex digits");
    }
    this.#serial = serial;
    this.#log = log;
    this.grants = new Set(grants);
    this.#poll();
    this.#timer = setInterval(() => this.#poll(), POLL_MS);
    this.#timer.unref();
  }

  #names() {
    let all;
    try {
      all = readdirSync(SERIAL_DIR);
    } catch {
      return [];
    }
    return all.filter((n) => portSerial(n) === this.#serial).sort();
  }

  #poll() {
    const seen = new Set();
    for (const name of this.#names()) {
      const path = join(SERIAL_DIR, name);
      const id = existsSync(path) ? nodeId(path) : null;
      if (id === null) continue;
      seen.add(name);
      const cur = this.#ports.get(name);
      if (cur && cur.id === id) continue;
      if (cur) this.#gone(name, cur);
      let usb;
      try {
        usb = usbOfTty(path);
      } catch {
        seen.delete(name);
        continue; // half-enumerated; next poll
      }
      // A by-id name that claims this serial while sysfs disagrees is never offered.
      if (usb.serialNumber !== this.#serial) continue;
      const key = `${usb.usbVendorId.toString(16)}:${usb.usbProductId.toString(16)}:${usb.serialNumber}`;
      const port = new ShimPort(path, id, {
        usbVendorId: usb.usbVendorId,
        usbProductId: usb.usbProductId,
      });
      this.#ports.set(name, { id, port, key });
      this.events.push({ t: Date.now(), event: "connect", name, usb: key });
      const granted = this.grants.has(key);
      this.#log(`usb: connect ${name} (${key})${granted ? " [granted]" : ""}`);
      if (granted) {
        queueMicrotask(() => {
          this.dispatchEvent(new PortConnectEvent(port));
        });
      }
    }
    for (const [name, cur] of this.#ports) if (!seen.has(name)) this.#gone(name, cur);
  }

  #gone(name, cur) {
    this.#ports.delete(name);
    this.events.push({ t: Date.now(), event: "disconnect", name, usb: cur.key });
    this.#log(`usb: disconnect ${name}`);
    cur.port._markGone();
  }

  async getPorts() {
    this.#poll();
    return [...this.#ports.values()].filter((p) => this.grants.has(p.key)).map((p) => p.port);
  }

  /**
   * The Chrome port chooser, answered by the bench: this board's port matching the filters (the
   * -if00 interface first), waited for up to 30 s. Picking grants the device.
   */
  async requestPort(options) {
    const filters = options?.filters ?? [];
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      this.#poll();
      const c = [...this.#ports.entries()]
        .filter(([, p]) => {
          const i = p.port.getInfo();
          return (
            filters.length === 0 ||
            filters.some(
              (f) =>
                (f.usbVendorId === undefined || f.usbVendorId === i.usbVendorId) &&
                (f.usbProductId === undefined || f.usbProductId === i.usbProductId),
            )
          );
        })
        .sort(([a], [b]) => Number(b.endsWith("-if00")) - Number(a.endsWith("-if00")));
      const pick = c[0];
      if (pick) {
        const [name, p] = pick;
        this.grants.add(p.key);
        this.#log(`usb: chooser -> ${name} (${p.key}) granted`);
        return p.port;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw domError("NotFoundError", "No port selected by the user.");
  }

  dispose() {
    clearInterval(this.#timer);
  }
}

/** Install `navigator.serial` for the board with this USB serial. */
export function installBoardSerial(serial, o) {
  const s = new BoardSerial(serial, o);
  Object.defineProperty(globalThis.navigator, "serial", { value: s, configurable: true });
  return s;
}
