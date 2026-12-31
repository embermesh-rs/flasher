// The chosen board: its name and connection, the warnings, and what to do before connecting.
import { fill, fold, h, type Child } from "./dom";
import { boardPill } from "./picker";
import { REPORT_LINK_TEXT, reportLink, UNTESTED_TITLE, UNTESTED_WARN_ID } from "./untested";
import { CONNECT_STEPS, pickStepList } from "./userport";
import type { Chip } from "../wasm/types";
import type { UiBoard } from "./state";

/** One line of the facts list. */
export interface Fact {
  label: string;
  value: string;
  mono?: boolean;
  badge?: string;
}

/**
 * What the node is doing when it is not running its app: in its bootloader or the maint tool, as
 * an action leaves it. `doing` names the running action ("backup"). Null while the app runs (or
 * is not known to), so the facts Connect read stand.
 */
export function modeFact(mode: string | undefined, doing: string | null): Fact | null {
  const where =
    mode === "bootloader" ? "In its bootloader" : mode === "maint" ? "In the maint tool" : null;
  if (where === null) return null;
  return { label: "State", value: doing === null ? where : `${where} (${doing} running)` };
}

/** Where the connection to the chosen board stands, and what is known about the node. */
export interface ConnectionView {
  status: "disconnected" | "connecting" | "connected";
  /** Why the last connect failed, if it did. */
  error: string | null;
  /** Something that is not an error (the user closed the port chooser). */
  note: string | null;
  facts: readonly Fact[];
  /** A write ran since the facts were read. */
  stale: boolean;
  /** Set in the `?demo=1` build: the node is simulated. */
  simulated: boolean;
}

export interface DevicePanelDeps {
  connection: ConnectionView;
  /** Tag of the loaded release, for the report link; null while none is loaded. */
  releaseTag: string | null;
  /** A run or a connect is going on: the board cannot be changed or disconnected. */
  locked: boolean;
  /** Why there is nothing to install on this board, said before connecting; null otherwise. */
  noFirmware: string | null;
  /** The firmware downloads, which need no connection; null when the release has none. */
  firmware: HTMLElement | null;
  /** The wipe file download, which needs no connection; null when the release has none. */
  wipe: HTMLElement | null;
  onConnect(): void;
  onDisconnect(): void;
  onChange(): void;
}

/** How to plug in, by chip: an nRF54L15 is reached through the debug probe on the board. */
function connectText(chip: Chip): string {
  return chip === "nRF54L15"
    ? "Plug in the board's own USB port: its built-in debug probe does the work. The browser then asks which device to use."
    : "Use a USB data cable. The browser then asks which port to use.";
}

/** What to try when the browser's list does not show the node. */
function missingText(chip: Chip): string {
  switch (chip) {
    case "ESP32-S3":
      return "Try another cable: some only charge. On Linux, your user needs serial access (dialout). Stock ZephCore: hold BOOT while you plug the board in.";
    case "nRF52840":
      return "Try another cable: some only charge. On Linux, your user needs serial access (dialout).";
    case "nRF54L15":
      return "Try another cable: some only charge. On Linux, the probe needs a udev rule.";
  }
}

function action(key: string, label: string, disabled: boolean, onClick: () => void): HTMLElement {
  const button = h("button", { type: "button", class: "btn", "data-key": key, disabled }, label);
  button.addEventListener("click", onClick);
  return button;
}

/** What both views show of a board that is not connected, in the order they like. */
export function connectParts(
  host: HTMLElement,
  board: UiBoard,
  deps: Pick<DevicePanelDeps, "connection" | "onConnect">,
  /** Notes of one view only, shown after the board's. */
  extra: readonly string[] = [],
): { notes: HTMLElement | null; button: HTMLElement; result: Child[]; missing: HTMLElement } {
  const c = deps.connection;
  const button = h(
    "button",
    {
      type: "button",
      class: "btn primary",
      "data-key": "connect",
      disabled: c.status === "connecting",
    },
    c.status === "connecting" ? "Connecting" : "Connect",
  );
  button.addEventListener("click", () => {
    deps.onConnect();
  });
  const notes = [...(board.notes ?? []), ...extra];
  return {
    notes:
      notes.length === 0
        ? null
        : h(
            "section",
            { class: "notes", "aria-labelledby": "notes-h" },
            h("h3", { id: "notes-h" }, "Before you connect"),
            h("ul", {}, ...notes.map((n) => h("li", {}, n))),
          ),
    button,
    result: [
      c.error === null ? null : h("div", { class: "warn danger mt-14", role: "alert" }, c.error),
      c.note === null ? null : h("p", { class: "plain-note mt-14", role: "status" }, c.note),
    ],
    missing: fold(
      host,
      "fold-missing",
      "The node is not in the list",
      false,
      h("p", {}, missingText(board.chip)),
      h("p", { class: "mute" }, `Connection: ${board.via}. Flash: ${board.flash}.`),
    ),
  };
}

