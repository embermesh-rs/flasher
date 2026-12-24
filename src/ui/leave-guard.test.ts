import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { followRoute, guardLeaving } from "./leave-guard";

let listeners: Map<string, (e: Event) => void>;
let running: boolean;
const reload = vi.fn();
const replaceState = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  listeners = new Map();
  running = false;
  vi.stubGlobal("window", {
    addEventListener: (type: string, fn: (e: Event) => void) => listeners.set(type, fn),
  });
  vi.stubGlobal("location", { reload });
  vi.stubGlobal("history", { replaceState });
  guardLeaving(() => running);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function leave(): boolean {
  const e = new Event("beforeunload", { cancelable: true });
  listeners.get("beforeunload")?.(e);
  return e.defaultPrevented;
}

describe("leaving the page", () => {
  it("asks while a run is going on, and only then", () => {
    expect(leave()).toBe(false);
    running = true;
    expect(leave()).toBe(true);
    running = false;
    expect(leave()).toBe(false);
  });

  it("puts the address back when the person stays after a link to another route", () => {
    running = true;
    followRoute("https://flasher.test/?demo=1");
    expect(reload).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(replaceState).toHaveBeenCalledWith(null, "", "https://flasher.test/?demo=1");
  });

  it("just goes to the other route when nothing is running", () => {
    followRoute("https://flasher.test/");
    vi.runAllTimers();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(replaceState).not.toHaveBeenCalled();
  });
});
