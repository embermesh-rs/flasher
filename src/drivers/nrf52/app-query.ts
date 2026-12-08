// Ask a running EmberMesh nRF52 app for its version over its USB serial port, read-only.
//
// Every EmberMesh role on USB takes text CLI lines, so one path serves them all:
// - repeater, room server, sensor, observer: USB "Console" mode, every byte goes to the CLI
//   (fw-nrf/src/lib.rs usb_mode; em-app/src/link/usb_demux.rs). Input in the first 50 ms after
//   DTR rises is discarded (CONSOLE_QUIET_MS), so the first line waits a little longer.
// - companion: USB "Companion" mode takes binary '<' frames *and* text lines; printable input
//   before a session opens a text session with the CLI (usb_demux.rs, Rx::Idle; replies from
//   embermesh/src/roles/companion/mod.rs run_console). The text path is used rather than
//   CMD_DEVICE_QUERY: its RESP_CODE_DEVICE_INFO carries the BLE PIN, is fanned out to a phone
//   connected over BLE as well (em-app/src/link/mod.rs MultiLink), and the query sets the shared
//   app_target_ver (companion/protocol.rs cmd_device_query). The text session touches none of that.
// - KISS modem ("Raw" mode): bytes before a FEND are ignored; text that ends up inside a frame
//   starts with a lowercase letter, KISS port 6 or 7, which the modem ignores (kiss/modem.rs
//   process_frame: port != 0). It never answers, so the query times out.
//
// Commands sent: `get role` (only on PID 0x0006: 0x0004 is always the repeater, fw-nrf wired.rs
// usb_cfg), then `ver` (`get version` on the observer). Both only read. Replies are
// `"\r\n  -> <reply>\r\n"` (embermesh/src/cli_console.rs finish_reply). Opening the CDC port
// does not reset an nRF52 (only a 1200-baud open does), and the port is closed afterwards with
// the app still running.
//
// Nothing read here is logged: the console can carry log lines with node names.
import { sleep, withPort, type PortIO } from "../../transport/serial";
import { parseRole, parseVersionText } from "../node-version";
import type { NodeVersion } from "../types";

export const QUERY_BAUD = 115200;

export interface AppQueryOptions {
  /** Whole query, port open to close. Default 1800 ms. */
  budgetMs?: number;
  /** Wait after opening, before the first line (CONSOLE_QUIET_MS is 50). Default 120 ms. */
  quietMs?: number;
  /** The role is known from the USB ids (PID 0x0004): `get role` is skipped. */
  role?: string | null;
  signal?: AbortSignal;
}

/** The CLI replies (`  -> <text>`) among complete lines of `text`, in order. */
export function cliReplies(text: string): string[] {
  const out: string[] = [];
  const lines = text.split(/\r\n|\r|\n/);
  lines.pop(); // the last piece has no line end yet
  for (const l of lines) {
    const m = /^\s*-> ?(.*)$/.exec(l);
    if (m?.[1] !== undefined) out.push(m[1]);
  }
  return out;
}

const enc = new TextEncoder();

/** Send one command line and wait for its reply line until `deadline`; null on silence. */
async function ask(io: PortIO, cmd: string, deadline: number): Promise<string | null> {
  const dec = new TextDecoder("utf-8", { fatal: false });
  let text = "";
  await io.write(enc.encode(`${cmd}\r`));
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) return null;
    let chunk: Uint8Array;
    try {
      chunk = await io.read({ timeoutMs: left });
    } catch {
      return null;
    }
    text += dec.decode(chunk, { stream: true });
    const [reply] = cliReplies(text);
    if (reply !== undefined) return reply;
    // A node that streams logs without answering must not grow this without bound.
    if (text.length > 16_384) text = text.slice(-1024);
  }
}

/**
 * The node's version and role, or null when it did not answer (silence, a closed or busy port,
 * a cancel). Never throws.
 */
export async function queryAppVersion(
  port: SerialPort,
  o: AppQueryOptions = {},
): Promise<NodeVersion | null> {
  const deadline = Date.now() + (o.budgetMs ?? 1800);
  try {
    return await withPort(
      port,
      o.signal ? { baudRate: QUERY_BAUD, signal: o.signal } : { baudRate: QUERY_BAUD },
      async (io) => {
        await sleep(o.quietMs ?? 120, o.signal);
        let role = o.role ?? null;
        if (o.role === undefined) {
          const r = await ask(io, "get role", deadline);
          // Silence: nothing listens (a KISS modem, a busy node). Do not send more.
          if (r === null) return null;
          role = parseRole(r);
        }
        const v = await ask(io, role === "observer" ? "get version" : "ver", deadline);
        const parsed = v === null ? null : parseVersionText(v);
        if (parsed === null && role === null) return null;
        return {
          product: parsed?.product ?? null,
          version: parsed?.version ?? null,
          build: parsed?.build ?? null,
          role,
        };
      },
    );
  } catch {
    return null;
  }
}
