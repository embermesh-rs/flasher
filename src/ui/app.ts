// Page shell and wiring: header, device panel, action panel, run panel.
// Boards, releases and runs come from ./demo until the catalog, drivers and ops exist.
import { renderActionPanel, type ActionDeps } from "./action-panel";
import {
  DEMO_BOARDS,
  DEMO_BUILD,
  DEMO_DEFAULT_BOARD,
  DEMO_NOTICE,
  DEMO_RELEASES,
  runDemo,
} from "./demo";
import { renderDevicePanel } from "./device-panel";
import { fill, h, snapshotFocus, svgIcon } from "./dom";
import { createFlashMap } from "./flashmap";
import { createPicker } from "./picker";
import { lightingFor } from "./rules";
import { createRunPanel } from "./run-log";
import { initialState, type UiBoard, type UiState } from "./state";
import { createUserPort } from "./userport";

const LOGO =
  '<defs><linearGradient id="fl" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#4C1D95"/><stop offset=".55" stop-color="#7C3AED"/><stop offset="1" stop-color="#C4B5FD"/></linearGradient></defs><path d="M32 3C39 14 52 23 52 40C52 52.2 43.1 61 32 61C20.9 61 12 52.2 12 40C12 30.5 17.2 23.6 21.6 18.4C22.4 25.6 25.6 29.6 29.2 31C27.6 21.8 28.6 11.6 32 3Z" fill="url(#fl)"/><g stroke="#F5F3FF" stroke-width="2.4" stroke-linecap="round" fill="none"><path d="M32 50L22 40L32 33L42 40Z"/><path d="M32 33L32 50"/></g><g fill="#F5F3FF"><circle cx="32" cy="50" r="3.6"/><circle cx="22" cy="40" r="3.2"/><circle cx="42" cy="40" r="3.2"/><circle cx="32" cy="33" r="3.2"/></g>';

function header(): HTMLElement {
  const select = h(
    "select",
    { id: "release", "data-key": "release" },
    ...DEMO_RELEASES.map((r) => h("option", {}, r)),
  );
  return h(
    "header",
    { class: "band" },
    h(
      "div",
      { class: "wrap top" },
      h(
        "div",
        { class: "brand" },
        svgIcon("0 0 64 64", LOGO),
        h(
          "div",
          {},
          h("b", {}, "EmberMesh Flasher"),
          h("br"),
          h("span", {}, "flasher.embermesh.dev"),
        ),
      ),
      h(
        "div",
        { class: "rel" },
        h("label", { for: "release" }, "Release"),
        select,
        h(
          "span",
          {
            class: "badge b-ok",
            title: "manifest.json signature checked against the pinned manifest key",
          },
          "Manifest signed",
        ),
      ),
    ),
  );
}

/** Shown instead of the app when the browser has no Web Serial. */
export function mountUnsupported(root: HTMLElement): void {
  fill(
    root,
    header(),
    h(
      "main",
      { class: "band", id: "main" },
      h(
        "div",
        { class: "wrap" },
        h(
          "section",
          { class: "card empty", "aria-labelledby": "unsupported-h" },
          h("h1", { id: "unsupported-h" }, "Use Chrome or Edge on desktop"),
          h(
            "p",
            {},
            "This flasher talks to your node over USB with Web Serial, which this browser does not have. Open this page in Chrome or Edge on a laptop or desktop computer. Phones, Firefox and Safari cannot flash a node.",
          ),
          h(
            "p",
            { class: "small-note" },
            "Nothing was sent anywhere and nothing on your node was touched.",
          ),
        ),
      ),
    ),
  );
}

