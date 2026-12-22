// The configure page: the settings form and the serial terminal, two views on one connection.
// This file holds the state and the flow; the parts are in the files beside it.
import { FsaError, saveFile } from "../transport/fsa";
import { USB_IDS } from "../transport/usb-ids";
import { roleLabel } from "../drivers/node-version";
import { fill, h } from "../ui/dom";
import { header, pageNav } from "../ui/header";
import { field, lineLimit, type FieldId, type FormRole } from "./fields";
import { createForm, type FormView } from "./form-view";
import { FormModel } from "./model";
import {
  checkBack,
  commandsShown,
  identify,
  readSettings,
  save,
  txMaxFrom,
  type Change,
  type Found,
  type SaveResult,
} from "./node";
import { presetNames } from "./presets";
import { Scrollback } from "./scrollback";
import { SerialSession, type Ports } from "./session";
import { MAX_TEMPLATE_BYTES, makeTemplate, readTemplate } from "./template";
import { createTerminal } from "./terminal-view";
import { actions, askPerson, button, heading } from "./ui";

/** EmberMesh and MeshCore nodes, their bridges and probes. Any other port is behind a second button. */
const NODE_PORTS: SerialPortFilter[] = [
  { usbVendorId: USB_IDS.nrfAppNode.vid },
  { usbVendorId: USB_IDS.esp32s3UsbJtag.vid },
  { usbVendorId: USB_IDS.cp2102.vid },
  // Seeed (the nRF54L15's bridge among them) and boards on Adafruit's core.
  { usbVendorId: USB_IDS.xiaoBootloader.vid },
  { usbVendorId: USB_IDS.techoBootloader.vid },
];

type NodeInfo = Extract<Found, { kind: "node" }>;
type View = "configure" | "terminal";

const DEMO_NOTICE =
  "DEMO: this page talks to a simulated node. Nothing here can connect to or change a real device.";

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : "Something went wrong.";
}

/** The person closed the browser's port list without choosing. */
function isNoChoice(e: unknown): boolean {
  return e instanceof DOMException && e.name === "NotFoundError";
}

