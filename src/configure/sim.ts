// SIMULATED NODES for `configure.html?demo=1` and the tests. Nothing here touches a device: the
// port below is an object in this page. It answers in the words of the firmware
// (embermesh src/cli/common.rs and src/cli/roles.rs), so the page runs its real code against it.
import type { FormRole } from "./fields";
import type { Ports } from "./session";

export interface SimOptions {
  /** Answer time of one command. */
  replyMs?: number;
  /** From `reboot` to the port going away, and how long it stays away. */
  rebootMs?: number;
  awayMs?: number;
  /** A log line every so often. 0: none. */
  logMs?: number;
  /** The port is a USB bridge of its own: it stays while the node behind it restarts. */
  bridge?: boolean;
}

/**
 * Whether the next character is echoed as a star. The firmware's own rule and list, which is
 * stricter than this page's (embermesh src/cli_console.rs, `is_secret_entry`).
 */
function isSecretEntry(line: string): boolean {
  const s = line.trimStart();
  return /^(?:password |set (?:wifi\.(?:psk|pwd)|mqtt\d*\.password|uplink\.(?:wifi\.psk|mqtt\.password)|(?:guest|ro)\.password|prv\.key) )/.test(
    s.length > 4 && s[2] === "|" ? s.slice(3) : s,
  );
}

type Reply = string | null;

const FACTORY_RADIO = "869.618,62.5,7,5";

/** The settings and commands of a node, without a port. */
export class SimNode {
  readonly role: string;
  /** The settings by key, in the form a `get` prints them. */
  readonly prefs: Map<string, string>;
  password = "password";
  /** A preset was set on purpose; before that the node does not transmit. */
  configured = false;
  /** What the radio runs. A companion takes a new power only when it starts, a repeater at once. */
  active = FACTORY_RADIO;
  activeTx = "22";
  /** Null: this firmware does not tell how long it has been running. */
  startedAt: number | null = Date.now() - 318_000;
  txMax = 22;
  version = "EmberMesh v1.19.0.1 (Build: 07 Dec 2026)";
  readonly key: string;
  /** Every command it ran, for the tests. */
  readonly ran: string[] = [];

  constructor(role: string, key = "3e2fc4a1".repeat(8)) {
    this.role = role;
    this.key = key;
    this.prefs = new Map([
      ["name", role === "companion" ? key.slice(0, 8).toUpperCase() : "Repeater"],
      ["tx", "22"],
      ["tz.offset", "0.0"],
      ["radio", FACTORY_RADIO],
    ]);
    const more: [string, string][] =
      role === "companion"
        ? [
            ["wifi.ssid", ""],
            ["wifi.enabled", "1"],
            ["wifi.pwd", ""],
          ]
        : [
            ["lat", "0.000000"],
            ["lon", "0.000000"],
            ["owner.info", ""],
            ["path.hash.mode", "1"],
            ["guest.password", ""],
            ["ro.password", ""],
            ["repeat", "on"],
            ["flood.max", "64"],
            ["loop.detect", "moderate"],
            ["flood.advert.interval", "47"],
            ["advert.interval", "0"],
            ["advert.loc", "prefs"],
            ["filter", "on"],
            ["filter rate", "on"],
            ["twin.guard", "on"],
            ["flood.advert.gap", "0"],
            ["flood.rate", "0"],
            ["leds", "on"],
          ];
    for (const [k, v] of more) this.prefs.set(k, v);
  }

  /** Start again with what was saved. */
  boot(): void {
    this.active = this.prefs.get("radio") ?? this.active;
    this.activeTx = this.prefs.get("tx") ?? this.activeTx;
    if (this.startedAt !== null) this.startedAt = Date.now();
  }

  pending(): boolean {
    return this.configured && this.active !== this.prefs.get("radio");
  }

  /** The reply to a line, without `  -> `, or null for none. */
  run(line: string): Reply {
    const tagged = line.length > 4 && line[2] === "|";
    const reply = this.#command(tagged ? line.slice(3) : line);
    return reply === null || !tagged ? reply : line.slice(0, 3) + reply;
  }