/** The warning about a board nobody has proven on hardware; `what`: what is not proven. */
export function untestedWarning(board: UiBoard, releaseTag: string | null, what: string): Child {
  if (board.status !== "untested") return null;
  return h(
    "div",
    { class: "warn mt-14", id: UNTESTED_WARN_ID, title: UNTESTED_TITLE },
    h("b", {}, "Untested board."),
    ` ${what} Expect bugs, and do not use it on a node you rely on. Back up first. `,
    reportLink(board.name, releaseTag, REPORT_LINK_TEXT),
  );
}

/** The notes of the board and the Connect button, until the node is connected. */
function beforeConnect(host: HTMLElement, board: UiBoard, deps: DevicePanelDeps): HTMLElement {
  const c = deps.connection;
  const screen = board.screen === undefined ? [] : [board.screen];
  const parts = connectParts(host, board, deps, screen);
  return h(
    "div",
    { class: "prep" },
    parts.notes,
    h(
      "section",
      { class: "plug", "aria-labelledby": "plug-h" },
      h("h3", { id: "plug-h" }, "Plug it in and connect"),
      h("p", { class: "mute" }, connectText(board.chip)),
      parts.button,
      ...parts.result,
      board.chip === "nRF52840" && c.status === "disconnected" ? pickStepList(CONNECT_STEPS) : null,
      h(
        "p",
        { class: "hint" },
        board.chip === "nRF52840"
          ? "Connect reads which port the node is on and the firmware version it reports, and leaves it running. An action then checks the board properly (and restarts it into its bootloader). Nothing is written until you choose an action and confirm it."
          : "Connect reads the node and shows what it is running. Nothing is written until you choose an action and confirm it.",
      ),
      parts.missing,
      deps.firmware === null
        ? null
        : fold(host, "fold-download", "Download the firmware", false, deps.firmware),
      deps.wipe === null
        ? null
        : fold(host, "fold-wipe", "Wipe file for this board", false, deps.wipe),
    ),
  );
}

export function renderDevicePanel(host: HTMLElement, board: UiBoard, deps: DevicePanelDeps): void {
  const untested = board.status === "untested";
  const c = deps.connection;
  const connected = c.status === "connected";
  const state = connected
    ? "Connected"
    : c.status === "connecting"
      ? "Connecting"
      : "Not connected";
  host.setAttribute("aria-labelledby", "device-h");
  const content: Child[] = [
    h(
      "div",
      { class: "board-bar" },
      h(
        "div",
        { class: "board-id" },
        h(
          "div",
          { class: "board-title" },
          h(
            "h2",
            {
              id: "device-h",
              // Focus stays here when the release arrives and the panel is rebuilt.
              "data-key": "device-h",
              tabindex: "-1",
              "aria-describedby": untested ? UNTESTED_WARN_ID : null,
            },
            board.name,
          ),
          // Visible text and a tooltip: the status never rests on colour or hover alone.
          boardPill(board),
        ),
        h(
          "p",
          { class: "board-state" },
          h("span", { role: "status" }, `${state}.`),
          ` ${board.chip}`,
          c.simulated ? " " : null,
          c.simulated ? h("span", { class: "badge b-warn" }, "Simulated node") : null,
        ),
      ),
      connected
        ? action("disconnect", "Disconnect", deps.locked, () => {
            deps.onDisconnect();
          })
        : null,
      action("change-board", "Change board", deps.locked, () => {
        deps.onChange();
      }),
      connected && c.facts.length > 0
        ? h(
            "dl",
            { class: "facts" },
            ...c.facts.map((f) =>
              h(
                "div",
                {},
                h("dt", {}, f.label),
                h(
                  "dd",
                  f.mono === true ? { class: "mono" } : {},
                  f.value,
                  f.badge === undefined ? null : " ",
                  f.badge === undefined ? null : h("span", { class: "badge b-warn" }, f.badge),
                ),
              ),
            ),
          )
        : null,
    ),
    untestedWarning(
      board,
      deps.releaseTag,
      "This firmware has not been proven on this hardware yet.",
    ),
    board.status === "soon"
      ? h(
          "div",
          { class: "warn mt-14" },
          "No EmberMesh image for this board yet. Back up and erase work; Install will list images once released.",
        )
      : null,
    c.stale
      ? h(
          "div",
          { class: "warn mt-14", role: "status" },
          "The node was written to since these facts were read. Disconnect and connect again to refresh them.",
        )
      : null,
    !connected && deps.noFirmware !== null
      ? h("div", { class: "warn mt-14" }, deps.noFirmware)
      : null,
    connected ? null : beforeConnect(host, board, deps),
  ];
  fill(host, ...content);
}
