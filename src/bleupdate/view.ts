// The DOM for "Update a T-Deck over Bluetooth": four numbered cards, driven by the machine's
// snapshots. Every string from the device or the file is set as text (`h()` only creates text
// nodes) and goes through `q()` first; nothing here builds HTML.
//
// Accessibility (UX doc, WCAG 2.2 AA): one polite `role="status"` line and persistent
// `role="alert"` paragraphs that are never re-created (so live regions work); focus moves to the
// message heading when a state replaces what the user was acting on, and stays put while
// uploading; gated controls use `aria-disabled` plus a visible hint; the countdown is announced
// only at 30 s and 10 s.
import { fill, h } from "../ui/dom";
import { formatSize } from "../ui/format";
import { header } from "../ui/header";
import type { FileView, Phase, Snapshot, UpdateMachine } from "./machine";
import {
  BLOCK_TEXT,
  FILE_PROBLEM_TEXT,
  IDLE_NOTE_TEXT,
  LOCAL_FAILURE_TEXT,
  REASON_TEXT,
  hashGroups,
  isBlockReason,
  mmss,
  newerLabel,
  trustLabel,
  wrongDeviceText,
} from "./messages";
import { q, toHex } from "./protocol";

const SESSION_PHASES: readonly Phase[] = ["uploading", "verifying", "await_decision"];
const AFTER_CONNECT: readonly Phase[] = [
  "connected",
  "uploading",
  "verifying",
  "await_decision",
  "installed",
  "restarting",
  "failed",
  "interrupted",
];

function run(p: Promise<void>): void {
  p.catch((e: unknown) => {
    console.error(e);
  });
}

interface BtnOpts {
  primary?: boolean;
  red?: boolean;
  disabled?: boolean;
  key?: string;
  onClick: () => void;
}

function btn(label: string, o: BtnOpts): HTMLButtonElement {
  const b = h(
    "button",
    {
      type: "button",
      class: ["btn", o.primary === true ? "primary" : "", o.red === true ? "red" : ""]
        .filter(Boolean)
        .join(" "),
      "data-key": o.key,
      "aria-disabled": o.disabled === true ? "true" : null,
    },
    label,
  );
  b.addEventListener("click", () => {
    if (b.getAttribute("aria-disabled") !== "true") o.onClick();
  });
  return b;
}

function fact(dl: HTMLElement, k: string, v: string | HTMLElement): void {
  dl.append(h("dt", {}, k), h("dd", {}, v));
}

function badge(text: string, tone: "ok" | "warn" | "bad"): HTMLElement {
  return h("span", { class: `badge b-${tone}` }, text);
}

/** "Uploading 60%": the live line moves in steps of 10 so a screen reader is not flooded. */
function uploadingText(percent: number): string {
  return `Uploading ${String(Math.floor(percent / 10) * 10)}%`;
}

function statusText(s: Snapshot): string {
  switch (s.phase) {
    case "unsupported":
      return "";
    case "idle":
      return s.note === null ? "No device chosen." : "";
    case "connecting":
    case "pairing":
      if (s.reconnecting !== null) {
        return `The Bluetooth connection dropped. Reconnecting to your T-Deck (try ${String(s.reconnecting.attempt)} of ${String(s.reconnecting.of)})...`;
      }
      return s.phase === "connecting" ? "Connecting to your T-Deck..." : "Waiting for pairing...";
    case "wrong_device":
    case "blocked":
      return "";
    case "connected":
      switch (s.file.kind) {
        case "reading":
          return "Reading the file...";
        case "checking":
          return "Checking the file...";
        case "ready":
          return "File checked. Press Upload when you are ready.";
        default:
          return "Connected. Choose the firmware file.";
      }
    case "uploading":
      return s.progress === null || s.progress.acked === 0
        ? "Starting the upload..."
        : uploadingText(s.progress.percent);
    case "verifying":
      return "Checking the file...";
    case "await_decision":
      return s.announcedLeftS === null
        ? "Confirm on the T-Deck."
        : `${String(s.announcedLeftS)} seconds left to confirm on the T-Deck.`;
    case "installed":
      return s.installedVersion === "" ? "Installed." : `Installed ${q(s.installedVersion)}.`;
    case "restarting":
      return "Installed. The T-Deck is restarting.";
    case "failed":
    case "interrupted":
      return "";
  }
}

function failureText(s: Snapshot): string {
  if (s.failure === null) return "";
  return s.failure.kind === "reason"
    ? REASON_TEXT[s.failure.reason]
    : LOCAL_FAILURE_TEXT[s.failure.local];
}