  #command(c: string): Reply {
    if (c.trim() === "") return null;
    this.ran.push(c);
    const on = (k: string): string => this.prefs.get(k) ?? "";
    if (c === "get role") return this.role === "observer" ? "observer" : `> ${this.role}`;
    if (this.role === "observer") return "ERR unknown command (type 'help')";
    if (c === "ver") return this.version;
    if (c === "board") return this.role === "companion" ? "Seeed XIAO ESP32-S3" : "RAK 4631";
    if (c === "reboot") return "OK - rebooting";
    if (c === "clock") return "22:34:10 - 22/12/2026 UTC";
    if (c === "get public.key") return `> ${this.key}`;
    if (c === "get prv.key") return `> ${"5a17c0de".repeat(16)}`;
    if (c === "erase") return "File system erase: OK - rebooting";
    if (c === "get radio.active") {
      const label = !this.configured
        ? "not configured"
        : this.pending()
          ? "pending reboot"
          : "open";
      return `> ${this.active} tx=${this.activeTx} tx_enabled=${label === "open" ? "1" : "0"} (${label}) tx_blocked=0 pkt_status_retries=0 rssi_zero=0 dc:forced-off`;
    }
    if (c === "stats-core") {
      if (this.startedAt === null) return "not available";
      const uptime = Math.floor((Date.now() - this.startedAt) / 1000);
      return `{"battery_mv":4012,"uptime_secs":${String(uptime)},"errors":0,"queue_len":0}`;
    }
    if (this.role === "repeater") {
      if (c === "neighbors") return "3e2fc4a1:42:9.50\n22670b91:318:-3.25";
      if (c === "advert")
        return this.configured
          ? this.pending()
            ? "Err - radio change pending, reboot to apply"
            : "OK - Advert sent"
          : "Err - radio not configured";
      if (c === "filter")
        return `> ${on("filter")}, pairs 43/128, dead 7, refused req:1000 anon:234, probes 56, timed out 3`;
      if (c === "filter rate") return `> ${on("filter rate")}, keys 5/32, refused req:12 anon:340`;
      const f = /^filter (rate )?(on|off)$/.exec(c);
      if (f !== null) {
        this.prefs.set(f[1] === undefined ? "filter" : "filter rate", f[2] ?? "on");
        return `OK - ${f[1] === undefined ? "filter" : "rate limit"} ${f[2] ?? ""}`;
      }
    }
    if (c.startsWith("password ")) {
      const v = c.slice(9, 24);
      if (v.trim() === "") return "Error: empty admin password";
      if (v === on("guest.password") || v === on("ro.password"))
        return "Error, must differ from guest and ro passwords";
      this.password = v;
      return `password now: ${v}`;
    }
    const get = /^get (.+)$/.exec(c);
    if (get?.[1] !== undefined) return this.#get(get[1]);
    const set = /^set ([^ ]+) (.*)$/.exec(c);
    if (set?.[1] !== undefined) return this.#set(set[1], set[2] ?? "");
    return "Unknown command";
  }

  #get(k: string): Reply {
    const v = this.prefs.get(k);
    if (v === undefined) return `??: ${k}`;
    if (k === "twin.guard") return `> ${v}, 3 refused`;
    if ((k === "flood.advert.gap" || k === "flood.rate") && v === "0") return "> off";
    if (k === "wifi.ssid" && v === "") return "> (not set)";
    return `> ${v}`;
  }

  #set(k: string, v: string): Reply {
    if (!this.prefs.has(k)) return `unknown config: ${k} ${v}`;
    const n = Number(v);
    switch (k) {
      case "name":
        if (/[[\]\\:,?*]/.test(v)) return "Error: name cannot contain [ ] \\ : , ? *";
        break;
      case "tx":
        if (!(n >= -9 && n <= this.txMax))
          return `Error: range -9 to ${String(this.txMax)} dBm, or default`;
        this.prefs.set(k, String(n));
        if (this.role !== "companion") this.activeTx = String(n);
        return `OK - tx power=${String(n)} dBm`;
      case "radio": {
        const [f = 0, bw, sf, cr] = v.split(",").map(Number);
        if (!(f >= 150 && f <= 960))
          return "Error: freq 150-960, bw 7-500 (a LoRa bandwidth), sf 5-12, cr 5-8, or default";
        this.prefs.set(k, `${f.toFixed(3)},${String(bw)},${String(sf)},${String(cr)}`);
        this.configured = true;
        return "OK - reboot to apply (CAD reset)";
      }
      case "guest.password":
      case "ro.password": {
        const other = this.prefs.get(k === "ro.password" ? "guest.password" : "ro.password");
        if (v !== "" && (v === this.password || v === other))
          return `Error, must differ from admin and ${k === "ro.password" ? "guest" : "ro"} passwords`;
        break;
      }
      case "lat":
      case "lon":
        this.prefs.set(k, (Number.isNaN(n) ? 0 : n).toFixed(6));
        return "OK";
      case "tz.offset":
        this.prefs.set(k, n.toFixed(Number.isInteger(n * 2) ? 1 : 2));
        return "OK";
      case "advert.interval":
        this.prefs.set(k, String(Math.floor(n / 2) * 2));
        return "OK";
      case "repeat":
        this.prefs.set(k, v);
        return `OK - repeat is now ${v.toUpperCase()}`;
      case "wifi.enabled":
        this.prefs.set(k, v);
        return `> wifi.enabled is now ${v} (reboot to apply)`;
      case "wifi.ssid":
        this.prefs.set(k, v);
        return `> wifi.ssid is now ${v} (set wifi.pwd too, then reboot)`;
      case "wifi.pwd":
        this.prefs.set(k, v);
        return "> wifi.pwd updated (reboot to apply)";
    }
    this.prefs.set(k, v);
    return "OK";
  }
}

