import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { followRoute, guardLeaving } from "./leave-guard";

let listeners: Map<string, (e: Event) => void>;
let running: boolean;
const reload = vi.fn();
const traverseTo = vi.fn();
let navigation: EventTarget;

beforeEach(() => {
  listeners = new Map();
  running = false;
  traverseTo.mockReturnValue({ committed: Promise.resolve(), finished: Promise.resolve() });
  navigation = Object.assign(new EventTarget(), { currentEntry: { key: "shown" }, traverseTo });
  vi.stubGlobal("window", {
    navigation,
    addEventListener: (type: string, fn: (e: Event) => void) => listeners.set(type, fn),
  });
  vi.stubGlobal("location", { reload });
  guardLeaving(() => running);
});
afterEach(() => {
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

  /** What the browser fires when the person answers its question with Stay. */
  const stay = (): boolean => navigation.dispatchEvent(new Event("navigateerror"));

  it("goes back to the page's history entry when the person stays, without asking again", () => {
    running = true;
    followRoute();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(traverseTo).not.toHaveBeenCalled();
    stay();
    expect(traverseTo).toHaveBeenCalledExactlyOnceWith("shown");
    followRoute(); // the hash change of going back
    expect(reload).toHaveBeenCalledTimes(1);
    followRoute(); // the next link
    expect(reload).toHaveBeenCalledTimes(2);
    stay();
    expect(traverseTo).toHaveBeenCalledTimes(2);
  });

  it("asks again after going back failed", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const gone = Promise.reject(new Error("no such entry"));
    traverseTo.mockReturnValue({ committed: gone, finished: gone });
    running = true;
    followRoute();
    stay();
    await vi.waitFor(() => {
      expect(error).toHaveBeenCalled();
    });
    followRoute();
    expect(reload).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });

  it("just goes to the other route when nothing is running", () => {
    followRoute();
    stay();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(traverseTo).not.toHaveBeenCalled();
  });

  it("does not reload between the views of one page, and stays on the one shown last", () => {
    Object.assign(navigation, { currentEntry: { key: "other view" } });
    followRoute(true);
    expect(reload).not.toHaveBeenCalled();
    running = true;
    followRoute();
    expect(reload).toHaveBeenCalledTimes(1);
    stay();
    expect(traverseTo).toHaveBeenCalledExactlyOnceWith("other view");
    followRoute(true); // the hash change of going back
    followRoute();
    expect(reload).toHaveBeenCalledTimes(2);
  });
});