function interruptedText(s: Snapshot): string {
  if (s.interruptedUpload) {
    const at = s.interruptedAt ?? 0;
    return `The upload was interrupted at ${String(at)}%. Nothing was installed and the running firmware is unchanged. Keep the T-Deck close and try again.`;
  }
  return "The Bluetooth connection was lost. The T-Deck may still be waiting for you: look at its screen. Connect again to follow what happens.";
}

export interface UpdatePage {
  readonly root: HTMLElement;
}

export interface PageOptions {
  /** Shown above the page: this is the simulated T-Deck. */
  demo: boolean;
}

/** Build the page into `root` and keep it in step with `machine`. */
export function mountUpdatePage(
  root: HTMLElement,
  machine: UpdateMachine,
  opts: PageOptions,
): () => void {
  // ---- persistent nodes (live regions and focus targets are never re-created) ----
  const connBody = h("div", { id: "conn" });
  const connErr = h("p", { id: "conn-err", role: "alert" });
  const fileInput = h("input", {
    type: "file",
    id: "file",
    accept: ".ota",
    "aria-describedby": "file-hint file-gate file-err",
    "data-key": "file",
  });
  fileInput.addEventListener("change", () => {
    run(machine.chooseFile(fileInput.files?.[0] ?? null));
  });
  const fileGate = h("p", { id: "file-gate", class: "gate" });
  const fileErr = h("p", { id: "file-err", role: "alert" });
  const sum = h("div", { class: "sum", id: "sum" });
  const uploadBtn = h("button", {
    type: "button",
    class: "btn primary",
    id: "upload",
    "aria-describedby": "status up-gate",
    "data-key": "upload",
  });
  uploadBtn.addEventListener("click", () => {
    if (uploadBtn.getAttribute("aria-disabled") !== "true") run(machine.upload());
  });
  const upGate = h("p", { id: "up-gate", class: "gate" });
  const prog = h("progress", {
    id: "prog",
    max: 100,
    value: 0,
    "aria-label": "Upload progress",
    hidden: true,
  });
  const cancelBtn = btn("Cancel upload", {
    key: "cancel",
    onClick: () => {
      run(machine.cancel());
    },
  });
  cancelBtn.hidden = true;
  const cancelNote = h("p", { class: "gate", role: "alert", id: "cancel-note" });
  const status = h("p", { id: "status", role: "status", "aria-live": "polite" });
  const resultErr = h("p", { id: "result-err", role: "alert" });
  const result = h("div", { id: "result" });

  const card1 = h(
    "section",
    { class: "card", "aria-labelledby": "c1h" },
    h("h2", { id: "c1h" }, "1. Connect"),
    connBody,
    connErr,
  );
  const card2 = h(
    "section",
    { class: "card", "aria-labelledby": "c2h" },
    h("h2", { id: "c2h" }, "2. Choose file"),
    h("label", { for: "file" }, "Firmware file (.ota)"),
    fileInput,
    h(
      "p",
      { id: "file-hint", class: "hint" },
      "Only the header is sent to the T-Deck now. The whole file is sent when you press Upload.",
    ),
    fileGate,
    fileErr,
    sum,
  );
  const card3 = h(
    "section",
    { class: "card", "aria-labelledby": "c3h" },
    h("h2", { id: "c3h" }, "3. Upload"),
    h("div", { class: "btns" }, uploadBtn, cancelBtn),
    upGate,
    cancelNote,
    prog,
  );
  const card4 = h(
    "section",
    { class: "card", "aria-labelledby": "c4h" },
    h("h2", { id: "c4h" }, "4. Status"),
    status,
    resultErr,
    result,
  );

  const main = h(
    "main",
    { class: "band", id: "main" },
    h(
      "div",
      { class: "wrap ble" },
      opts.demo
        ? h("p", { class: "warn" }, "Demo: a simulated T-Deck. Nothing here uses Bluetooth.")
        : null,
      h("h1", {}, "Update a T-Deck over Bluetooth"),
      h(
        "p",
        { class: "lead" },
        "Send a firmware .ota file to your T-Deck over Bluetooth. The file goes from this computer to the T-Deck and nowhere else. The T-Deck checks it and, for files it does not already trust, asks you to confirm on its own screen.",
      ),
      card1,
      card2,
      card3,
      card4,
    ),
  );

  fill(root, header(null, "b", "update"), main);

  // ---- rendering ----
  let prev: Snapshot | null = null;
  let resultHeading: HTMLElement | null = null;
  let connHeading: HTMLElement | null = null;

  function setText(el: HTMLElement, text: string): void {
    if (el.textContent !== text) el.textContent = text;
  }

  /** Rebuild a region only when what it shows changed: a rebuild would drop the focus inside it. */
  function changed(last: readonly unknown[] | null, next: readonly unknown[]): boolean {
    return last === null || next.some((v, i) => v !== last[i]);
  }

  let connKey: readonly unknown[] | null = null;
  function renderConn(s: Snapshot): void {
    const key = [
      s.phase,
      s.note,
      s.deviceName,
      s.wrong,
      s.blocked,
      s.info,
      s.reconnecting?.attempt,
      s.canConnectAgain,
    ];
    if (changed(connKey, key)) {
      connKey = key;
      buildConn(s);
    }
    const noteText =
      s.phase === "idle" && s.note !== null
        ? IDLE_NOTE_TEXT[s.note]
        : s.phase === "wrong_device"
          ? "This device cannot be updated with this page."
          : s.phase === "blocked"
            ? REASON_TEXT[s.blocked ?? "other"]
            : "";
    setText(connErr, noteText);
    card1.toggleAttribute("inert", SESSION_PHASES.includes(s.phase));
  }

  function buildConn(s: Snapshot): void {
    connHeading = null;
    const chooser = (label: string, primary: boolean): HTMLButtonElement =>
      btn(label, {
        primary,
        key: "choose",
        onClick: () => {
          run(machine.choose());
        },
      });
    const body: (HTMLElement | null)[] = [];
    const heading = (text: string, id: string): HTMLElement => {
      const el = h("h3", { id, tabindex: -1 }, text);
      connHeading = el;
      return el;
    };
    switch (s.phase) {
      case "idle":
        body.push(
          h(
            "p",
            { class: "hint" },
            "Chrome will list nearby devices. Pick your T-Deck. If this is your first time, your computer or phone will ask for its Bluetooth PIN.",
          ),
          h(
            "div",
            { class: "btns" },
            s.canConnectAgain
              ? btn("Connect again", {
                  primary: true,
                  key: "connect-again",
                  onClick: () => {
                    run(machine.connectAgain());
                  },
                })
              : null,
            chooser("Choose T-Deck", !s.canConnectAgain),
          ),
          h(
            "p",
            { class: "hint" },
            "Turn Bluetooth on at the T-Deck (swipe down, Bluetooth tile) and keep it close. On Android, location must be on.",
          ),
        );
        break;
      case "connecting":
        body.push(
          h(
            "div",
            { class: "btns" },
            btn(s.reconnecting === null ? "Connecting..." : "Reconnecting...", {
              primary: true,
              disabled: true,
              onClick: () => undefined,
            }),
          ),
        );
        break;
      case "pairing":
        body.push(
          h(
            "div",
            { class: "msg" },
            heading("Waiting for pairing", "pair-h"),
            h(
              "p",
              {},
              "If your computer or phone is asking for the T-Deck's Bluetooth PIN, type it there. The PIN is in Settings, Bluetooth on the T-Deck (press Enter on PIN to show it for 10 seconds).",
            ),
          ),
        );
        break;
      case "wrong_device":
        body.push(
          h(
            "div",
            { class: "msg bad" },
            heading("This device cannot be updated here", "wrong-h"),
            h("p", {}, s.wrong === null ? "" : wrongDeviceText(s.wrong.kind, s.wrong.detail)),
          ),
          h("div", { class: "btns" }, chooser("Choose another device", true)),
        );
        break;
      case "blocked": {
        const r = s.blocked ?? "other";
        const bt = isBlockReason(r) ? BLOCK_TEXT[r] : null;
        const again = r === "pin_default" || r === "pin_restart" || r === "locked" || bt === null;
        body.push(
          h(
            "div",
            { class: "msg bad" },
            heading(bt?.title ?? "The T-Deck cannot take an update now", "blocked-h"),
            h("p", {}, bt?.body ?? REASON_TEXT[r]),
          ),
          h(
            "div",
            { class: "btns" },
            again
              ? btn("Check again", {
                  primary: true,
                  key: "recheck",
                  onClick: () => {
                    run(machine.recheck());
                  },
                })
              : null,
            chooser("Choose T-Deck", !again),
          ),
        );
        break;
      }
      default: {
        const info = s.info;
        if (info === null) break;
        const dl = h("dl", { class: "facts flush" });
        fact(dl, "Device", q(s.deviceName));
        fact(dl, "Board", q(info.board));
        fact(dl, "Role", q(info.role));
        fact(dl, "Version", info.version === "" ? "unknown" : q(info.version));
        fact(dl, "Key", info.flags.hasKey ? toHex(info.otaPubkey.subarray(0, 4)) : "none");
        fact(dl, "PIN", info.flags.pinDefault ? "default (123456)" : "your own");
        if (info.flags.unconfirmed) {
          fact(dl, "Running image", `on trial, ${String(info.unconfirmedS)} s left`);
        }
        const gone = s.phase === "interrupted" || s.phase === "restarting";
        body.push(
          gone ? h("p", {}, badge("Disconnected", "warn")) : null,
          dl,
          h(
            "div",
            { class: "btns" },
            btn("Use a different T-Deck", {
              key: "choose",
              onClick: () => {
                run(machine.choose());
              },
            }),
          ),
        );
      }
    }
    fill(connBody, ...body);
    // The chooser button points at the error, when there is one.
    connBody.querySelector("[data-key=choose]")?.setAttribute("aria-describedby", "conn-err");
  }

  function summary(f: Extract<FileView, { kind: "ready" }>, s: Snapshot): HTMLElement {
    const running = s.info?.version ?? "";
    const dl = h("dl", { class: "facts flush" });
    const t = trustLabel(f.verdict.trust);
    const n = newerLabel(f.verdict.newer);
    fact(dl, "Version", f.verdict.version === "" ? "unknown" : q(f.verdict.version));
    fact(dl, "Trust", badge(t.text, t.tone));
    fact(dl, "Compared to running", badge(n.text, n.tone));
    fact(dl, "Size", formatSize(f.size));
    const out: (HTMLElement | null)[] = [dl];
    const first4 = f.local.sha256.slice(0, 4);
    if (f.downgrade) {
      const unknown = f.verdict.newer === "unknown";
      const same = f.verdict.newer === "same";
      const was = running === "" ? "an unknown version" : q(running);
      out.push(
        h(
          "div",
          { class: "warn danger" },
          h(
            "p",
            {},
            h(
              "strong",
              {},
              unknown ? "Version unknown. " : same ? "Same version. " : "DOWNGRADE. ",
            ),
            unknown
              ? `This file's version could not be compared with the running ${running === "" ? "version" : q(running)}. You will need to confirm on the T-Deck.`
              : same
                ? `This is ${q(f.verdict.version)}, the version the T-Deck already runs. You will need to confirm on the T-Deck.`
                : `This is ${q(f.verdict.version)}, the T-Deck runs ${was}. You will need to confirm on the T-Deck.`,
          ),
        ),
      );
    }
    if (f.verdict.trust !== "signed") {
      out.push(
        h(
          "div",
          { class: "warn" },
          h(
            "p",
            {},
            f.verdict.trust === "unsigned"
              ? "This file is not signed. "
              : "This file is signed by a different key. ",
            `It will only install after you type the first 4 characters of its hash on the T-Deck (${first4}).`,
          ),
        ),
      );
    }
    if (f.needsConfirm) {
      const groups = hashGroups(f.local.sha256.slice(0, 32));
      out.push(
        h(
          "p",
          { class: "hashline" },
          "SHA-256: ",
          ...groups.flatMap((g, i) => [
            i === 0 ? h("strong", {}, g) : g,
            i < groups.length - 1 ? " " : "",
          ]),
          " ...",
        ),
        h(
          "p",
          { class: "hint" },
          `First 4 characters of the hash, to type on the T-Deck: ${first4}.`,
        ),
      );
    }
    return h("div", {}, ...out);
  }

  let sumKey: readonly unknown[] | null = null;
  function renderFile(s: Snapshot): void {
    const gated = s.phase !== "connected";
    const f = s.file;
    const active = f.kind === "reading" || f.kind === "checking";
    fileInput.disabled = gated || active;
    if (f.kind === "none" && fileInput.value !== "") fileInput.value = "";
    setText(
      fileGate,
      !AFTER_CONNECT.includes(s.phase)
        ? "Connect a T-Deck first."
        : gated && SESSION_PHASES.includes(s.phase)
          ? "Wait for the upload to finish."
          : "",
    );
    let err = "";
    if (f.kind === "bad") err = FILE_PROBLEM_TEXT[f.problem];
    if (f.kind === "refused") err = REASON_TEXT[f.reason];
    setText(fileErr, err);
    const key = [f, s.info];
    if (changed(sumKey, key)) {
      sumKey = key;
      if (f.kind === "reading") fill(sum, h("p", { class: "hint" }, "Reading the file..."));
      else if (f.kind === "checking") {
        fill(sum, h("p", { class: "hint" }, "Asking the T-Deck to check the file..."));
      } else if (f.kind === "ready") fill(sum, summary(f, s));
      else fill(sum);
    }
    card2.toggleAttribute("inert", SESSION_PHASES.includes(s.phase));
  }

  function renderUpload(s: Snapshot): void {
    const f = s.file;
    const ready = s.phase === "connected" && f.kind === "ready";
    const anyway = ready && f.downgrade;
    uploadBtn.className = `btn ${anyway ? "red" : "primary"}`;
    setText(
      uploadBtn,
      s.phase === "uploading" ? "Uploading..." : anyway ? "Upload anyway" : "Upload",
    );
    if (ready) uploadBtn.removeAttribute("aria-disabled");
    else uploadBtn.setAttribute("aria-disabled", "true");
    setText(
      upGate,
      s.phase === "connected" && !ready
        ? "Choose a file first."
        : !AFTER_CONNECT.includes(s.phase)
          ? "Connect a T-Deck first."
          : "",
    );
    const showProg = [
      "uploading",
      "verifying",
      "await_decision",
      "installed",
      "restarting",
    ].includes(s.phase);
    prog.hidden = !showProg;
    if (showProg && s.progress !== null) {
      prog.value = s.phase === "installed" || s.phase === "restarting" ? 100 : s.progress.percent;
    }
    cancelBtn.hidden = !s.canCancel;
    setText(cancelNote, s.cancelFailed ? "Could not cancel. Look at the T-Deck screen." : "");
  }

  let resultKey: readonly unknown[] | null = null;
  let countdownEl: HTMLElement | null = null;
  function renderResult(s: Snapshot): void {
    const key = [
      s.phase,
      s.custom,
      s.closedAfterInstall,
      s.reconnectFailed,
      s.canReconnect,
      s.interruptedUpload,
      s.interruptedAt,
      s.installedVersion,
      s.failure,
      s.file,
      s.info,
    ];
    if (changed(resultKey, key)) {
      resultKey = key;
      buildResult(s);
    }
    // The countdown ticks in place: the heading above it keeps the focus.
    if (countdownEl !== null) {
      countdownEl.hidden = s.leftS === null;
      if (s.leftS !== null) setText(countdownEl, `It is discarded in ${mmss(s.leftS)}.`);
    }
    setText(
      resultErr,
      s.phase === "failed" ? failureText(s) : s.phase === "interrupted" ? interruptedText(s) : "",
    );
  }

  function buildResult(s: Snapshot): void {
    resultHeading = null;
    countdownEl = null;
    const heading = (text: string): HTMLElement => {
      const el = h("h3", { id: "result-h", tabindex: -1 }, text);
      resultHeading = el;
      return el;
    };
    const again = (
      label: string,
      key: string,
      fn: () => Promise<void>,
      primary = true,
    ): HTMLElement =>
      btn(label, {
        primary,
        key,
        onClick: () => {
          run(fn());
        },
      });
    const body: (HTMLElement | null)[] = [];
    switch (s.phase) {
      case "await_decision":
        body.push(
          heading("Confirm on the T-Deck"),
          h(
            "p",
            {},
            s.custom && s.file.kind === "ready"
              ? `Look at the T-Deck screen. It shows "Custom firmware" with this version and hash. Type the first 4 characters of the hash (${s.file.local.sha256.slice(0, 4)}), then choose Install & restart or Install, restart later.`
              : "Look at the T-Deck screen and choose what to do with this update.",
          ),
          (countdownEl = h("p", { class: "countdown" })),
          h(
            "p",
            { class: "hint" },
            "The T-Deck ignores keys for the first 1.5 seconds after the screen appears. If you do not want it, choose Discard on the T-Deck.",
          ),
        );
        break;
      case "installed":
        body.push(
          heading("Installed"),
          h(
            "p",
            {},
            `${s.installedVersion === "" ? "Installed." : `Installed ${q(s.installedVersion)}.`} On the T-Deck, choose Restart now to use it, or Later.`,
          ),
          h(
            "p",
            { class: "hint" },
            `The T-Deck keeps working on ${s.info === null || s.info.version === "" ? "the running firmware" : q(s.info.version)} until it restarts.`,
          ),
          s.closedAfterInstall
            ? h(
                "p",
                { class: "hint" },
                "The Bluetooth connection closed. If the T-Deck restarted, that is expected.",
              )
            : null,
          h(
            "div",
            { class: "btns" },
            s.closedAfterInstall
              ? again("Connect again", "reconnect", () => machine.reconnect())
              : again("Choose another file", "recheck", () => machine.recheck()),
          ),
        );
        break;
      case "restarting":
        body.push(
          heading("The T-Deck is restarting"),
          h(
            "p",
            {},
            `${s.installedVersion === "" ? "Installed." : `Installed ${q(s.installedVersion)}.`} The T-Deck is restarting, so this page disconnects. That is expected.`,
          ),
          s.canReconnect
            ? h(
                "div",
                { class: "btns" },
                again("Connect again", "reconnect", () => machine.reconnect()),
              )
            : null,
        );
        break;
      case "failed":
        body.push(
          heading("The update did not finish"),
          h(
            "div",
            { class: "btns" },
            again("Choose a file", "recheck", () => machine.recheck()),
          ),
        );
        break;
      case "interrupted":
        body.push(
          heading("Connection lost"),
          s.reconnectFailed
            ? h("p", {}, "Could not reconnect. Keep the T-Deck close and try again.")
            : null,
          h(
            "div",
            { class: "btns" },
            again(s.interruptedUpload ? "Upload again" : "Connect again", "reconnect", () =>
              machine.reconnect(),
            ),
          ),
        );
        break;
      default:
        break;
    }
    fill(result, ...body);
  }

  /** Move focus when a new state replaces what the user was acting on; never while uploading. */
  function focusAfter(s: Snapshot, before: Snapshot | null): void {
    if (before !== null && before.phase === s.phase) return;
    const focus = (el: HTMLElement | null): void => {
      el?.focus();
    };
    switch (s.phase) {
      case "pairing":
      case "wrong_device":
      case "blocked":
        focus(connHeading);
        return;
      case "await_decision":
      case "installed":
      case "restarting":
      case "failed":
      case "interrupted":
        focus(resultHeading);
        return;
      case "connected":
        // The connect button is gone: the next step gets the focus.
        if (
          before !== null &&
          ["connecting", "pairing", "blocked", "wrong_device"].includes(before.phase)
        ) {
          focus(fileInput.disabled ? uploadBtn : fileInput);
        }
        return;
      case "idle":
        if (before !== null && before.phase !== "idle") {
          focus(connBody.querySelector<HTMLElement>("[data-key=connect-again], [data-key=choose]"));
        }
        return;
      default:
        return;
    }
  }

  function render(s: Snapshot): void {
    renderConn(s);
    renderFile(s);
    renderUpload(s);
    renderResult(s);
    setText(status, statusText(s));
    focusAfter(s, prev);
    prev = s;
  }

  const unsubscribe = machine.subscribe(render);
  render(machine.snapshot);
  return unsubscribe;
}

