// The terminal: what the device prints, and a line to type commands in. Works with any serial
// device. Text from the device only ever becomes text nodes, with control characters made visible.
import { FsaError, saveFile } from "../transport/fsa";
import { fill, h, type Child } from "../ui/dom";
import { byteLength, lineProblem } from "./lines";
import type { Row, Scrollback } from "./scrollback";
import { secretIn, weightOf } from "./secrets";
import type { SessionState } from "./session";
import { button, heading } from "./ui";

const SPEEDS = [9600, 57600, 115200, 230400, 460800, 921600];
/** Commands that only read. */
const COMMON = [
  "ver",
  "board",
  "get role",
  "get radio.active",
  "neighbors",
  "clock",
  "filter",
  "stats-core",
];
const MAX_HISTORY = 100;
/** A second Enter this soon after the first is a double-click or a slip, not a decision. */
const TOO_SOON_MS = 500;

export interface TerminalActions {
  /** Called from the click, so a port can be chosen. */
  connect(baud: number): void;
  disconnect(): void;
  /** `writing` is called when the line is about to be written; it can have to wait its turn. */
  send(line: string, writing: () => void): Promise<void>;
}

export interface TerminalView {
  readonly element: HTMLElement;
  /** The connection as the page knows it. `limit` is the node's longest line, or null. */
  update(c: { state: SessionState; text: string; baud: number; limit: number | null }): void;
  /** Forget a command that is typed or waits for its second Enter: it was meant for this node. */
  drop(): void;
  /** The view came into sight. */
  shown(): void;
  /** Something for a screen reader: the answer to the command just sent. */
  answered(row: Row): void;
}

