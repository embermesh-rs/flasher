// What the update page does when it loads. Pure decision plus one wiring function, so the
// clickjacking guard can be tested without a browser.
import { isFramed } from "../ui/framed";
import { initEm, inspectOta } from "../wasm/em";
import type { InspectOta } from "../wasm/ota-inspect";
import { UpdateMachine } from "./machine";
import { webBluetoothTransport, type Transport } from "./transport";
import { mountFramed, mountUnsupported, mountUpdatePage } from "./view";

export { isFramed };

export type BootDecision = "framed" | "unsupported" | "run";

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
  /** Replaces Web Bluetooth only (tests): the file check stays the real one, wasm and all. */
  transport?: Transport | null;
}

/** Start the page. Returns what it did. */
export function boot(env: BootEnv): BootDecision {
  const transport = env.demo?.transport ?? env.transport ?? webBluetoothTransport(env.nav);
  const decision = decideBoot(env.win, transport !== null);
  if (decision === "framed") {
    mountFramed(env.root, env.win.location.href);
    return decision;
  }
  if (decision === "unsupported") {
    mountUnsupported(env.root);
    return decision;
  }
  // The file check is the wasm's. Start loading it now so it is ready by the time a file is
  // chosen; the machine awaits it again before each check, which retries a failed load. The demo
  // has its own inspector and needs none of it.
  const real = env.demo === null || env.demo === undefined;
  if (real) {
    initEm().catch((e: unknown) => {
      console.error(e);
    });
  }
  const machine = new UpdateMachine({
    transport,
    inspect: env.demo?.inspect ?? inspectOta,
    ...(real ? { ready: initEm } : {}),
  });
  mountUpdatePage(env.root, machine, { demo: env.demo !== null && env.demo !== undefined });
  machine.start().catch((e: unknown) => {
    console.error(e);
  });
  return decision;
}