export function mountConfigurePage(root: HTMLElement, o: { ports: Ports; demo: boolean }): void {
  const session = new SerialSession(o.ports.serial);
  const log = new Scrollback();
  const body = h("div", {});
  const live = h("p", { class: "sr-only", role: "status" });

  let node: NodeInfo | null = null;
  let model: FormModel | null = null;
  let form: FormView | null = null;
  /** What the form's side is doing; a late step of an older run is dropped. */
  let run = 0;
  let step: "off" | "busy" | "problem" | "edit" | "review" | "saving" | "saved" | "away" = "off";
  let restarting = false;
  /** The terminal sent something that may have changed the settings the form shows. */
  let stale = false;
  let warned = false;
  let view: View = "configure";

  const dirty = (): number => model?.changes().length ?? 0;

  const terminal = createTerminal(log, {
    connect(baud) {
      if (session.state === "lost") resume();
      else {
        o.ports
          .request([])
          .then((port) => session.open(port, baud))
          .catch((e: unknown) => {
            log.note(isNoChoice(e) ? "No port was chosen." : messageOf(e));
          });
      }
    },
    disconnect() {
      disconnect();
    },
    send(line) {
      if (
        !/^(?:.\S\|)?(?:get |ver|board|clock$|power$|stats-|neighbors|filter(?: rate)?$|help)/.test(
          line,
        )
      )
        stale = true;
      return session.send(line);
    },
  });

  // ---- drawing ---------------------------------------------------------------------------

  const say = (text: string): void => {
    live.textContent = text;
  };
  const focusHeading = (): void => {
    if (view === "configure") body.querySelector<HTMLElement>("[data-focus]")?.focus();
  };

  const statusText = (): string => {
    const where =
      node === null || model === null
        ? `Connected at ${String(session.baud)}`
        : `Connected to ${model.base("name") || "a node without a name"} (${node.board}, ${roleLabel(node.role)})`;
    switch (session.state) {
      case "closed":
        return "Not connected";
      case "opening":
        return "Opening the port...";
      case "open":
        return where;
      case "away":
        return "The port went away. Waiting for it to come back...";
      case "lost":
        return "The port went away. Choose it again to carry on.";
    }
  };
  const drawTerminalStatus = (): void => {
    terminal.update({
      state: session.state,
      text: statusText(),
      baud: session.baud,
      limit: node === null ? null : lineLimit(node.role),
    });
  };

  const card = (title: string, text: string, ...rest: HTMLElement[]): void => {
    fill(
      body,
      h(
        "section",
        { class: "card cfg-card" },
        heading("h1", title),
        ...text.split("\n").map((t) => h("p", {}, t)),
        actions(...rest),
      ),
    );
  };
  const openTerminal = (): HTMLElement =>
    button("Open the terminal", { key: "to-terminal" }, () => {
      location.hash = "#terminal";
    });
  const disconnectButton = (): HTMLElement =>
    button("Disconnect", { key: "disconnect" }, disconnect);

  function drawOff(note = ""): void {
    step = "off";
    const open = session.state === "open";
    const start = open
      ? button("Read the node's settings", { key: "connect", primary: true }, () => {
          void readNode();
        })
      : button("Connect", { key: "connect", primary: true }, () => {
          connect(NODE_PORTS);
        });
    fill(
      body,
      h(
        "div",
        { class: "cfg-start" },
        h(
          "div",
          { class: "cfg-lead" },
          heading("h1", "Configure a node over USB"),
          h(
            "p",
            { class: "mute" },
            open
              ? "The terminal has a connection open. This page can use it to read the node's settings."
              : "Plug in a node that already runs EmberMesh. You don't have to say which board it is: the node tells this page its board, role and settings.",
          ),
          start,
          note === "" ? null : h("p", { class: "cfg-stop" }, note),
          h(
            "p",
            { class: "mute small" },
            "Connecting only reads. Nothing on the node changes until you review your changes and save them.",
          ),
          open
            ? null
            : h(
                "p",
                { class: "small" },
                "The node is not in the browser's list? ",
                linkButton("Show every serial port", () => {
                  connect([]);
                }),
              ),
          h(
            "p",
            { class: "small" },
            "No EmberMesh on it yet? ",
            h("a", { href: "/" }, "Install it first"),
            ".",
          ),
        ),
        h(
          "div",
          { class: "cfg-what" },
          h("h2", {}, "What you can set here"),
          h(
            "dl",
            {},
            h("dt", {}, "Repeater"),
            h("dd", {}, "Radio, passwords, position, forwarding and spam rules."),
            h("dt", {}, "Companion"),
            h(
              "dd",
              {},
              "First-time setup: name, radio region, time zone and WiFi. The phone app does the rest.",
            ),
          ),
        ),
      ),
    );
  }

  function linkButton(text: string, onClick: () => void): HTMLElement {
    const b = h("button", { type: "button", class: "linkish" }, text);
    b.addEventListener("click", onClick);
    return b;
  }

  function drawBusy(title: string, text: string): (done: number, total: number) => void {
    step = "busy";
    const bar = h("progress", { "aria-label": title });
    fill(
      body,
      h("section", { class: "card cfg-card" }, heading("h1", title), h("p", {}, text), bar),
    );
    return (done, total) => {
      bar.max = total;
      bar.value = done;
    };
  }

  function drawProblem(found: Exclude<Found, NodeInfo>): void {
    step = "problem";
    const again = button("Try again", { key: "again", primary: true }, () => {
      void readNode();
    });
    const install = h("a", { class: "btn", href: "/" }, "Install EmberMesh");
    switch (found.kind) {
      case "silent":
        card(
          "The node did not answer",
          "It may run other firmware, or it may still be starting. A KISS modem has no text commands, so it never answers here.\nIf an app was using this port, close it, unplug the node and plug it in again.",
          again,
          install,
          openTerminal(),
          disconnectButton(),
        );
        return;
      case "foreign":
        card(
          "This is not EmberMesh",
          `The node answered${found.version === "" ? "" : ` (${found.version})`}, but it does not run EmberMesh. This form only knows EmberMesh's settings.`,
          install,
          openTerminal(),
          disconnectButton(),
        );
        return;
      case "no-form": {
        const role = roleLabel(found.role);
        card(
          `There is no form for ${/^[aeiou]/.test(role) ? "an" : "a"} ${role || "node of this kind"}`,
          found.role === "observer"
            ? "An observer has its own commands. Open the terminal and send help to see them. It keeps this connection."
            : "This page has forms for repeaters and companions. You can type this node's commands in the terminal. It keeps this connection.",
          openTerminal(),
          disconnectButton(),
        );
      }
    }
  }

  function facts(): string {
    if (node === null) return "";
    const role = roleLabel(node.role);
    return `${role.charAt(0).toUpperCase()}${role.slice(1)}. ${node.board}. EmberMesh ${node.version}`;
  }

  function headBar(m: FormModel): HTMLElement {
    const repeater = m.role === "repeater" && step === "edit";
    return h(
      "div",
      { class: "board-bar" },
      h(
        "div",
        { class: "board-id" },
        heading("h1", m.base("name") || "Node without a name"),
        h("p", { class: "board-state" }, facts()),
      ),
      repeater ? button("Load a template", { key: "tpl-load" }, loadTemplate) : null,
      repeater ? button("Save as template", { key: "tpl-save" }, saveTemplate) : null,
      disconnectButton(),
    );
  }

  /** `note` is good news; `stop` is something that went wrong. */
  function drawEdit(note = "", stop = ""): void {
    if (model === null) return;
    const m = model;
    step = "edit";
    form = createForm(m, {
      review: drawReview,
      readAgain: () => {
        void readAgain();
      },
    });
    fill(
      body,
      headBar(m),
      note === "" ? null : h("p", { class: "cfg-live" }, note),
      stop === "" ? null : h("p", { class: "cfg-stop" }, stop),
      m.restartNeeded
        ? h(
            "div",
            { class: "cfg-fresh" },
            h("b", {}, "The node needs a restart. "),
            "What you saved for the radio or WiFi starts after it.",
            actions(button("Restart the node", { key: "restart" }, () => void restart())),
          )
        : null,
      form.element,
    );
    if (note !== "" || stop !== "") say(`${note} ${stop}`.trim());
  }

  function changeList(
    m: FormModel,
    changes: readonly Change[],
    stateOf: (c: Change) => string,
  ): HTMLElement {
    return h(
      "ul",
      { class: "cfg-changes" },
      ...changes.map((c) =>
        h(
          "li",
          {},
          h("b", {}, field(c.id).label),
          h(
            "span",
            { class: "what" },
            h("span", { class: "mute" }, `${m.words(c.id, m.base(c.id), true)} to `),
            m.words(c.id, c.value, false),
          ),
          h("span", { class: "when" }, stateOf(c)),
        ),
      ),
    );
  }

  function drawReview(): void {
    if (model === null) return;
    const m = model;
    const changes = m.changes();
    const restartAfter = m.needsRestart(changes);
    step = "review";
    fill(
      body,
      headBar(m),
      h(
        "section",
        { class: "cfg-review" },
        heading(
          "h2",
          changes.length === 1 ? "Save 1 change?" : `Save ${String(changes.length)} changes?`,
        ),
        h(
          "p",
          { class: "mute" },
          `The node saves each one as it arrives.${restartAfter ? " Some need a restart, which comes next." : " No restart is needed."}`,
        ),
        changeList(m, changes, (c) => (field(c.id).restart === true ? "After restart" : "At once")),
        h(
          "details",
          {},
          h("summary", {}, "Commands sent to the node"),
          h(
            "pre",
            { class: "cfg-cmds", tabindex: "0" },
            commandsShown(changes, restartAfter).join("\n"),
          ),
          h(
            "p",
            { class: "small mute" },
            "Passwords are shown as stars. The page puts a short mark such as a7| in front of each command to find its reply, and reads each setting back after it.",
          ),
        ),
        actions(
          button(
            "Save to the node",
            { key: "save", primary: true },
            () => void saveChanges(m, changes),
          ),
          button("Keep editing", { key: "back" }, () => {
            drawEdit();
            focusHeading();
          }),
        ),
      ),
    );
    focusHeading();
  }

  function drawSaved(rows: HTMLElement, m: FormModel, r: SaveResult): void {
    step = "saved";
    const failed = r.failed;
    const restartNow = m.restartNeeded;
    const names = (ids: readonly FieldId[]): string => ids.map((id) => field(id).label).join(", ");
    fill(
      body,
      headBar(m),
      h(
        "section",
        { class: "cfg-review" },
        heading("h2", failed === null ? "Saved" : `Stopped at ${field(failed.id).label}`),
        failed === null
          ? h(
              "p",
              { class: "mute" },
              restartNow
                ? "The node accepted every change. The radio and WiFi changes start after a restart."
                : "The node accepted every change. They are active now.",
            )
          : h(
              "div",
              { class: "cfg-stop" },
              h(
                "p",
                {},
                failed.reply === null
                  ? "The node did not answer, so this change may or may not be saved."
                  : `The node refused it: ${failed.reply || "(empty reply)"}`,
              ),
              h("p", {}, `Saved: ${names(r.saved) || "nothing"}.`),
              h("p", {}, `Not sent: ${names(r.unsent) || "nothing"}.`),
            ),
        r.unconfirmed.length === 0
          ? null
          : h(
              "p",
              { class: "cfg-stop" },
              `The node accepted these, but did not show the new value when asked: ${names(r.unconfirmed.map((u) => u.id))}. Check them in the form.`,
            ),
        rows,
        actions(
          restartNow
            ? button(
                "Restart the node",
                { key: "restart", primary: failed === null },
                () => void restart(),
              )
            : null,
          button(
            failed !== null ? "Back to the form" : restartNow ? "Later" : "Done",
            { key: "done", primary: failed !== null || !restartNow },
            () => {
              drawEdit();
              focusHeading();
            },
          ),
        ),
      ),
    );
    focusHeading();
  }

  function drawAway(): void {
    const wasLost = session.state === "lost";
    step = "away";
    card(
      restarting ? "Restarting the node" : "The connection was lost",
      wasLost
        ? "The node did not come back by itself. Plug it in, then choose its port again."
        : restarting
          ? "The page connects again by itself when the node is back."
          : "Plug the node in again. The page connects by itself when it is back. Passwords you typed have to be typed again.",
      button("Choose the port", { key: "resume", primary: wasLost }, resume),
      disconnectButton(),
    );
  }

  // ---- what the person does --------------------------------------------------------------

  function connect(filters: SerialPortFilter[]): void {
    o.ports.request(filters).then(
      async (port) => {
        drawBusy("Connecting", "Opening the port...");
        focusHeading();
        try {
          await session.open(port, 115200);
        } catch (e) {
          drawOff(messageOf(e));
          focusHeading();
          return;
        }
        await readNode();
      },
      (e: unknown) => {
        drawOff(isNoChoice(e) ? "No port was chosen." : messageOf(e));
        say("No port was chosen.");
      },
    );
  }

  function resume(): void {
    o.ports
      .request([])
      .then((port) => session.resume(port))
      .catch((e: unknown) => {
        if (!isNoChoice(e)) {
          say(messageOf(e));
          log.note(messageOf(e));
        }
      });
  }

  function forget(): void {
    run++;
    node = null;
    model?.undo();
    model = null;
    form = null;
    restarting = false;
    stale = false;
    warned = false;
  }

  function disconnect(): void {
    const go = (): void => {
      forget();
      session.close().catch((e: unknown) => {
        log.note(messageOf(e));
      });
      drawOff();
      focusHeading();
    };
    const n = dirty();
    if (n === 0) go();
    else
      void askPerson(
        "Disconnect without saving?",
        `The form has ${String(n)} unsaved ${n === 1 ? "change" : "changes"}. Disconnecting drops ${n === 1 ? "it" : "them"}.`,
        "Disconnect",
        "Keep editing",
      ).then((yes) => {
        if (yes) go();
      });
  }

  /** Run a step of the conversation with the node; a lost connection is shown by the listener. */
  async function talk(job: (current: () => boolean) => Promise<void>): Promise<void> {
    const mine = ++run;
    const current = (): boolean => mine === run;
    try {
      await job(current);
    } catch (e) {
      if (!current() || session.state !== "open") return;
      if (model !== null) drawEdit("", messageOf(e));
      else drawOff(messageOf(e));
    }
  }

  async function readNode(note = ""): Promise<void> {
    await talk(async (current) => {
      drawBusy("Connecting", "Asking the node what it is...");
      focusHeading();
      // The terminal may have opened the port at another speed.
      if (session.baud !== 115200) await session.changeBaud(115200);
      const found = await identify(session);
      if (!current()) return;
      if (found.kind !== "node") {
        drawProblem(found);
        focusHeading();
        return;
      }
      const progress = drawBusy("Connecting", "Reading the settings...");
      const settings = await readSettings(session, found.role, progress);
      if (!current()) return;
      node = found;
      model = new FormModel(found.role, settings);
      stale = false;
      drawTerminalStatus();
      drawEdit("", note);
      focusHeading();
    });
  }

  /** Read the settings again and keep what the person has changed. */
  async function readAgain(note = ""): Promise<void> {
    const m = model;
    if (m === null) return;
    await talk(async (current) => {
      const progress = drawBusy("Reading the settings again", "Your unsaved changes are kept.");
      focusHeading();
      const settings = await readSettings(session, m.role, progress);
      if (!current()) return;
      stale = false;
      m.update(settings);
      drawTerminalStatus();
      drawEdit(note);
      focusHeading();
    });
  }

  async function saveChanges(m: FormModel, changes: readonly Change[]): Promise<void> {
    await talk(async (current) => {
      step = "saving";
      const states = new Map<FieldId, string>();
      // Built before the save, so it keeps showing what each value was.
      const rows = changeList(m, changes, () => "Waiting");
      const whens = rows.querySelectorAll(".when");
      const mark = (): void => {
        changes.forEach((c, i) => {
          const el = whens[i];
          if (el !== undefined) el.textContent = states.get(c.id) ?? "Waiting";
        });
      };
      fill(body, headBar(m), h("section", { class: "cfg-review" }, heading("h2", "Saving"), rows));
      focusHeading();
      let soFar: readonly FieldId[] = [];
      let r: SaveResult;
      try {
        r = await save(session, changes, (saved) => {
          soFar = saved;
          for (const id of saved) states.set(id, "Saved");
          mark();
        });
      } catch (e) {
        m.saved(changes, { saved: [...soFar], unconfirmed: [] });
        throw e;
      }
      m.saved(changes, r);
      const max = txMaxFrom(r.failed?.reply ?? null);
      if (r.failed?.id === "tx" && max !== null) m.txMax = max;
      if (!current()) return;
      if (r.failed !== null)
        states.set(r.failed.id, r.failed.reply === null ? "No answer" : "Refused");
      for (const id of r.unsent) states.set(id, "Not sent");
      mark();
      drawTerminalStatus();
      drawSaved(rows, m, r);
    });
  }

  async function restart(): Promise<void> {
    const m = model;
    const n = node;
    if (m === null || n === null) return;
    if (
      dirty() > 0 &&
      !(await askPerson(
        "Restart with unsaved changes?",
        "Your unsaved changes stay in the form, except passwords. They are not on the node yet.",
        "Restart",
        "Keep editing",
      ))
    )
      return;
    await talk(async (current) => {
      restarting = true;
      m.dropSecrets();
      drawBusy("Restarting the node", "This takes a few seconds.");
      focusHeading();
      try {
        const reply = await session.restart();
        if (!/^OK\b/.test(reply)) {
          drawEdit("", `The node did not restart: ${reply}`);
          return;
        }
        if (!current()) return;
        drawBusy("Restarting the node", "It is back. Checking the radio...");
        const back = await checkBack(session, n.key);
        if (!current()) return;
        if (back.kind === "other") {
          forget();
          await readNode("This is another node than before. These are its settings.");
          return;
        }
        if (back.kind === "silent") {
          drawEdit("", "The node restarted but does not answer. Unplug it and plug it in again.");
          return;
        }
        m.restarted(back.transmit);
        const on = presetNames(m.base("radio"));
        const settings = on === null ? "your settings" : `the ${on} settings`;
        if (back.transmit === "open")
          drawEdit(`Restarted and checked. The node is transmitting on ${settings}.`);
        else if (back.transmit === null)
          drawEdit("Restarted.", "The node did not say whether it transmits.");
        else
          drawEdit(
            "Restarted.",
            back.transmit === "not configured"
              ? "The node does not transmit yet: choose a region."
              : `The node does not transmit: ${back.transmit}.`,
          );
        focusHeading();
      } finally {
        restarting = false;
      }
    });
  }

  /** The port is back after it went away by itself, or because of a `reboot` from the terminal. */
  async function returned(): Promise<void> {
    const n = node;
    if (n === null) {
      drawOff();
      return;
    }
    await talk(async (current) => {
      drawBusy("Connected again", "Checking that it is the same node...");
      const back = await checkBack(session, n.key);
      if (!current()) return;
      if (back.kind === "silent") {
        forget();
        drawProblem({ kind: "silent" });
      } else if (back.kind === "other") {
        forget();
        await readNode("This is another node than before. These are its settings.");
      } else await readAgain("Connected again. The settings were read again.");
    });
  }

  function saveTemplate(): void {
    if (model === null) return;
    saveFile("repeater-template.json", new TextEncoder().encode(makeTemplate(model.values()))).then(
      () => {
        say("Template saved. It holds no passwords, name, position, owner info or transmit power.");
      },
      (e: unknown) => {
        if (!(e instanceof FsaError && e.code === "E_CANCELLED"))
          drawEdit("", "The template could not be saved.");
      },
    );
  }

  function loadTemplate(): void {
    const input = h("input", { type: "file", accept: ".json,application/json" });
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      if (file === undefined) return;
      // The size is looked at before the file is read into memory.
      const bytes =
        file.size > MAX_TEMPLATE_BYTES
          ? Promise.reject(new Error("This file is too large to be a template."))
          : file.arrayBuffer().then((b) => new Uint8Array(b));
      bytes
        .then((b) => {
          if (model === null || step !== "edit") return;
          const t = readTemplate(b);
          const n = model.apply(t.values);
          drawEdit(
            n === 0
              ? "The form already has everything in this template."
              : `The template changed ${n === 1 ? "1 setting" : `${String(n)} settings`} in the form. Nothing is saved yet.`,
            t.refused.length === 0
              ? ""
              : `Left out, as the value is not valid: ${t.refused.join(", ")}.`,
          );
        })
        .catch((e: unknown) => {
          if (step === "edit") drawEdit("", messageOf(e));
        });
    });
    input.click();
  }

  // ---- the connection --------------------------------------------------------------------

  let wentAway = false;
  session.listen({
    line(l) {
      const row = log.line(l);
      if (row !== null) terminal.answered(row);
    },
    tail(text) {
      log.setTail(text);
    },
    state(s) {
      if (s === "away" || s === "lost" || s === "closed") {
        log.forget();
        log.note(
          s === "closed"
            ? "Disconnected."
            : s === "away"
              ? "The port went away."
              : "The port did not come back.",
        );
      } else if (s === "open") log.note("Connected.");
      drawTerminalStatus();
      if (s === "away" || s === "lost") {
        wentAway = true;
        model?.dropSecrets();
        if (!restarting) run++;
        if (step !== "off" || restarting) drawAway();
      } else if (s === "open" && wentAway) {
        wentAway = false;
        // `restart` goes on by itself; an unused form stays unused.
        if (!restarting && step === "away") void returned();
      } else if (s === "closed") wentAway = false;
      // The start page says whether there is a connection to use.
      if (step === "off") drawOff();
    },
  });

  // ---- the two views ---------------------------------------------------------------------

  const configureView = h("div", {}, body);
  const terminalView = h("div", { hidden: true }, terminal.element);
  const head = header(null, "b", "configure");
  const main = h(
    "main",
    { class: "band", id: "main", tabindex: "-1" },
    h("div", { class: "wrap cfg" }, configureView, terminalView, live),
  );

  function show(next: View, focus: boolean): void {
    view = next;
    configureView.hidden = next !== "configure";
    terminalView.hidden = next !== "terminal";
    head.querySelector(".pagenav")?.replaceWith(pageNav(next));
    document.title = `${next === "terminal" ? "Serial terminal" : "Configure a node over USB"} - EmberMesh Flasher`;
    if (next === "terminal") {
      terminal.shown();
      if (focus) terminalView.querySelector<HTMLElement>("[data-focus]")?.focus();
      return;
    }
    if (step === "off") drawOff();
    if (stale && step === "edit" && session.state === "open") void readAgain();
    if (focus) focusHeading();
  }

  const wanted = (): View => (location.hash === "#terminal" ? "terminal" : "configure");
  addEventListener("hashchange", () => {
    const next = wanted();
    if (next === view) return;
    const n = dirty();
    if (next === "configure" || n === 0 || warned) {
      show(next, true);
      return;
    }
    warned = true;
    void askPerson(
      "You have unsaved changes",
      `The form has ${String(n)} unsaved ${n === 1 ? "change" : "changes"}. They stay in the form while you use the terminal, but the node does not have them yet.`,
      "Open the terminal",
      "Keep editing",
    ).then((yes) => {
      if (yes) show(next, true);
      else history.replaceState(null, "", "#configure");
    });
  });
  addEventListener("beforeunload", (e) => {
    if (dirty() > 0 || step === "saving") e.preventDefault();
  });
  // The browser closes the port with the page; this also drops what is in memory if it is kept.
  addEventListener("pagehide", () => {
    forget();
    session.close().catch(() => undefined);
  });
  addEventListener("pageshow", (e) => {
    if (e.persisted) drawOff();
  });

  fill(
    root,
    head,
    o.demo
      ? h(
          "section",
          { class: "band note demo-note", "aria-label": "Demo" },
          h("div", { class: "wrap" }, h("span", {}, DEMO_NOTICE)),
        )
      : null,
    main,
  );
  drawOff();
  drawTerminalStatus();
  show(wanted(), false);
}

export function demoRole(params: URLSearchParams): FormRole {
  return params.get("role") === "companion" ? "companion" : "repeater";
}

/** The page where there is no Web Serial, or where it must not run. */
export function mountStopped(root: HTMLElement, title: string, ...text: (string | Node)[]): void {
  fill(
    root,
    header(null, "b", "configure"),
    h(
      "main",
      { class: "band", id: "main" },
      h(
        "div",
        { class: "wrap" },
        h("section", { class: "card empty" }, h("h1", {}, title), h("p", {}, ...text)),
      ),
    ),
  );
}
