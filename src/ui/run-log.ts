// The run panel: title, progress bar, step list and log. Also the RunCtx adapter the ops use.
import type { RunCtx, UserPort } from "../drivers/types";
import { fill, h } from "./dom";

export type RunStatus = "running" | "done" | "stopped" | "failed";

/** What a run reports to the panel. */
export interface RunView {
  begin(title: string, steps: readonly string[]): void;
  startStep(i: number): void;
  /** A run whose steps are not known up front: close the current step and open this one. */
  step(label: string): void;
  endStep(i: number, seconds: number): void;
  /** Close the step that is open, if any, with the time it ran so far (no spinner after). */
  closeStep(): void;
  setProgress(fraction: number): void;
  log(level: "info" | "warn" | "error", text: string): void;
  finish(status: Exclude<RunStatus, "running">): void;
}

export interface RunPanel extends RunView {
  readonly element: HTMLElement;
  /** Called when the user asks to stop; the run honours it between steps. */
  onStop(handler: () => void): void;
  /** Show a message under the progress bar (or clear it with null). `begin` clears it. */
  setNote(content: Node | null): void;
  /** Hide the panel and drop the run it shows. */
  clear(): void;
}

const BADGE: Record<RunStatus, { cls: string; text: string }> = {
  running: { cls: "b-vio", text: "In progress" },
  done: { cls: "b-ok", text: "Done" },
  stopped: { cls: "b-warn", text: "Stopped" },
  failed: { cls: "b-bad", text: "Failed" },
};

export function createRunPanel(): RunPanel {
  const title = h("h2", { id: "run-title", tabindex: "-1" }, "Running");
  const badge = h("span", { class: "badge b-vio", role: "status" }, "In progress");
  const stop = h(
    "button",
    { type: "button", class: "btn small", "data-key": "stop" },
    "Stop after this step",
  );
  const bar = h("i");
  const prog = h(
    "div",
    {
      class: "prog",
      role: "progressbar",
      "aria-labelledby": "run-title",
      "aria-valuemin": 0,
      "aria-valuemax": 100,
      "aria-valuenow": 0,
    },
    bar,
  );
  const steps = h("ol", { class: "steps" });
  // Progress for screen readers: the current step and the outcome, not every percent.
  const live = h("p", { class: "sr-only", id: "run-live", "aria-live": "polite" });
  const note = h("div", { class: "run-note", role: "status" });
  const log = h("div", { class: "log mono", role: "log", tabindex: "0", "aria-label": "Run log" });
  const element = h(
    "section",
    { class: "card run", "aria-labelledby": "run-title", hidden: true },
    h("div", { class: "dev-head" }, title, h("div", { class: "row" }, stop, badge)),
    prog,
    live,
    note,
    steps,
    log,
  );
  let items: HTMLElement[] = [];
  let stepLabels: readonly string[] = [];
  let begun = performance.now();
  let open: number | null = null;
  let stopHandler: () => void = () => undefined;
  stop.addEventListener("click", () => {
    stop.disabled = true;
    stopHandler();
  });

  const setBadge = (s: RunStatus): void => {
    badge.className = `badge ${BADGE[s].cls}`;
    badge.textContent = BADGE[s].text;
  };
  const setProgress = (f: number): void => {
    const pct = Math.round(Math.min(1, Math.max(0, f)) * 100);
    bar.style.width = `${String(pct)}%`;
    prog.setAttribute("aria-valuenow", String(pct));
  };

  /** A step cut short by a stop or a failure: no spinner, no check mark. */
  const haltStep = (i: number): void => {
    const li = items[i];
    if (!li) return;
    li.className = "halted";
    const ic = li.querySelector(".ic");
    const t = li.querySelector(".t");
    if (ic) ic.textContent = "–";
    if (t) t.textContent = `${((performance.now() - begun) / 1000).toFixed(1)} s`;
  };

  return {
    element,
    onStop(handler) {
      stopHandler = handler;
    },
    setNote(content) {
      fill(note, ...(content === null ? [] : [content]));
    },
    clear() {
      element.hidden = true;
      log.textContent = "";
      live.textContent = "";
      note.replaceChildren();
      fill(steps);
      items = [];
      open = null;
    },
    begin(t, labels) {
      element.hidden = false;
      title.textContent = t;
      setBadge("running");
      setProgress(0);
      stop.hidden = false;
      stop.disabled = false;
      live.textContent = `${t} started.`;
      log.textContent = "";
      note.replaceChildren();
      open = null;
      stepLabels = labels;
      items = labels.map((label) =>
        h(
          "li",
          { class: "pending" },
          h("span", { class: "ic" }),
          h("span", {}, label),
          h("span", { class: "t" }),
        ),
      );
      fill(steps, ...items);
      element.scrollIntoView({
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
        block: "nearest",
      });
    },
    startStep(i) {
      const li = items[i];
      if (li) li.className = "now";
      live.textContent = `Now: ${stepLabels[i] ?? ""}`;
    },
    step(label) {
      if (open !== null) this.endStep(open, (performance.now() - begun) / 1000);
      const li = h(
        "li",
        { class: "now" },
        h("span", { class: "ic" }),
        h("span", {}, label),
        h("span", { class: "t" }),
      );
      items.push(li);
      steps.append(li);
      live.textContent = `Now: ${label}`;
      open = items.length - 1;
      begun = performance.now();
    },
    endStep(i, seconds) {
      const li = items[i];
      if (!li) return;
      li.className = "done";
      const ic = li.querySelector(".ic");
      const t = li.querySelector(".t");
      if (ic) ic.textContent = "✓";
      if (t) t.textContent = `${seconds.toFixed(1)} s`;
    },
    closeStep() {
      if (open === null) return;
      this.endStep(open, (performance.now() - begun) / 1000);
      open = null;
    },
    setProgress,
    log(level, text) {
      const line = h("div", { class: level === "info" ? "" : `l-${level}` }, text);
      log.append(line);
      log.scrollTop = log.scrollHeight;
    },
    finish(status) {
      if (open !== null) {
        if (status === "done") this.endStep(open, (performance.now() - begun) / 1000);
        else haltStep(open);
        open = null;
      }
      setBadge(status);
      live.textContent = `${BADGE[status].text}.`;
      stop.hidden = true;
      if (status === "done") setProgress(1);
    },
  };
}

/** Adapt a run panel to the RunCtx the ops and drivers are written against. */
export function makeRunCtx(view: RunView, signal: AbortSignal, ui: UserPort): RunCtx {
  let last: string | null = null;
  return {
    signal,
    ui,
    log: (level, text) => {
      view.log(level, text);
    },
    progress: (p) => {
      if (p.step !== last) {
        last = p.step;
        view.step(p.step);
      }
      view.setProgress(p.total > 0 ? p.done / p.total : 0);
    },
    endStep: () => {
      last = null;
      view.closeStep();
    },
  };
}
