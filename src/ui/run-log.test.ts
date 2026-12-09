import { afterEach, describe, expect, it, vi } from "vitest";
import type { UserPort } from "../drivers/types";
import { createRunPanel, makeRunCtx, type RunView } from "./run-log";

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

/** Just enough of an element for the run panel: attributes, classes, children, text. */
class El {
  className = "";
  hidden = false;
  disabled = false;
  scrollTop = 0;
  scrollHeight = 0;
  style: Record<string, string> = {};
  kids: (El | string)[] = [];
  own = "";
  constructor(readonly tag: string) {}
  setAttribute(name: string, value: string): void {
    if (name === "class") this.className = value;
  }
  append(...n: (El | string)[]): void {
    this.kids.push(...n);
  }
  replaceChildren(): void {
    this.kids = [];
  }
  addEventListener(): void {}
  scrollIntoView(): void {}
  set textContent(v: string) {
    this.own = v;
    this.kids = [];
  }
  get textContent(): string {
    return this.own + this.kids.map((k) => (typeof k === "string" ? k : k.textContent)).join("");
  }
  find(cls: string): El | undefined {
    for (const k of this.kids) {
      if (typeof k === "string") continue;
      if (k.className.split(" ").includes(cls)) return k;
      const deep = k.find(cls);
      if (deep) return deep;
    }
    return undefined;
  }
  querySelector(sel: string): El | null {
    return this.find(sel.slice(1)) ?? null;
  }
  all(): El[] {
    return this.kids.flatMap((k) => (typeof k === "string" ? [] : [k, ...k.all()]));
  }
}

describe("run panel, end of a run", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  function setup(): { panel: ReturnType<typeof createRunPanel>; spinning: () => number } {
    vi.stubGlobal("document", { createElement: (t: string) => new El(t) });
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const panel = createRunPanel();
    const root = panel.element as unknown as El;
    return { panel, spinning: () => root.all().filter((e) => e.className === "now").length };
  }

  it("stops the spinner of the open step when the run is stopped", () => {
    const { panel, spinning } = setup();
    panel.begin("Installing", []);
    panel.step("install");
    expect(spinning()).toBe(1);
    panel.finish("stopped");
    expect(spinning()).toBe(0);
  });

  it("does the same when the run fails, and a finished run marks its step done", () => {
    const a = setup();
    a.panel.begin("x", []);
    a.panel.step("install");
    a.panel.finish("failed");
    expect(a.spinning()).toBe(0);
    const b = setup();
    b.panel.begin("x", []);
    b.panel.step("install");
    b.panel.finish("done");
    expect(b.spinning()).toBe(0);
    expect((b.panel.element as unknown as El).all().some((e) => e.className === "done")).toBe(true);
  });
});