/** "Use Chrome or Edge": shown instead of the page when the browser has no Web Bluetooth. */
export function mountUnsupported(root: HTMLElement): void {
  fill(
    root,
    header(null, "b", "update"),
    h(
      "main",
      { class: "band", id: "main" },
      h(
        "div",
        { class: "wrap ble" },
        h(
          "section",
          { class: "card empty", "aria-labelledby": "unsupported-h" },
          h("h1", { id: "unsupported-h" }, "Use Chrome or Edge"),
          h(
            "p",
            {},
            "This page talks to your T-Deck over Bluetooth with Web Bluetooth, which this browser does not have. Open it in Chrome or Edge on a computer or Android phone. Firefox and Safari cannot do this.",
          ),
          h(
            "p",
            { class: "small-note" },
            "Nothing was sent and nothing on your T-Deck was touched.",
          ),
        ),
      ),
    ),
  );
}

/** Shown instead of the page when it runs inside another page (clickjacking guard). */
export function mountFramed(root: HTMLElement, href: string): void {
  fill(
    root,
    h(
      "main",
      { class: "band", id: "main" },
      h(
        "div",
        { class: "wrap ble" },
        h(
          "section",
          { class: "card empty", "aria-labelledby": "framed-h" },
          h("h1", { id: "framed-h" }, "Open this page on its own"),
          h(
            "p",
            {},
            "This page will not run inside another page, so nothing can sit on top of the Bluetooth device chooser. Open it directly to update your T-Deck.",
          ),
          h("p", {}, h("a", { href, target: "_top", rel: "noopener" }, "Open the update page")),
        ),
      ),
    ),
  );
}