export function mountApp(root: HTMLElement): void {
  const boards: readonly UiBoard[] = DEMO_BOARDS;
  const ui = createUserPort();
  const map = createFlashMap();
  const runPanel = createRunPanel();
  const state: UiState = initialState(DEMO_DEFAULT_BOARD);
  let abort: AbortController | null = null;

  const deviceHost = h("section", { class: "card", id: "device" });
  const actionHost = h("section", { class: "card", id: "action" });

  const boardById = (id: string | null): UiBoard | null => boards.find((b) => b.id === id) ?? null;
  const current = (): UiBoard | null => boardById(state.boardId);

  const picker = createPicker(boards, (b) => {
    if (state.running) return;
    Object.assign(state, initialState(b.id), {
      lastBk: state.lastBk,
      tab: b.tabs.includes(state.tab) ? state.tab : "install",
      pw1: state.pw1,
      pw2: state.pw2,
      enc: state.enc,
    });
    renderDevice();
    renderAction();
    document.getElementById("device-h")?.focus();
  });

  function renderDevice(): void {
    const board = current();
    picker.setCurrent(board);
    picker.setDisabled(state.running);
    renderDevicePanel(deviceHost, board, {
      picker,
      map,
      onDisconnect: () => {
        if (state.running) return;
        state.boardId = null;
        renderDevice();
        renderAction();
        document.getElementById("device-h")?.focus();
      },
    });
    updateMap();
  }

  function updateMap(): void {
    const board = current();
    if (board) map.update(board, lightingFor(board, state.tab, state), state.running);
  }

  function renderAction(): void {
    const restore = snapshotFocus(actionHost);
    renderActionPanel(actionHost, current(), deps);
    restore();
  }

  const deps: ActionDeps = {
    getState: () => state,
    update(patch) {
      Object.assign(state, patch);
      renderAction();
      updateMap();
    },
    quiet(patch) {
      Object.assign(state, patch);
    },
    start() {
      void begin();
    },
    loadSampleBackup(same, fileName) {
      const b = current();
      if (!b) return;
      const from = same ? b.deviceId : "B7D2006E41C9F3A8";
      const short = from.replace(/[^0-9A-Za-z]/g, "").slice(-6);
      deps.update({
        clone: false,
        bk: {
          name: fileName ?? `${b.id}-${short}-2026-11-28.embackup`,
          from,
          same,
          full: false,
          content:
            b.chip === "ESP32-S3" ? "full flash 8 MB" : `app, bonds, /lfs${b.ext ? ", ext" : ""}`,
        },
      });
    },
    async copy(text) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    },
  };

  async function begin(): Promise<void> {
    const board = current();
    if (!board || state.running) return;
    const controller = new AbortController();
    abort = controller;
    const tab = state.tab;
    const snapshot = { ...state, wipe: { ...state.wipe } };
    let started = true;
    try {
      // The first thing runDemo does is open its dialog, inside this click.
      const outcome = await runDemo({
        board,
        tab,
        state: snapshot,
        ui,
        view: runPanel,
        signal: controller.signal,
        onBegin: () => {
          state.running = true;
          picker.setDisabled(true);
          renderAction();
          updateMap();
        },
      });
      if (outcome.status === "done" && outcome.backup) state.lastBk = outcome.backup;
      started = outcome.status !== "declined";
    } catch (e) {
      runPanel.log("error", e instanceof Error ? e.message : "The run failed.");
      runPanel.finish("failed");
    } finally {
      abort = null;
      state.running = false;
      picker.setDisabled(false);
      renderAction();
      updateMap();
      // The button that started the run was rebuilt; put focus on the result.
      if (started) document.getElementById("run-title")?.focus();
    }
  }

  runPanel.onStop(() => {
    abort?.abort();
  });

  const note = h(
    "div",
    { class: "band note" },
    h(
      "div",
      { class: "wrap" },
      h("span", {}, DEMO_NOTICE),
      h("span", {}, "Chrome or Edge on desktop · Web Serial · WebUSB"),
    ),
  );
  const mainEl = h(
    "main",
    { class: "band", id: "main" },
    h(
      "div",
      { class: "wrap" },
      h("div", { class: "grid" }, deviceHost, actionHost),
      runPanel.element,
      h(
        "div",
        { class: "foot" },
        h("span", {}, "Runs locally in your browser."),
        h("span", {}, `Source: github.com/embermesh-rs/flasher · Site build ${DEMO_BUILD}`),
      ),
    ),
  );
  fill(root, header(), note, mainEl);
  renderDevice();
  renderAction();
}
