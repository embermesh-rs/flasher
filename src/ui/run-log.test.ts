import { describe, expect, it } from "vitest";
import type { UserPort } from "../drivers/types";
import { makeRunCtx, type RunView } from "./run-log";

function viewLog(): { view: RunView; calls: string[] } {
  const calls: string[] = [];
  const view: RunView = {
    begin: () => undefined,
    startStep: () => undefined,
    step: (l) => calls.push(`step ${l}`),
    endStep: () => undefined,
    closeStep: () => calls.push("close"),
    setProgress: () => undefined,
    log: () => undefined,
    finish: () => undefined,
  };
  return { view, calls };
}

describe("makeRunCtx", () => {
  it("endStep closes the open step, so a dialog's wait is not counted in it", () => {
    const { view, calls } = viewLog();
    const ctx = makeRunCtx(view, new AbortController().signal, {} as UserPort);
    ctx.progress({ step: "Reading lfs.bin", done: 1, total: 2 });
    ctx.progress({ step: "Reading lfs.bin", done: 2, total: 2 });
    ctx.endStep?.();
    expect(calls).toEqual(["step Reading lfs.bin", "close"]);
    // The same label after the close opens a new step again.
    ctx.progress({ step: "Reading lfs.bin", done: 1, total: 2 });
    expect(calls).toEqual(["step Reading lfs.bin", "close", "step Reading lfs.bin"]);
  });
});
