// The configure page: the settings form and the serial terminal, two views on one connection.
// This file holds the state and the flow; the parts are in the files beside it.
import { FsaError, saveFile } from "../transport/fsa";
import { USB_IDS } from "../transport/usb-ids";
import { roleLabel } from "../drivers/node-version";
import { fill, h, type Child } from "../ui/dom";
import { header, pageNav } from "../ui/header";
import { field, lineLimit, type FieldId, type FormRole } from "./fields";
import { createForm } from "./form-view";
import { isolated, visible } from "./lines";
import { FormModel } from "./model";
import {
  checkBack,
  commandsShown,
  cutOff,
  identify,
  readSettings,
  save,
  startedAfter,
  txMaxFrom,
  type Change,
  type CutSave,
  type Found,
  type SaveResult,
  type Settings,
  type Transmit,
} from "./node";
import { presetNames } from "./presets";
import { onlyReads } from "./secrets";
import { Scrollback } from "./scrollback";
import { SerialSession, SessionError, type Ports } from "./session";
import { MAX_TEMPLATE_BYTES, makeTemplate, readTemplate } from "./template";
import { createTerminal } from "./terminal-view";
import { actions, askPerson, button, heading, shown } from "./ui";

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

/** The firmware waits 2 s after `reboot` before it resets (embermesh docs/cli.md). */
const REBOOT_MS = 3000;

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
  /** What the form's side is doing; a late step of an older run is dropped. */
  let run = 0;
  let step: "off" | "busy" | "problem" | "edit" | "review" | "saving" | "saved" | "away" = "off";
  let restarting = false;
  /** The node said it would restart, and this page has not seen the result yet. */
  let restartDue = false;
  let cutSave: CutSave | null = null;
  /** When the terminal last sent a `reboot`. */
  let rebootSentAt = 0;
  /** The terminal sent something that may have changed the settings the form shows. */
  let stale = false;
  /** The connection was lost since the settings were read: another node may be there now. */
  let unchecked = false;
  let warned = false;
  let view: View = "configure";
  let mounted = false;

  /** Nothing may be saved before the settings were read again. */
  const mustRead = (): boolean => stale || unchecked;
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
    send(line, writing) {
      return session.send(line, () => {
        if (!onlyReads(line)) stale = true;
        if (/reboot/i.test(line)) rebootSentAt = Date.now();
        writing();
      });
    },
  });

  // ---- drawing ---------------------------------------------------------------------------

  const say = (text: string): void => {
    live.textContent = text;
  };
  const focusHeading = (): void => {
    // The last one: a review has its own heading under the name of the node.
    if (view === "configure")
      [...body.querySelectorAll<HTMLElement>("[data-focus]")].at(-1)?.focus();
  };
  /** The focus must not be lost with what it was on: then a keyboard starts at the top again. */
  const keepFocus = (): void => {
    const at = document.activeElement;
    if (mounted && (at === null || at === document.body)) focusHeading();
  };
  /** Show another step of the form's side. */
  const draw = (...children: Child[]): void => {
    fill(body, ...children);
    // What was said about the step before is no longer true.
    live.textContent = "";
    keepFocus();
  };
  const ask = async (...o: Parameters<typeof askPerson>): Promise<boolean> => {
    const yes = await askPerson(...o);
    keepFocus();
    return yes;
  };
  const names = (ids: readonly FieldId[]): string => ids.map((id) => field(id).label).join(", ");

  const statusText = (): string => {
    const where =
      node === null || model === null
        ? `Connected at ${String(session.baud)}`
        : `Connected to ${model.base("name") === "" ? "a node without a name" : isolated(model.base("name"))} (${node.board}, ${roleLabel(node.role)})`;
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
    draw(
      h(
        "section",
        { class: "card cfg-card" },
        heading("h1", title),
        ...text.split("\n").map((t) => h("p", {}, t)),
        actions(...rest),
      ),
    );
    say(`${title}. ${text.replaceAll("\n", " ")}`);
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
    draw(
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
              ? "A port is open. Press the button to read the settings of the node on it."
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
    draw(h("section", { class: "card cfg-card" }, heading("h1", title), h("p", {}, text), bar));
    say(`${title}. ${text}`);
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
        heading("h1", visible(m.base("name")) || "Node without a name"),
        h("p", { class: "board-state" }, facts()),
      ),
      repeater ? button("Load a template", { key: "tpl-load" }, loadTemplate) : null,
      repeater ? button("Save as template", { key: "tpl-save" }, saveTemplate) : null,
      disconnectButton(),
    );
  }

  /** Who can log in to the node once it is on the air. It warns, and does not hold anything up. */
  function airWarning(m: FormModel, texts: readonly string[]): HTMLElement | null {
    return texts.length === 0
      ? null
      : h(
          "div",
          { class: "cfg-fresh" },
          h(
            "b",
            {},
            m.heard ? "Who can log in to this repeater:" : "Before this repeater goes on the air:",
          ),
          ...texts.map((t) => h("p", {}, t)),
        );
  }

  /** `note` is good news; `stop` is something that went wrong, one paragraph for each text. */
  function drawEdit(note = "", ...stop: string[]): void {
    if (model === null) return;
    const m = model;
    step = "edit";
    const wrong = stop.filter((t) => t !== "");
    draw(
      headBar(m),
      note === "" ? null : h("p", { class: "cfg-live" }, note),
      wrong.length === 0
        ? null
        : h("div", { class: "cfg-stop" }, ...wrong.map((t) => h("p", {}, t))),
      m.restartNeeded
        ? h(
            "div",
            { class: "cfg-fresh" },
            h("b", {}, "The node needs a restart. "),
            "Some of what you saved starts after it.",
            ...m.airWarnings().map((t) => h("p", {}, t)),
            actions(button("Restart the node", { key: "restart" }, () => void restart())),
          )
        : null,
      createForm(m, {
        review: drawReview,
        readAgain: () => {
          void readAgain();
        },
      }),
    );
    if (note !== "" || wrong.length > 0) say([note, ...wrong].join(" ").trim());
  }

  /** Back to the form. What the terminal may have changed is read first. */
  function toEdit(): void {
    if (mustRead()) void readAgain();
    else drawEdit();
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
            h("span", { class: "mute" }, shown(m.words(c.id, m.base(c.id), true)), " to "),
            shown(m.words(c.id, c.value, false)),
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
    const restartAfter = changes.some((c) => m.waits(c.id));
    step = "review";
    draw(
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
        changeList(m, changes, (c) => (m.waits(c.id) ? "After restart" : "At once")),
        airWarning(m, m.airWarnings(changes)),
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
          button("Keep editing", { key: "back" }, toEdit),
        ),
      ),
    );
  }

  function drawSaved(rows: HTMLElement, m: FormModel, r: SaveResult): void {
    step = "saved";
    const failed = r.failed;
    const restartNow = m.restartNeeded;
    draw(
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
                ? `The node accepted every change. ${r.saved.some((id) => m.waits(id)) ? `These start after a restart: ${names(r.saved.filter((id) => m.waits(id)))}.` : "What you saved before still waits for a restart."}`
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
                  : "The node refused it: ",
                failed.reply === null ? null : shown(failed.reply || "(empty reply)"),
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
        restartNow ? airWarning(m, m.airWarnings()) : null,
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
            toEdit,
          ),
        ),
      ),
    );
  }

  function drawAway(cut: boolean): void {
    const wasLost = session.state === "lost";
    step = "away";
    const back = wasLost
      ? "The node did not come back by itself. Plug it in, then choose its port again."
      : restarting
        ? "The page connects again by itself when the node is back."
        : `Plug the node in again. The page connects by itself when it is back${node === null ? " and then reads the settings" : ""}.`;
    card(
      restarting ? "Restarting the node" : "The connection was lost",
      cut
        ? `The save was interrupted. When the node is back, this page reads what it saved and tells you.\n${back}`
        : back,
      button("Choose the port", { key: "resume", primary: wasLost }, resume),
      disconnectButton(),
    );
  }

  // ---- what the person does --------------------------------------------------------------

  function connect(filters: SerialPortFilter[]): void {
    o.ports.request(filters).then(
      async (port) => {
        drawBusy("Connecting", "Opening the port...");
        try {
          await session.open(port, 115200);
        } catch (e) {
          drawOff(messageOf(e));
          say(messageOf(e));
          return;
        }
        await readNode();
      },
      (e: unknown) => {
        const text = isNoChoice(e) ? "No port was chosen." : messageOf(e);
        drawOff(text);
        say(text);
        // Back to the button, to try again.
        body.querySelector<HTMLElement>('[data-key="connect"]')?.focus();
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
    restarting = false;
    restartDue = false;
    cutSave = null;
    rebootSentAt = 0;
    terminal.drop();
    stale = false;
    unchecked = false;
    warned = false;
  }

  function disconnect(): void {
    const go = (): void => {
      forget();
      session.close().catch((e: unknown) => {
        log.note(messageOf(e));
      });
      drawOff();
    };
    const n = dirty();
    if (n === 0) go();
    else
      void ask(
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
      // The port failed and is back already. What is at the other end now is not known.
      if (e instanceof SessionError && e.code === "LOST") unchecked = true;
      if (model !== null) drawEdit("", messageOf(e), ...cutSoFar());
      else drawOff(messageOf(e));
    }
  }

  async function readNode(...notes: string[]): Promise<void> {
    await talk(async (current) => {
      drawBusy("Connecting", "Asking the node what it is...");
      // The terminal may have opened the port at another speed.
      if (session.baud !== 115200) await session.changeBaud(115200);
      const found = await identify(session);
      if (!current()) return;
      if (found.kind !== "node") {
        drawProblem(found);
        return;
      }
      const progress = drawBusy("Connecting", "Reading the settings...");
      // Before the read: a command from the terminal during it makes the settings stale again.
      stale = false;
      const settings = await readSettings(session, found.role, progress);
      if (!current()) return;
      node = found;
      model = new FormModel(found.role, settings);
      unchecked = false;
      drawTerminalStatus();
      drawEdit("", ...notes);
    });
  }

  /** What the node says about its radio after a restart: good news, then what is wrong. */
  function restartResult(m: FormModel, transmit: Transmit): [note: string, stop: string] {
    const on = presetNames(m.base("radio"));
    const settings = on === null ? "your settings" : `the ${on} settings`;
    switch (transmit) {
      case "open":
        return [`Restarted and checked. The node is transmitting on ${settings}.`, ""];
      case null:
        return ["Restarted.", "The node did not say whether it transmits."];
      case "not configured":
        return ["Restarted.", "The node does not transmit yet: choose a region."];
      default:
        return ["Restarted.", `The node does not transmit: ${transmit}.`];
    }
  }

  /**
   * Whether the node restarted since `since`, when something was saved that waits for a restart.
   * Null: no way to know, or nothing waits.
   */
  async function hasRestarted(since: number | null, transmit: Transmit): Promise<boolean | null> {
    // Its radio still runs the old settings.
    if (transmit === "pending reboot") return false;
    return since === null ? null : startedAfter(session, since);
  }

  /** Whether the node has the change that was on its way when the save was cut off. */
  function doubtSaved(cut: CutSave, s: Settings): boolean {
    const { doubt } = cut;
    return doubt !== null && doubt.value !== null && s.values.get(doubt.id) === doubt.value;
  }

  /** What is known of an interrupted save while the node cannot be read. */
  function cutSoFar(): string[] {
    return cutSave === null
      ? []
      : [`The save was interrupted. Saved: ${names(cutSave.saved) || "nothing"}.`];
  }

  const UNSURE =
    "The node did not give its key, so this page cannot tell whether it is the same node as before. Check its name.";

  /** What became of a save that was cut off, now that the settings were read again. */
  function cutResult(m: FormModel, cut: CutSave, s: Settings): string[] {
    const { doubt } = cut;
    const saved = [...cut.saved];
    const unsent = [...cut.unsent];
    let unsure = "";
    if (doubt !== null) {
      if (doubt.value === null)
        unsure = `The node may or may not have saved this one: ${names([doubt.id])}.`;
      else if (doubtSaved(cut, s)) {
        saved.push(doubt.id);
        const change = { id: doubt.id, value: doubt.value };
        m.saved([change], { saved: [doubt.id], unconfirmed: [] }, cut.at);
      } else unsent.unshift(doubt.id);
    }
    const passwords = [...(doubt === null ? [] : [doubt.id]), ...cut.unsent].filter(
      (id) => field(id).secret === true,
    );
    return [
      `The save was interrupted. Saved: ${names(saved) || "nothing"}.${unsent.length === 0 ? "" : ` Not saved: ${names(unsent)}.`}`,
      unsure,
      passwords.length === 0
        ? ""
        : `This page does not keep passwords when the connection is lost. Type again: ${names(passwords)}.`,
      unsent.some((id) => field(id).secret !== true)
        ? "Your other changes that were not saved are still in the form."
        : "",
    ];
  }

  /** The node at the other end is not the one the form was filled in for. */
  async function otherNode(): Promise<void> {
    const n = dirty();
    const cut = cutSave;
    forget();
    await readNode(
      "This is another node than before. These are its settings.",
      n === 0
        ? ""
        : `The ${n === 1 ? "unsaved change" : `${String(n)} unsaved changes`} for the earlier node ${n === 1 ? "was" : "were"} discarded.`,
      cut === null
        ? ""
        : `The save to the earlier node was interrupted. Saved there: ${names(cut.saved) || "nothing"}.`,
    );
  }

  /**
   * Read the settings again and keep what the person has changed. First see that it is still the
   * same node, and whether it restarted: behind a USB bridge both can change unnoticed.
   */
  async function readAgain(note = "", after: "edit" | "review" = "edit"): Promise<void> {
    const m = model;
    const n = node;
    if (m === null || n === null) return;
    await talk(async (current) => {
      drawBusy("Reading the settings again", "Your unsaved changes are kept.");
      // A `reboot` from the terminal: the old answers would come until the node really goes down.
      const wait = rebootSentAt + REBOOT_MS - Date.now();
      if (wait > 0) await new Promise((done) => setTimeout(done, wait));
      if (!current()) return;
      const back = await checkBack(session, n.key);
      if (!current()) return;
      if (back.kind === "other") {
        await otherNode();
        return;
      }
      if (back.kind === "silent") {
        // The form stays: what was typed is worth more than a clean page. It cannot be saved until
        // the node was read again.
        unchecked = true;
        drawEdit("", "The node does not answer. Unplug it and plug it in again.", ...cutSoFar());
        return;
      }
      if (back.key !== undefined) n.key = back.key;
      const progress = drawBusy("Reading the settings again", "Your unsaved changes are kept.");
      // Before the read: a command from the terminal during it makes the settings stale again.
      const wasStale = stale;
      stale = false;
      let read = false;
      let settings: Settings;
      let verdict: boolean | null;
      // A change that was on its way when the connection was lost can wait for a restart too.
      let late: { id: FieldId; at: number } | null = null;
      try {
        settings = await readSettings(session, m.role, progress);
        if (!current()) return;
        const doubt = cutSave?.doubt ?? null;
        if (
          cutSave !== null &&
          doubt !== null &&
          doubtSaved(cutSave, settings) &&
          m.waits(doubt.id)
        )
          late = { id: doubt.id, at: cutSave.at };
        verdict = await hasRestarted(late?.at ?? m.restartSince, settings.transmit);
        if (!current()) return;
        read = true;
      } finally {
        if (!read && wasStale && model === m) stale = true;
      }
      const waiting = m.restartNeeded || late !== null;
      unchecked = false;
      // Without a count of seconds: the radio runs the new settings, and only a restart does that.
      const radioWaits = m.radioWaits || late?.id === "radio";
      const restarted = verdict ?? (restartDue || (radioWaits && settings.transmit === "open"));
      m.update(settings);
      const cut = cutSave === null ? [] : cutResult(m, cutSave, settings);
      cutSave = null;
      if (!restarted) restartDue = false;
      let good = note;
      let bad = "";
      if (restarted && (waiting || restartDue)) {
        m.restarted(settings.transmit);
        restartDue = false;
        [good, bad] = restartResult(m, settings.transmit);
      }
      drawTerminalStatus();
      const wrong = [...cut, bad, back.unsure === true ? UNSURE : ""].filter((t) => t !== "");
      // The review has no place for what went wrong, so then the form comes first.
      if (
        after === "review" &&
        m.changes().length > 0 &&
        m.problems().length === 0 &&
        wrong.length === 0
      ) {
        drawReview();
        say("The settings were read again, because they may have changed.");
        return;
      }
      drawEdit(good, ...wrong);
    });
  }

  async function saveChanges(m: FormModel, changes: readonly Change[]): Promise<void> {
    if (mustRead()) {
      await readAgain("", "review");
      return;
    }
    const release = log.hold(
      changes.filter((c) => field(c.id).secret === true).map((c) => c.value),
    );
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
      draw(headBar(m), h("section", { class: "cfg-review" }, heading("h2", "Saving"), rows));
      let soFar: readonly FieldId[] = [];
      /** When the change that is on its way now was sent, and the one before it was saved. */
      let at = Date.now();
      let r: SaveResult;
      try {
        r = await save(session, changes, (saved) => {
          soFar = [...saved];
          at = Date.now();
          for (const id of saved) states.set(id, "Saved");
          mark();
        });
      } catch (e) {
        m.saved(changes, { saved: [...soFar], unconfirmed: [] }, at);
        // Not the same model any more after a Disconnect: then nobody waits for the answer.
        if (model === m && e instanceof SessionError && e.code === "LOST") {
          m.dropSecrets();
          unchecked = true;
          cutSave = cutOff(changes, soFar, at);
          // The port can be back already, after an error that did not close it for good.
          if (current() && session.state === "open") {
            await readAgain();
            return;
          }
        }
        throw e;
      }
      m.saved(changes, r, at);
      if (model === m) cutSave = null;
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
    release();
  }

  async function restart(): Promise<void> {
    const m = model;
    const n = node;
    if (m === null || n === null) return;
    if (
      dirty() > 0 &&
      !(await ask(
        "Restart with unsaved changes?",
        "Your unsaved changes stay in the form, except passwords. They are not on the node yet.",
        "Restart",
        "Keep editing",
      ))
    )
      return;
    // The node can have gone away, or another one come, while the question was open.
    if (model !== m || session.state !== "open") return;
    // The restart itself takes the port away for a moment; that alone needs no full read.
    const readAfter = mustRead();
    await talk(async (current) => {
      restarting = true;
      m.dropSecrets();
      drawBusy("Restarting the node", "This takes a few seconds.");
      try {
        const reply = await session.restart(() => {
          restartDue = true;
        });
        if (!current()) return;
        if (!/^OK\b/.test(reply)) {
          drawEdit("", `The node did not restart: ${isolated(reply)}`);
          return;
        }
        if (readAfter || stale || cutSave !== null) {
          restarting = false;
          await readAgain();
          return;
        }
        drawBusy("Restarting the node", "It is back. Checking the radio...");
        const back = await checkBack(session, n.key);
        if (!current()) return;
        if (back.kind === "other") {
          await otherNode();
          return;
        }
        if (back.kind === "silent") {
          unchecked = true;
          drawEdit("", "The node restarted but does not answer. Unplug it and plug it in again.");
          return;
        }
        if (back.key !== undefined) n.key = back.key;
        const restarted = await hasRestarted(m.restartSince, back.transmit);
        if (!current()) return;
        restartDue = false;
        unchecked = false;
        const unsure = back.unsure === true ? UNSURE : "";
        if (restarted === false) {
          drawEdit(
            "",
            "The node answers, but it did not restart. Unplug it and plug it in again.",
            unsure,
          );
          return;
        }
        m.restarted(back.transmit);
        drawEdit(...restartResult(m, back.transmit), unsure);
      } finally {
        restarting = false;
      }
    });
  }

  /** The port is back after it went away by itself, or because of a `reboot` from the terminal. */
  function returned(): void {
    if (node === null) void readNode();
    else void readAgain("Connected again. The settings were read again.");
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
          const { changed, absent } = model.apply(t.values);
          let note = "";
          if (changed > 0)
            note = `The template changed ${changed === 1 ? "1 setting" : `${String(changed)} settings`} in the form. Nothing is saved yet.`;
          else if (t.values.size > absent.length)
            note = "The form already has everything in this template that it can use.";
          drawEdit(
            note,
            t.values.size > 0
              ? ""
              : t.refused.length > 0
                ? "Nothing in this template can be used."
                : "This template holds no settings.",
            t.refused.length === 0
              ? ""
              : `Left out, as the value is not valid: ${t.refused.join(", ")}.`,
            absent.length === 0
              ? ""
              : `Left out, as this node did not give a value for it: ${names(absent)}.`,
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
      if (row !== null && l.asked !== true) terminal.answered(row);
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
        unchecked = true;
        model?.dropSecrets();
        if (!restarting) run++;
        if (step !== "off" || restarting) drawAway(step === "saving" || cutSave !== null);
      } else if (s === "open" && wentAway) {
        wentAway = false;
        // `restart` goes on by itself; an unused form stays unused.
        if (!restarting && step === "away") returned();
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
    if (mustRead() && (step === "edit" || step === "review") && session.state === "open")
      void readAgain("", step);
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
    void ask(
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
  mounted = true;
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