function stamp(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${String(d.getFullYear())}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function createTerminal(log: Scrollback, a: TerminalActions): TerminalView {
  let state: SessionState = "closed";
  let limit: number | null = null;
  const history: string[] = [];
  let at = 0;
  /** The weighty command that was entered once and waits for a second Enter. */
  let asked = "";
  let askedAt = 0;
  let awaiting = false;

  const status = h("p", { class: "mute", role: "status" });
  const spoken = h("p", { class: "sr-only", role: "status" });
  const speed = h(
    "select",
    { id: "baud" },
    ...SPEEDS.map((b) => h("option", { value: b, selected: b === 115200 }, String(b))),
  );
  const connect = button("Connect", { key: "term-connect" }, () => {
    if (state === "closed" || state === "lost") a.connect(Number(speed.value));
    else a.disconnect();
  });

  const times = h("input", { type: "checkbox", checked: true });
  const follow = h("input", { type: "checkbox", checked: true });
  // Not announced as it comes in: a busy node would talk without end. `spoken` has the answers.
  const box = h("div", {
    class: "term-out",
    role: "log",
    "aria-live": "off",
    "aria-label": "Serial output",
    tabindex: "0",
  });
  const tail = h("div", { class: "term-row" });
  times.addEventListener("change", () => {
    box.classList.toggle("no-times", !times.checked);
  });
  follow.addEventListener("change", () => {
    if (follow.checked) box.scrollTop = box.scrollHeight;
  });

  const drawn: { id: number; element: HTMLElement }[] = [];
  let epoch = log.epoch;
  let scheduled = false;
  const draw = (): void => {
    scheduled = false;
    if (epoch !== log.epoch) {
      epoch = log.epoch;
      drawn.length = 0;
      fill(box);
    }
    const first = log.rows[0]?.id ?? Infinity;
    while (drawn[0] !== undefined && drawn[0].id < first) drawn.shift()?.element.remove();
    const last = drawn.at(-1)?.id ?? 0;
    const fresh = log.rows
      .filter((r) => r.id > last)
      .map((r) => {
        const element = h(
          "div",
          { class: `term-row is-${r.kind}` },
          h("span", { class: "term-time" }, r.time),
          h("span", { class: "term-text" }, r.shown),
        );
        drawn.push({ id: r.id, element });
        return element;
      });
    tail.remove();
    box.append(...fresh);
    if (log.tail !== "") {
      fill(tail, h("span", { class: "term-text" }, log.tail));
      box.append(tail);
    }
    if (follow.checked) box.scrollTop = box.scrollHeight;
  };
  // At most once per frame, however fast the device prints.
  log.onChange = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(draw);
  };

  const tool = (label: string, key: string, onClick: () => void): HTMLElement => {
    const b = h("button", { type: "button", class: "term-tool", "data-key": key }, label);
    b.addEventListener("click", onClick);
    return b;
  };
  const say = (text: string): void => {
    spoken.textContent = text;
  };

  const input = h("input", {
    type: "text",
    class: "term-in",
    "aria-label": "Command to send",
    autocomplete: "off",
    autocapitalize: "off",
    spellcheck: "false",
    placeholder: "Type a command and press Enter",
    "data-key": "term-in",
  });
  const syncInput = (): void => {
    // Once a password or key is being typed, the line shows dots.
    input.classList.toggle("secret", secretIn(input.value) !== null);
  };
  const refuse = (text: string): void => {
    log.note(text);
    say(text);
  };

  const run = (command: string): void => {
    if (state !== "open") {
      refuse("Not connected. Press Connect first.");
      return;
    }
    const wrong =
      lineProblem(command) ||
      (limit !== null && byteLength(command) > limit
        ? `This line is too long: the node takes ${String(limit)} characters and drops the rest.`
        : "");
    if (wrong !== "") {
      refuse(wrong);
      return;
    }
    const weight = weightOf(command);
    if (weight !== null && asked === command && Date.now() - askedAt < TOO_SOON_MS) return;
    if (weight !== null && asked !== command) {
      asked = command;
      askedAt = Date.now();
      input.value = command;
      syncInput();
      refuse(`${weight.warning} Press Enter again to send it.`);
      input.focus();
      return;
    }
    asked = "";
    at = 0;
    input.value = "";
    syncInput();
    if (command !== "" && secretIn(command) === null && history[0] !== command) {
      history.unshift(command);
      history.length = Math.min(history.length, MAX_HISTORY);
    }
    say("");
    a.send(command, () => {
      log.sent(command);
      awaiting = true;
    }).catch((e: unknown) => {
      refuse(e instanceof Error ? e.message : "The command could not be sent.");
    });
  };
  const drop = (): void => {
    asked = "";
    at = 0;
    awaiting = false;
    input.value = "";
    syncInput();
  };
  input.addEventListener("input", () => {
    asked = "";
    syncInput();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      // Holding Enter down must not count as the second press.
      if (!e.repeat) run(input.value);
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      if (history.length === 0) return;
      e.preventDefault();
      asked = "";
      at = Math.max(0, Math.min(history.length, at + (e.key === "ArrowUp" ? 1 : -1)));
      input.value = history[at - 1] ?? "";
      syncInput();
    }
  });
  const send = h("button", { type: "button", class: "term-send", "data-key": "term-send" }, "Send");
  send.addEventListener("click", () => {
    run(input.value);
    input.focus();
  });

  const check = (box2: HTMLElement, label: string): Child => h("label", {}, box2, label);
  const element = h(
    "div",
    {},
    h(
      "div",
      { class: "term-head" },
      h("div", { class: "grow" }, heading("h1", "Serial terminal"), status),
      h("div", { class: "row" }, h("label", { for: "baud", class: "mute" }, "Speed"), speed),
      connect,
    ),
    h(
      "div",
      { class: "term" },
      h(
        "div",
        { class: "term-bar" },
        check(times, "Times"),
        check(follow, "Follow new lines"),
        h("span", { class: "grow" }),
        tool("Copy", "term-copy", () => {
          navigator.clipboard.writeText(log.text(times.checked)).then(
            () => {
              say("Copied.");
            },
            () => {
              refuse("The browser did not allow copying.");
            },
          );
        }),
        tool("Save log", "term-save", () => {
          saveFile(
            `serial-log-${stamp(new Date())}.txt`,
            new TextEncoder().encode(log.text(true)),
          ).then(
            () => {
              say("Log saved.");
            },
            (e: unknown) => {
              if (!(e instanceof FsaError && e.code === "E_CANCELLED"))
                refuse("The log could not be saved.");
            },
          );
        }),
        tool("Clear", "term-clear", () => {
          log.clear();
        }),
      ),
      box,
      h("div", { class: "term-line" }, h("span", { "aria-hidden": "true" }, ">"), input, send),
    ),
    spoken,
    h(
      "div",
      { class: "term-foot" },
      h(
        "section",
        { "aria-labelledby": "common-h" },
        h("h2", { id: "common-h" }, "Common commands"),
        h("p", { class: "mute" }, "For EmberMesh and MeshCore nodes. They only read."),
        h(
          "div",
          { class: "row" },
          ...COMMON.map((c) => {
            const b = h("button", { type: "button", class: "btn mono" }, c);
            b.addEventListener("click", () => {
              run(c);
            });
            return b;
          }),
        ),
      ),
      h(
        "section",
        { "aria-labelledby": "know-h" },
        h("h2", { id: "know-h" }, "Good to know"),
        h(
          "p",
          {},
          "This works with any serial device, not only EmberMesh. Connecting sends nothing. Passwords and keys that you type are hidden here and left out of a copy or a saved log.",
        ),
        h(
          "p",
          {},
          "Commands that wipe the node, stop it, remove something, or show a password or key ask for a second Enter. A copy or a saved log can still hold node names and positions, so look through it before you share it.",
        ),
      ),
    ),
  );

  return {
    element,
    drop,
    update(c) {
      // The next connection can be to another node, so nothing half done is carried over.
      if (state === "open" && c.state !== "open") drop();
      state = c.state;
      limit = c.limit;
      if (status.textContent !== c.text) status.textContent = c.text;
      const off = state === "closed";
      speed.disabled = !off;
      if (!off) speed.value = String(c.baud);
      connect.textContent = off ? "Connect" : state === "lost" ? "Choose the port" : "Disconnect";
      connect.classList.toggle("primary", off || state === "lost");
    },
    shown() {
      if (follow.checked) box.scrollTop = box.scrollHeight;
    },
    answered(row) {
      if (!awaiting || !row.safe.includes("->")) return;
      awaiting = false;
      say(row.safe.replace(/^.*?-> ?/, "").slice(0, 200));
    },
  };
}
