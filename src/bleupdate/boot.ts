// What the update page does when it loads. Pure decision plus one wiring function, so the
// clickjacking guard can be tested without a browser.
import { inspectOta } from "../wasm/em";
import type { InspectOta } from "../wasm/ota-inspect";
import { UpdateMachine } from "./machine";
import { webBluetoothTransport, type Transport } from "./transport";
import { mountFramed, mountUnsupported, mountUpdatePage } from "./view";

export type BootDecision = "framed" | "unsupported" | "run";

/**
 * Whether this page may run. It must not run inside another page: with `bluetooth=(self)` in the
 * Permissions-Policy a frame cannot get Bluetooth by itself, but on a host that cannot send
 * headers (the Pages fallback) any site could frame this page with `allow="bluetooth"` and sit
 * invisible controls over the device chooser. Reading `top` from a cross-origin frame is allowed
 * (only its properties are blocked), and anything odd counts as framed.
 */
export function isFramed(win: { readonly top: unknown; readonly self: unknown }): boolean {
  try {
    return win.top !== win.self;
  } catch {
    return true;
  }
}

export function decideBoot(
  win: { readonly top: unknown; readonly self: unknown },
  hasBluetooth: boolean,
): BootDecision {
  if (isFramed(win)) return "framed";
  return hasBluetooth ? "run" : "unsupported";
}

export interface BootEnv {
  win: Window;
  nav: Navigator;
  root: HTMLElement;
  /** Swap in a simulated T-Deck (demo mode). */
  demo?: { transport: Transport; inspect: InspectOta } | null;
}

/** Start the page. Returns what it did. */
export function boot(env: BootEnv): BootDecision {
  const transport = env.demo?.transport ?? webBluetoothTransport(env.nav);
  const decision = decideBoot(env.win, transport !== null);
  if (decision === "framed") {
    mountFramed(env.root, env.win.location.href);
    return decision;
  }
  if (decision === "unsupported") {
    mountUnsupported(env.root);
    return decision;
  }
  const machine = new UpdateMachine({ transport, inspect: env.demo?.inspect ?? inspectOta });
  mountUpdatePage(env.root, machine, { demo: env.demo !== null && env.demo !== undefined });
  machine.start().catch((e: unknown) => {
    console.error(e);
  });
  return decision;
}
