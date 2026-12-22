// Device panel: the picker, what we know about the board, and the flash map.
import { fill, h } from "./dom";
import type { FlashMap } from "./flashmap";
import { boardTag, type Picker } from "./picker";
import { REPORT_LINK_TEXT, reportLink, UNTESTED_TITLE, UNTESTED_WARN_ID } from "./untested";
import { CONNECT_STEPS, pickStepList } from "./userport";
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
  picker: Picker;
  map: FlashMap;
  connection: ConnectionView;
  /** Tag of the loaded release, for the report link; null while none is loaded. */
  releaseTag: string | null;
  onConnect(): void;
  onDisconnect(): void;
}

export function renderDevicePanel(
  host: HTMLElement,
  board: UiBoard | null,
  deps: DevicePanelDeps,
): void {
  if (board === null) {
    const heading = h("h2", { id: "device-h", tabindex: "-1" }, "Connect a node");
    fill(
      host,
      h(
        "div",
        { class: "empty" },
        heading,
        h(
          "p",
          {},
          "Plug the node in over USB. For an nRF54L15, plug in the XIAO's own USB port: its built-in probe does the work. Chrome then asks which port to use.",
        ),
        deps.picker.element,
        h(
          "p",
          { class: "small-note" },
          "Linux: your user needs serial access (dialout) and a udev rule for the probe. Stock ZephCore on an ESP32-S3: hold BOOT while you plug it in.",
        ),
      ),
    );
    host.setAttribute("aria-labelledby", "device-h");
    return;
  }
  const tag = boardTag(board);
  const untested = board.status === "untested";
  const c = deps.connection;
  const connected = c.status === "connected";
  const connect = h(
    "button",
    {
      type: "button",
      class: "btn primary",
      "data-key": "connect",
      disabled: c.status === "connecting",
    },
    c.status === "connecting" ? "Connecting" : "Connect",
  );
  connect.addEventListener("click", () => {
    deps.onConnect();
  });
  const disconnect = h(
    "button",
    { type: "button", class: "btn", "data-key": "disconnect" },
    "Disconnect",
  );
  disconnect.addEventListener("click", () => {
    deps.onDisconnect();
  });
  host.setAttribute("aria-labelledby", "device-h");
  fill(
    host,
    h(
      "div",
      { class: "dev-head" },
      h(
        "div",
        {},
        h(
          "h2",
          {
            id: "device-h",
            tabindex: "-1",
            "aria-describedby": untested ? UNTESTED_WARN_ID : null,
          },
          board.name,
          untested ? " " : null,
          // Visible text and a tooltip: the status never rests on colour or hover alone.
          untested
            ? h("span", { class: "badge b-warn outline", title: UNTESTED_TITLE }, "Untested")
            : null,
        ),
        h("div", { class: "lead tight" }, board.via),
      ),
      c.simulated
        ? h("span", { class: "badge b-warn" }, "Simulated node")
        : h(
            "span",
            { class: connected ? "badge b-ok" : "badge b-warn", role: "status" },
            connected ? "Connected" : c.status === "connecting" ? "Connecting" : "Not connected",
          ),
    ),
    h("div", { class: "row mt-12" }, deps.picker.element, connected ? disconnect : connect),
    untested
      ? h(
          "div",
          { class: "warn mt-14", id: UNTESTED_WARN_ID },
          h("b", {}, "Untested board."),
          " This firmware has not been proven on this hardware yet. Expect bugs, and do not use it on a node you rely on. Back up first. ",
          reportLink(board.name, deps.releaseTag, REPORT_LINK_TEXT),
        )
      : null,
    c.status !== "connected" && board.notes !== undefined && board.notes.length > 0
      ? h(
          "div",
          { class: "warn mt-14", role: "note" },
          h("b", {}, "Before you connect."),
          ...board.notes.map((n) => h("p", {}, n)),
        )
      : null,
    c.error === null ? null : h("div", { class: "warn danger mt-14", role: "alert" }, c.error),
    c.note === null ? null : h("p", { class: "plain-note mt-14", role: "status" }, c.note),
    c.status === "disconnected" && board.chip === "nRF52840" ? pickStepList(CONNECT_STEPS) : null,
    c.status === "disconnected" && c.error === null
      ? h(
          "p",
          { class: "small-note" },
          board.chip === "nRF52840"
            ? "Connect reads which port the node is on and the firmware version it reports, and leaves it running. An action then checks the board properly (and restarts it into its bootloader). Nothing is written until you choose an action and confirm it."
            : "Connect reads the node and shows what it is running. Nothing is written until you choose an action and confirm it.",
        )
      : null,
    c.stale
      ? h(
          "div",
          { class: "warn mt-14", role: "status" },
          "The node was written to since these facts were read. Disconnect and connect again to refresh them.",
        )
      : null,
    h(
      "dl",
      { class: "facts" },
      ...c.facts.flatMap((f) => [
        h("dt", {}, f.label),
        h(
          "dd",
          f.mono === true ? { class: "mono" } : {},
          f.value,
          f.badge === undefined ? null : " ",
          f.badge === undefined ? null : h("span", { class: "badge b-warn" }, f.badge),
          f.label === "Flash" && tag !== "" && !untested ? " " : null,
          f.label === "Flash" && tag !== "" && !untested
            ? h("span", { class: "badge b-warn" }, tag)
            : null,
        ),
      ]),
    ),
    board.status === "soon"
      ? h(
          "div",
          { class: "warn mt-14" },
          "No EmberMesh image for this board yet. Back up and erase work; Install will list images once released.",
        )
      : null,
    deps.map.element,
  );
}