/** A serial port with a simulated node behind it. */
export class SimPort extends EventTarget {
  readonly connected = true;
  onconnect = null;
  ondisconnect = null;
  readable: ReadableStream<Uint8Array<ArrayBuffer>> | null = null;
  writable: WritableStream<Uint8Array<ArrayBuffer>> | null = null;
  /** The port is plugged in. */
  present = true;
  readonly node: SimNode;
  readonly #o: Required<SimOptions>;
  readonly #enc = new TextEncoder();
  readonly #dec = new TextDecoder();
  #out: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>> | null = null;
  #line = "";
  #log: ReturnType<typeof setInterval> | undefined;
  #started = Date.now();
  /** The node is restarting behind a bridge and hears nothing. */
  #deaf = false;

  constructor(node: SimNode, o: SimOptions = {}) {
    super();
    this.node = node;
    this.#o = { replyMs: 12, rebootMs: 600, awayMs: 1200, logMs: 9000, bridge: false, ...o };
  }

  getInfo(): SerialPortInfo {
    return { usbVendorId: 0x2fe3, usbProductId: this.node.role === "repeater" ? 0x0004 : 0x0006 };
  }
  getSignals(): Promise<SerialInputSignals> {
    return Promise.resolve({
      dataCarrierDetect: false,
      clearToSend: false,
      ringIndicator: false,
      dataSetReady: false,
    });
  }
  setSignals(): Promise<void> {
    return Promise.resolve();
  }
  forget(): Promise<void> {
    return Promise.resolve();
  }

  open(): Promise<void> {
    if (!this.present)
      return Promise.reject(new DOMException("Failed to open serial port.", "NetworkError"));
    if (this.readable !== null)
      return Promise.reject(new DOMException("The port is already open.", "InvalidStateError"));
    this.#line = "";
    this.readable = new ReadableStream({
      start: (c) => {
        this.#out = c;
      },
    });
    this.writable = new WritableStream({
      write: (chunk) => {
        this.#typed(this.#dec.decode(chunk));
      },
    });
    if (this.#o.logMs > 0) {
      this.#log = setInterval(() => {
        const ms = Date.now() - this.#started;
        const at = `${String(Math.floor(ms / 1000)).padStart(3, "0")}.${String(ms % 1000).padStart(3, "0")}`;
        this.emit(`[${at}] INFO em_radio: rx 47 bytes, rssi -98, snr 6.25\r\n`);
      }, this.#o.logMs);
    }
    return Promise.resolve();
  }

  close(): Promise<void> {
    clearInterval(this.#log);
    this.#out = null;
    this.readable = null;
    this.writable = null;
    return Promise.resolve();
  }

  /** Bytes from the node. */
  emit(text: string): void {
    this.emitBytes(this.#enc.encode(text));
  }
  emitBytes(bytes: Uint8Array<ArrayBuffer>): void {
    this.#out?.enqueue(bytes);
  }

  unplug(): void {
    if (!this.present) return;
    this.present = false;
    clearInterval(this.#log);
    this.#out?.error(new DOMException("The device has been lost.", "NetworkError"));
    this.#out = null;
    this.dispatchEvent(new Event("disconnect"));
  }

  /** A line error: the browser ends the stream, but the port stays and can be opened again. */
  lineError(): void {
    this.#out?.error(new DOMException("A break was received.", "BreakError"));
    this.#out = null;
  }

  plugIn(): void {
    this.present = true;
    this.#started = Date.now();
    this.dispatchEvent(new Event("connect"));
  }

  #typed(text: string): void {
    for (const c of text) {
      if (c === "\n") continue;
      if (c !== "\r") {
        if (!this.#deaf) this.emit(isSecretEntry(this.#line) ? "*" : c);
        this.#line += c;
        continue;
      }
      const line = this.#line;
      this.#line = "";
      setTimeout(() => {
        if (this.#deaf) return;
        const reply = this.node.run(line);
        this.emit(`\r\n${reply === null ? "" : `  -> ${reply}\r\n`}`);
        if (reply?.endsWith("rebooting") === true) this.#reboot();
      }, this.#o.replyMs);
    }
  }

  #reboot(): void {
    setTimeout(() => {
      if (this.#o.bridge) this.#deaf = true;
      else this.unplug();
      setTimeout(() => {
        this.node.boot();
        this.#deaf = false;
        if (!this.#o.bridge) this.plugIn();
      }, this.#o.awayMs);
    }, this.#o.rebootMs);
  }
}

/** The demo's stand-in for the browser's serial ports: one simulated node, always chosen. */
export function demoPorts(role: FormRole): Ports {
  /* eslint-disable @typescript-eslint/no-unsafe-class-instance-assignment -- the stand-in has every
     member of SerialPort, and nothing asks whether it is one */
  const port = new SimPort(new SimNode(role));
  return {
    serial: {
      getPorts: () => Promise.resolve(port.present ? [port] : []),
      // The page also looks for the port from time to time, so the demo needs no events.
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    },
    request: () => Promise.resolve(port),
  };
}
