// A running EmberMesh app's USB CLI, per role, for the version query tests. No hardware.
// Byte formats from the firmware sources:
// - server consoles echo each character, then `"\r\n"` and `"  -> <reply>\r\n"`
//   (embermesh/src/cli_console.rs begin_reply/finish_reply);
// - the companion sends `"\r\n=== ZephCore Companion ===\r\n"` at the first printable byte of a
//   session (em-app/src/link/usb_demux.rs BANNER), echoes, then `"\r\n  -> <reply>"` `"\r\n"`
//   (embermesh/src/roles/companion/mod.rs run_console);
// - the observer answers `get role` with `observer`, has no `ver`, and replies
//   `"\r\n  -> <reply>\r\n\r\n"` (embermesh/src/roles/observer/cli.rs finish);
// - the KISS modem never answers text.
import { FakePort, type FakeSerial } from "../../transport/fake-serial";

export type CliRole = "repeater" | "room_server" | "sensor" | "companion" | "observer" | "kiss";

export const VERSION = "EmberMesh v1.19.0.1";
export const BUILD = "7 Dec 2026";

const enc = new TextEncoder();

export class CliPort extends FakePort {
  /** Every complete line the host sent, in order. */
  lines: string[] = [];
  /** Unsolicited log lines sent before each reply (a server console carries the log). */
  logLines: string[] = [];
  /** Reply only after this many ms (0: at once). */
  delayMs = 0;
  /** Split every device write into chunks of this size, to exercise reassembly. */
  chunk = 0;
  #line = "";
  #banner = false;

  constructor(
    readonly role: CliRole,
    owner: FakeSerial,
    pid = role === "repeater" ? 0x0004 : 0x0006,
    readonly version: string = VERSION,
  ) {
    super(0x2fe3, pid, owner);
    owner.attached.add(this);
    owner.granted.add(this);
  }

  override async open(o: SerialOptions): Promise<void> {
    await super.open(o);
    this.#line = "";
    this.#banner = false;
    this.writable = new WritableStream<Uint8Array>({
      write: (chunk) => {
        this.written.push(chunk.slice());
        for (const b of chunk) this.#byte(b);
      },
    });
  }

  #out(s: string): void {
    const send = (): void => {
      if (!this.opened) return;
      const bytes = enc.encode(s);
      const n = this.chunk > 0 ? this.chunk : bytes.length;
      try {
        for (let i = 0; i < bytes.length; i += n) this.push(bytes.slice(i, i + n));
      } catch {
        // the host already cancelled the stream
      }
    };
    if (this.delayMs > 0) setTimeout(send, this.delayMs);
    else send();
  }

  #byte(b: number): void {
    if (this.role === "kiss") return;
    if (b === 0x0d || b === 0x0a) {
      const line = this.#line;
      this.#line = "";
      if (line === "") return;
      this.lines.push(line);
      const reply = this.#run(line);
      const logs = this.logLines.map((l) => `${l}\r\n`).join("");
      if (this.role === "companion") this.#out(`${logs}\r\n  -> ${reply}\r\n`);
      else if (this.role === "observer") this.#out(`${logs}\r\n  -> ${reply}\r\n\r\n`);
      else this.#out(`\r\n${logs}  -> ${reply}\r\n`);
      return;
    }
    if (b < 0x20 || b > 0x7e) return;
    if (this.role === "companion" && !this.#banner) {
      this.#banner = true;
      this.#out("\r\n=== ZephCore Companion ===\r\n");
    }
    this.#line += String.fromCharCode(b);
    this.#out(String.fromCharCode(b)); // echo
  }

  #run(cmd: string): string {
    if (this.role === "observer") {
      if (cmd === "get role") return "observer";
      if (cmd === "get version") return `${this.version} (${BUILD})`;
      return "ERR unknown command (type 'help')";
    }
    if (cmd === "get role") return `> ${this.role}`;
    if (cmd.startsWith("ver")) return `${this.version} (Build: ${BUILD})`;
    return "Unknown command";
  }
}
