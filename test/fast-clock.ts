// A clock for tests of code that waits, with limits meant for a real board. On the real clock such a
// limit also runs out when the machine is busy with something else, and then the test fails.
import { afterEach, beforeEach, vi } from "vitest";

/** The clock stands still while anything runs, and goes on to the next timer as soon as nothing does. */
export function useFastClock(): void {
  beforeEach(() => {
    const toFake = ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] as const;
    vi.useFakeTimers({ toFake: [...toFake] });
    vi.setTimerTickMode("nextTimerAsync");
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}
