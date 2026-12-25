// Page shell and wiring: header, board list, chosen board, action panel, run panel.
// Boards come from the catalog (em-web), releases from the same-origin firmware proxy (the list
// is untrusted; every manifest signature and file hash is checked here), runs from the operations in src/ops on a driver the Connect button creates. The
// simulated runs of ./demo load only with `?demo=1` and never touch a driver.
import { noFirmwareText, renderActionPanel, wipeUf2Field, type ActionDeps } from "./action-panel";
import { parseBackup, savedApp } from "../backup/archive";
import { hasMagic } from "../backup/envelope";
import { catalogBoards, withRelease } from "../catalog/boards";
import { loadRelease, type Release } from "../catalog/manifest";
import { defaultTag, loadReleaseTags, shippedPolicy, tagLabels } from "../catalog/releases";
import { compareTags } from "../../scripts/lib/releases-list.mjs";
import { createDriver } from "../drivers";
import { DeviceError, type DeviceDriver, type Identity } from "../drivers/types";
import { isNrf } from "../ops/common";
import { opsDeps } from "../ops/deps";
import { espBackupReason } from "../drivers/esp-board";
import { otafixResumable } from "../ops/otafix";
import { offerBootloader } from "./boot-offer";
import { bootKindOfVersion } from "../drivers/nrf52/hints";
import { UNVERIFIED_NAME } from "../ops/common";
import { appToPutBack } from "../ops/unproven";
import { journalClear, journalRead, newSession } from "../ops/session";
import { openBackupFile, saveFile } from "../transport/fsa";
import * as em from "../wasm/em";
import { runAction, runTitle } from "./actions";
import { modeFact, renderDevicePanel, type ConnectionView, type Fact } from "./device-panel";
import { fill, forgetFolds, h, snapshotFocus } from "./dom";
import { describeError, journalNotice } from "./errors";
import { pickLocalFirmware, readDropped } from "./files";
import { firmwareFiles } from "./firmware-files";
import { createFlashMap } from "./flashmap";
import { downloadBytes } from "./download";
import { formatSize } from "./format";
import { header } from "./header";
import { guardLeaving } from "./leave-guard";
import { createBoardList } from "./picker";
import { createRecents } from "./recents";
import { bootAsksAfterRun, lightingFor } from "./rules";
import { createRunPanel, makeRunCtx, type RunView } from "./run-log";
import { initialState, TAB_NAMES, type TabId, type UiBoard, type UiState } from "./state";
import {
  ackBlocks,
  ackKey,
  createAckStore,
  FAILURE_HINT,
  reportLink,
  REPORT_FAILURE_TEXT,
  REPORT_LINK_TEXT,
} from "./untested";
import { OTHER_TAB_TEXT, holdNode } from "./tab-lock";
import { ACTION_STEPS, CONNECT_STEPS, INSTALL_STEPS, createUserPort } from "./userport";

/** `?demo=1`: simulated node and runs, for screenshots. Decided once, at load. */
export function isDemoUrl(search: string): boolean {
  return new URLSearchParams(search).get("demo") === "1";
}

const DEMO_NOTICE =
  "DEMO: this page simulates a node and its runs for screenshots. Nothing here can connect to or change a real device.";

const FIRMWARE_LABEL: Record<Identity["firmware"], string> = {
  embermesh: "EmberMesh",
  maint: "Maintenance tool (a backup was interrupted)",
  wipe: "Wipe tool",
  foreign: "Other firmware (not EmberMesh)",
  blank: "Nothing installed (blank)",
  unknown: "Unknown",
};

/** The connection to a node: its driver, what it said it is, and whether we wrote since. */
interface Connected {
  driver: DeviceDriver;
  identity: Identity;
  stale: boolean;
  /** Lets another tab connect (tab-lock.ts). */
  unlock: () => void;
}

/**
 * How long Connect waits for the last port to close. Longer than an ESP32-S3's close() can take
 * (3 s, see drivers/esp32s3.ts): it restarts the node, and its port goes away.
 */
const CLOSE_WAIT_MS = 3500;

/** Wait for `done`, but no longer than `ms`. */
async function settledWithin(done: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    done,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}

const QUIET_VIEW: RunView = {
  begin: () => undefined,
  startStep: () => undefined,
  step: () => undefined,
  endStep: () => undefined,
  closeStep: () => undefined,
  setProgress: () => undefined,
  log: () => undefined,
  finish: () => undefined,
};

/** The release picker and the badge that says whether its manifest was verified. */
interface ReleaseControls {
  readonly element: HTMLElement;
  setBusy(busy: boolean): void;
  show(
    status: "none" | "loading" | "ok" | "error",
    detail?: string,
    signed?: { tag: string; created: string },
  ): void;
  /** The list of tags is being fetched. */
  listLoading(): void;
  /** The list could not be fetched; the Retry button runs `onRetry`. */
  listFailed(detail: string): void;
  /** The list arrived (possibly empty). */
  listLoaded(tags: readonly string[]): void;
}

function releaseControls(onSelect: (tag: string) => void, onRetry: () => void): ReleaseControls {
  const select = h("select", { id: "release", "data-key": "release", disabled: true });
  const retry = h(
    "button",
    { type: "button", class: "btn small", "data-key": "release-retry", hidden: true },
    "Retry",
  );
  // What Retry repeats: fetching the list, or loading the selected tag's manifest again (choosing
  // the same tag in the select fires no change event).
  let retryFor: "list" | "manifest" = "list";
  let offered: readonly string[] = [];
  const note = h("p", { class: "hint", id: "release-note", "data-key": "release-note" });
  let ready = false;
  let busy = false;
  const sync = (): void => {
    select.disabled = busy || !ready;
  };
  const only = (text: string): void => {
    ready = false;
    select.replaceChildren(h("option", {}, text));
    sync();
  };
  select.addEventListener("change", () => {
    onSelect(select.value);
  });
  retry.addEventListener("click", () => {
    if (retryFor === "manifest") onSelect(select.value);
    else onRetry();
  });
  const badge = h("span", { class: "badge b-warn", role: "status" });
  return {
    element: h(
      "div",
      { class: "rel" },
      h("label", { for: "release" }, "Release"),
      select,
      retry,
      badge,
      note,
    ),
    setBusy(b) {
      busy = b;
      sync();
    },
    listLoading() {
      retry.hidden = true;
      retryFor = "list";
      offered = [];
      note.textContent = "";
      only("Loading releases…");
    },
    listFailed(detail) {
      only("Release list unavailable");
      retryFor = "list";
      note.textContent = "";
      retry.hidden = false;
      badge.className = "badge b-warn";
      badge.title = detail;
      badge.textContent = "Release list unavailable";
    },
    listLoaded(tags) {
      retry.hidden = true;
      offered = tags;
      if (tags.length === 0) {
        only("No releases");
        return;
      }
      select.replaceChildren(
        ...tagLabels(tags).map(({ tag, label }) => h("option", { value: tag }, label)),
      );
      select.value = defaultTag(tags) ?? "";
      ready = true;
      sync();
    },
    show(status, detail, signed) {
      retryFor = "manifest";
      retry.hidden = status !== "error";
      // The date comes from the signed manifest, not from the list. A pre-release above the latest
      // final is not pointed at: it is for whoever looks for it.
      const latest = defaultTag(offered);
      const older =
        signed !== undefined && latest !== undefined && compareTags(signed.tag, latest) < 0;
      note.textContent =
        status === "ok" && signed !== undefined
          ? `Released ${signed.created.slice(0, 10)}.${
              older ? ` A newer release is available (${latest}).` : ""
            }`
          : "";
      badge.className = status === "ok" ? "badge b-ok" : "badge b-warn";
      badge.title =
        status === "ok"
          ? "manifest.json signature checked against the pinned manifest key"
          : (detail ?? "");
      badge.textContent =
        status === "none"
          ? "No releases"
          : status === "loading"
            ? "Checking manifest"
            : status === "ok"
              ? "Manifest signed"
              : "Manifest rejected";
    },
  };
}

/** Shown instead of the app when the browser has no Web Serial. */
export function mountUnsupported(root: HTMLElement): void {
  fill(
    root,
    header(null, "b", "install"),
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

/** Shown when the em-web wasm cannot be loaded: nothing works without it. */
function mountBroken(root: HTMLElement, why: string): void {
  fill(
    root,
    header(null, "b", "install"),
    h(
      "main",
      { class: "band", id: "main" },
      h(
        "div",
        { class: "wrap" },
        h(
          "section",
          { class: "card empty", "aria-labelledby": "broken-h" },
          h("h1", { id: "broken-h" }, "The flasher could not start"),
          h(
            "p",
            {},
            "Its board engine did not load. Reload the page; if it keeps happening, the site is broken.",
          ),
          h("p", { class: "small-note" }, why),
        ),
      ),
    ),
  );
}

function journalBanner(
  entry: NonNullable<ReturnType<typeof journalRead>>,
  onFinish: (() => boolean) | null,
): HTMLElement {
  const text = journalNotice(entry);
  const dismiss = h(
    "button",
    { type: "button", class: "btn small", "data-key": "journal-dismiss" },
    "Dismiss",
  );
  // A bootloader update that got past the updater: go straight to finishing it.
  const finish =
    onFinish === null
      ? null
      : h(
          "button",
          { type: "button", class: "btn small primary", "data-key": "journal-finish" },
          "Finish bootloader update",
        );
  const banner = h(
    "section",
    { class: "band", "aria-labelledby": "journal-h", role: "alert" },
    h(
      "div",
      { class: "wrap" },
      h(
        "div",
        { class: "warn danger" },
        h("h2", { id: "journal-h" }, text.title),
        h("p", {}, text.body),
        h("div", { class: "row" }, finish, dismiss),
      ),
    ),
  );
  dismiss.addEventListener("click", () => {
    journalClear();
    banner.remove();
  });
  finish?.addEventListener("click", () => {
    // The journal stays: it is what offers the finish once the node is connected.
    if (onFinish?.() === true) banner.remove();
  });
  return banner;
}

export async function mountApp(root: HTMLElement): Promise<void> {
  const demo = isDemoUrl(location.search);
  try {
    await em.initEm();
  } catch (e) {
    mountBroken(root, e instanceof Error ? e.message : "unknown error");
    return;
  }
  // The simulated runs are a separate chunk, fetched only for ?demo=1.
  const demoMod = demo ? await import("./demo") : null;
  const boards: readonly UiBoard[] = catalogBoards();
  let release: Release | null = null;
  // True from the start: the list is fetched as soon as the page is up.
  let releaseLoading = true;
  let loadSeq = 0;
  const rel = releaseControls(
    (tag) => {
      void selectRelease(tag);
    },
    () => {
      void loadList();
    },
  );
  const ui = createUserPort();
  const map = createFlashMap();
  const runPanel = createRunPanel();
  const state: UiState = initialState(null);
  const session = newSession();
  const acks = createAckStore();
  const recents = createRecents();
  // The simulated node can be disconnected and connected again.
  let demoConnected = false;
  guardLeaving(() => state.running);
  // A tick set or cleared in another tab: show it here too.
  window.addEventListener("storage", (ev) => {
    if (ev.key === null || ev.key.startsWith(ackKey(""))) renderAll();
  });
  let abort: AbortController | null = null;
  let conn: Connected | null = null;
  /** The last connection's close, until Connect has waited for it. */
  let closing: Promise<void> | null = null;
  let connecting = false;
  let connectError: string | null = null;
  let connectNote: string | null = null;

  const deviceHost = h("section", { id: "device" });
  const actionHost = h("section", { id: "action" });

  const boardById = (id: string | null): UiBoard | null => boards.find((b) => b.id === id) ?? null;
  /** The chosen board with the loaded release's roles and what the connected node reported. */
  const current = (): UiBoard | null => {
    const base = boardById(state.boardId);
    if (base === null) return null;
    const withRel = release ? withRelease(base, release.manifest.files) : base;
    if (demoMod !== null) return demoConnected ? demoMod.withDemoDevice(withRel) : withRel;
    if (conn === null) return withRel;
    const out: UiBoard = {
      ...withRel,
      // nRF52: the driver's id, dropped whenever the drive is read again (a board swapped while
      // connected must not keep the old one); identify gave none.
      deviceId: isNrf(conn.driver) ? (conn.driver.deviceId ?? "") : (conn.identity.deviceId ?? ""),
      firmware: FIRMWARE_LABEL[conn.identity.firmware],
      // What the node reported at Connect; a write since then makes it stale.
      nodeVersion: conn.stale ? null : (conn.identity.version ?? null),
      mustBackUp: conn.stale ? null : espBackupReason(conn.identity),
    };
    if (isNrf(conn.driver)) {
      const info = conn.driver.bootInfo;
      const text = conn.driver.bootInfoText;
      offerBootloader(
        out,
        release?.manifest.files ?? null,
        {
          firmware: conn.identity.firmware,
          app: conn.identity.app ?? null,
          drive: info !== null && text !== null ? { info, text } : null,
          deviceId: conn.driver.deviceId,
        },
        journalRead(),
      );
    }
    return out;
  };
  const isConnected = (): boolean =>
    demo ? state.boardId !== null && demoConnected : conn !== null;

  /** The bootloader choices are made again for a new node or release. */
  function resetBootAsks(): void {
    Object.assign(state, { bootChoice: null, blBand: null, blAck: false, blReinstall: false });
  }

  async function selectRelease(tag: string): Promise<void> {
    const seq = ++loadSeq;
    release = null;
    releaseLoading = true;
    // What was said about the old release's files goes, and a late answer saves nothing.
    state.downloads = new Map();
    rel.show("loading");
    renderAll();
    try {
      const loaded = await loadRelease(tag, undefined, shippedPolicy());
      if (seq !== loadSeq) return;
      release = loaded;
      releaseLoading = false;
      rel.show("ok", undefined, { tag: loaded.tag, created: loaded.manifest.created });
    } catch (e) {
      if (seq !== loadSeq) return;
      releaseLoading = false;
      rel.show("error", describeError(e).text);
    }
    state.role = null;
    state.blFw = null;
    resetBootAsks();
    renderAll();
  }

  /** Fetch the list of releases, then load the latest. Local-file installs need neither. */
  async function loadList(): Promise<void> {
    const seq = ++loadSeq;
    release = null;
    releaseLoading = true;
    // What was said about the old release's files goes, and a late answer saves nothing.
    state.downloads = new Map();
    rel.listLoading();
    renderAll();
    let tags: string[];
    try {
      tags = await loadReleaseTags();
    } catch (e) {
      if (seq !== loadSeq) return;
      const d = describeError(e);
      releaseLoading = false;
      rel.listFailed(d.text);
      renderAll();
      return;
    }
    if (seq !== loadSeq) return;
    rel.listLoaded(tags);
    const first = defaultTag(tags);
    if (first === undefined) {
      releaseLoading = false;
      rel.show("none");
      renderAll();
    } else {
      void selectRelease(first);
    }
  }

  function renderAll(): void {
    boardList.element.hidden = state.boardId !== null;
    renderDevice();
    renderAction();
  }

  function closeConnection(): void {
    const c = conn;
    conn = null;
    connectError = null;
    connectNote = null;
    if (c !== null) {
      closing = c.driver
        .close()
        .catch((e: unknown) => {
          console.error(e);
        })
        .finally(c.unlock);
    }
  }

  /** Counts the resets below, so a file chosen before one is not used after it. */
  let choices = 0;

  /**
   * Hand on a file once it is read, or why it could not be. Nothing happens if the person went on
   * to another node in the meantime.
   */
  function whenRead<T>(
    file: Promise<T>,
    use: (f: T) => void,
    fail: (d: ReturnType<typeof describeError>) => void,
  ): void {
    const asked = choices;
    file.then(
      (f) => {
        if (asked === choices) use(f);
      },
      (e: unknown) => {
        const d = describeError(e);
        if (asked === choices && d.kind !== "cancelled") fail(d);
      },
    );
  }

  /**
   * Forget everything chosen, typed and read for the last node; only the tab stays. The next node
   * may be another one of the same model, so its backup passphrase and last backup go too.
   */
  function resetChoices(boardId: string | null, tab: TabId): void {
    choices += 1;
    // Downloads belong to the board and release, not the node: they stay while the board does.
    const downloads = state.boardId === boardId ? state.downloads : new Map();
    Object.assign(state, initialState(boardId), { tab, downloads });
  }

  const focusBoard = (): void => {
    document.getElementById("device-h")?.focus();
  };

  /**
   * Choose a board (the list, or the journal banner with the tab to open). False when a run or a
   * connect is going on and nothing was chosen.
   */
  function chooseBoard(b: UiBoard, tab?: TabId): boolean {
    if (state.running || connecting) return false;
    closeConnection();
    const want = tab ?? state.tab;
    resetChoices(b.id, b.tabs.includes(want) ? want : "install");
    demoConnected = true;
    recents.add(b.id);
    renderAll();
    focusBoard();
    return true;
  }

  /** Back to the list of boards. */
  function changeBoard(): void {
    if (state.running || connecting) return;
    closeConnection();
    const left = state.boardId;
    resetChoices(null, state.tab);
    runPanel.clear();
    forgetFolds(actionHost);
    forgetFolds(deviceHost);
    renderAll();
    boardList.show(left);
  }

  /** Close the connection and stay on the board. */
  function disconnect(): void {
    if (state.running || connecting) return;
    closeConnection();
    demoConnected = false;
    resetChoices(state.boardId, state.tab);
    renderAll();
    focusBoard();
  }

  const boardList = createBoardList(boards, recents, (b) => {
    chooseBoard(b);
  });

  function connectionView(board: UiBoard): ConnectionView {
    if (demoMod !== null && demoConnected) {
      const facts: Fact[] = [
        { label: board.idKind, value: board.deviceId, mono: true },
        { label: "Running", value: board.firmware },
        board.otafix === "stock" && bootKindOfVersion(board.bootloader) !== "gdfu"
          ? { label: "Bootloader", value: board.bootloader, badge: "Update suggested" }
          : { label: "Bootloader", value: board.bootloader },
        { label: "Flash", value: board.flash },
      ];
      return { status: "connected", error: null, note: null, facts, stale: false, simulated: true };
    }
    if (conn === null) {
      return {
        status: connecting ? "connecting" : "disconnected",
        error: connectError,
        note: connectNote,
        facts: [],
        stale: false,
        simulated: demo,
      };
    }
    // nRF52: maint reports the device id after the facts were taken (identify says it is read
    // when the maint tool starts); show the id the driver holds now.
    const liveId = isNrf(conn.driver) ? conn.driver.deviceId : null;
    // An action has the board in its bootloader (or the maint tool): the USB ids Connect read
    // are of the app that is no longer running, so the current state replaces them.
    const now = modeFact(
      isNrf(conn.driver) ? conn.driver.mode : undefined,
      state.running ? TAB_NAMES[state.tab].toLowerCase() : null,
    );
    const shown = conn.identity.facts.map((f) => ({
      label: f.label,
      value: f.label === "Device ID" ? (liveId ?? f.value) : f.value,
    }));
    return {
      status: "connected",
      error: null,
      note: null,
      facts: [
        ...(now === null
          ? shown
          : shown.some((f) => f.label === "Port")
            ? shown.map((f) => (f.label === "Port" ? now : f))
            : [...shown, now]),
        // One row for what runs: the driver's own App/Firmware fact when it gave one.
        ...(conn.identity.facts.some((f) => f.label === "App" || f.label === "Firmware")
          ? []
          : [{ label: "Firmware", value: FIRMWARE_LABEL[conn.identity.firmware] }]),
      ],
      stale: conn.stale,
      simulated: false,
    };
  }

  function renderDevice(): void {
    const board = current();
    deviceHost.hidden = board === null;
    if (board === null) {
      fill(deviceHost);
      return;
    }
    const restore = snapshotFocus(deviceHost);
    const connection = connectionView(board);
    const tag = release?.tag ?? null;
    renderDevicePanel(deviceHost, board, {
      connection,
      releaseTag: tag,
      locked: state.running || connecting,
      noFirmware: board.roles.length === 0 ? noFirmwareText(tag, releaseLoading) : null,
      // Connected, the Bootloader tab offers the same file.
      firmware: connection.status === "connected" ? null : firmwareFiles(board, tag, deps),
      wipe: connection.status === "connected" ? null : wipeUf2Field(board, tag, deps),
      onConnect: () => {
        void connect();
      },
      onDisconnect: disconnect,
      onChange: changeBoard,
    });
    restore();
    updateMap();
  }

  /** The Connect button: create the driver and connect (the light, read-only path). The port picker is the first await. */
  async function connect(): Promise<void> {
    if (demoMod !== null) {
      demoConnected = true;
      renderAll();
      focusBoard();
      return;
    }
    if (connecting || state.running || conn !== null) return;
    const base = boardById(state.boardId);
    const info = em.boards().find((b) => b.name === base?.id);
    if (base === null || info === undefined) return;
    connecting = true;
    connectError = null;
    connectNote = null;
    resetBootAsks();
    ui.setSteps(base.chip === "nRF52840" ? CONNECT_STEPS : null);
    renderDevice();
    let driver: DeviceDriver | null = null;
    let unlock: (() => void) | null = null;
    try {
      // The last port may still be closing, and opening it again would fail.
      if (closing !== null) {
        await settledWithin(closing, CLOSE_WAIT_MS);
        closing = null;
      }
      if (base.chip === "nRF52840") {
        unlock = await holdNode();
        if (unlock === null) throw new Error(OTHER_TAB_TEXT);
      }
      driver = await createDriver(info, { em, release: () => release });
      const ctx = makeRunCtx(QUIET_VIEW, new AbortController().signal, ui);
      // The light path where the driver has one; it writes nothing. An ESP32-S3 is restarted by it,
      // or waits in its loader (see its `connect`).
      const identity = await (driver.connect?.(ctx) ?? driver.identify(ctx));
      conn = { driver, identity, stale: false, unlock: unlock ?? (() => undefined) };
    } catch (e) {
      await driver?.close().catch((err: unknown) => {
        console.error(err);
      });
      unlock?.();
      const d = describeError(e, info);
      if (d.kind === "cancelled") {
        // Closing a chooser is the user's choice, not a failure.
        connectNote = "No device connected. Press Connect when you're ready.";
      } else {
        connectError = d.text;
        // The code is for whoever reads the console; the page shows plain words.
        console.error(`Connect failed${d.code === null ? "" : ` (${d.code})`}`, e);
      }
    } finally {
      connecting = false;
      renderAll();
      focusBoard();
    }
  }

  function updateMap(): void {
    const board = current();
    if (board) map.update(board, lightingFor(board, state.tab, state), state.running);
  }

  function renderAction(): void {
    const board = current();
    // The actions appear once a node is connected.
    actionHost.hidden = board === null || !isConnected();
    if (board === null || !isConnected()) {
      fill(actionHost);
      return;
    }
    const restore = snapshotFocus(actionHost);
    renderActionPanel(actionHost, board, deps);
    restore();
  }

  /** Read the chosen backup with its passphrase and show what the file holds. */
  async function checkBackup(): Promise<void> {
    const bk = state.bk;
    const board = current();
    if (bk?.bytes === undefined || board === null) return;
    try {
      const o = opsDeps();
      const parsed = await parseBackup(
        o.em,
        board.id,
        bk.bytes,
        bk.encrypted === true ? state.rpass : null,
        o.envelope,
      );
      const content = Array.from(parsed.files, ([n, b]) => `${n} ${formatSize(b.length)}`).join(
        ", ",
      );
      const device = parsed.meta.device;
      const nrfDriver = conn !== null && isNrf(conn.driver) ? conn.driver : null;
      const mine = nrfDriver !== null ? nrfDriver.deviceId : (conn?.identity.deviceId ?? null);
      // nRF52 learns its id when the maint tool starts; the restore checks it then, before writing.
      // A locked nRF54L15 gives no id either: Recover checks it after the chip erase.
      const locked54 = conn?.driver.board.chip === "nRF54L15" && mine === null;
      const later = (nrfDriver !== null && mine === null) || locked54;
      const same =
        later || (device !== null && mine !== null && device.toUpperCase() === mine.toUpperCase());
      // ESP32-S3 and nRF54L15: one full image. nRF52: "Everything" means the app too, and is the
      // default when the node no longer runs EmberMesh (its app differs from the backup's).
      const app =
        nrfDriver === null
          ? savedApp(parsed.files)
          : appToPutBack(parsed.files, nrfDriver.board.app.addr);
      const hasApp = app !== undefined;
      const full =
        nrfDriver !== null
          ? hasApp && conn?.identity.firmware !== "embermesh"
          : parsed.files.has("full.bin");
      const info = { unencrypted: parsed.unencrypted, warning: parsed.warning };
      for (const f of parsed.files.values()) f.fill(0);
      if (state.bk !== bk) return;
      deps.update({
        bk: {
          ...bk,
          from: later
            ? `${device ?? "unknown"} (${
                locked54
                  ? "checked against the chip after it is erased"
                  : "checked against the node when the maint tool starts"
              })`
            : (device ?? "unknown"),
          same,
          full,
          hasApp,
          content,
          parsed: info,
        },
        bkError: null,
      });
    } catch (e) {
      if (state.bk !== bk) return;
      const unread = { ...bk };
      delete unread.parsed;
      deps.update({ bk: unread, bkError: describeError(e).text });
    }
  }

  /** A backup file was chosen or dropped: show it, and open it now if it needs no passphrase. */
  function useBackup(f: { name: string; bytes: Uint8Array }): void {
    const encrypted = hasMagic(f.bytes);
    deps.update({
      bk: {
        name: f.name,
        from: "",
        same: false,
        full: false,
        content: "",
        bytes: f.bytes,
        encrypted,
      },
      clone: false,
      rpass: "",
      bkError: null,
    });
    if (!encrypted) void checkBackup();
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
      // The button is aria-disabled while the acknowledgement is missing; refuse here too.
      const b = current();
      if (
        b !== null &&
        state.tab === "install" &&
        ackBlocks(b, state.src, acks.get(b.id)) &&
        b.roles.length > 0
      ) {
        return;
      }
      void begin();
    },
    untestedAcked: (boardId) => acks.get(boardId),
    setUntestedAck(boardId, on) {
      acks.set(boardId, on);
    },
    connected: isConnected,
    flashMap: map.element,
    hasBackup() {
      const b = current();
      if (b === null) return false;
      // nRF52 may not know its id yet (maint reads it); then any backup of the board stands.
      return session.backups.some(
        (x) =>
          x.board === b.id &&
          (b.deviceId === "" || x.deviceId.toUpperCase() === b.deviceId.toUpperCase()),
      );
    },
    demo,
    releaseTag: () => release?.tag ?? null,
    releaseLoading: () => releaseLoading,
    async downloadVerified(path, name) {
      const loaded = release;
      const entry = loaded?.manifest.files.find((f) => f.path === path);
      if (loaded === null || entry === undefined) {
        throw new Error("This file is not in the loaded release.");
      }
      const asked = state.downloads;
      const img = await loaded.fetchVerified(entry);
      // Another board or release was chosen meanwhile: drop the file, never save it unannounced.
      if (asked === state.downloads) downloadBytes(name, img.bytes);
    },
    loadSampleBackup(same, fileName) {
      if (demoMod === null) return;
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
          parsed: { unencrypted: false, warning: null },
        },
      });
    },
    chooseBackup() {
      // openBackupFile opens its picker before its first await: inside this click.
      whenRead(openBackupFile(), useBackup, (d) => {
        deps.update({ bkError: d.text });
      });
    },
    dropBackup(file) {
      whenRead(readDropped(file), useBackup, (d) => {
        deps.update({ bkError: d.text });
      });
    },
    checkBackup() {
      void checkBackup();
    },
    chooseLocal() {
      whenRead(
        pickLocalFirmware(),
        (f) => {
          deps.update({ local: f, localAck: false });
        },
        (d) => {
          runPanel.log("error", d.text);
        },
      );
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

  /** Hand a backup file to the user. The dialog's button gives the save picker a fresh gesture. */
  async function save(name: string, bytes: Uint8Array): Promise<string> {
    await ui.instruct({
      title: "Save the backup file",
      body: name.startsWith(UNVERIFIED_NAME)
        ? `Choose where to keep ${name}. It is unverified: the page can't tell whether the node's data is complete, so the file may hold only a part of it. Keep any backup file you saved earlier.`
        : `Choose where to keep ${name}. Keep it somewhere you can find again: it is the way back if something goes wrong.`,
      action: "Save file…",
    });
    return saveFile(name, bytes);
  }

  /** nRF52: Connect showed the USB ids only; an action's identify read the drive. Show those facts. */
  function refreshIdentity(c: Connected): void {
    if (!isNrf(c.driver)) return;
    const full = c.driver.identity;
    // identify reads no version: keep what Connect read (`stale` covers a write since).
    if (full !== null) {
      c.identity = { ...full, version: full.version ?? c.identity.version ?? null };
      return;
    }
    // Something was sent since the drive was read, so what its app area held says nothing now.
    const kept = { ...c.identity };
    delete kept.app;
    c.identity = kept;
  }

  /** What Connect said the node was doing ("Now") is over: say `now` instead, or nothing. */
  function setNow(c: Connected, now: string | null): void {
    const facts = c.identity.facts.flatMap((f) =>
      f.label !== "Now" ? [f] : now === null ? [] : [{ ...f, value: now }],
    );
    c.identity = { ...c.identity, facts };
  }

  async function begin(): Promise<void> {
    const board = current();
    if (!board || state.running) return;
    if (demoMod === null && conn === null) return;
    const controller = new AbortController();
    abort = controller;
    const tab = state.tab;
    const snapshot = { ...state, wipe: { ...state.wipe } };
    // An install of a release on an untested board: the result asks for a report.
    const untestedInstall =
      tab === "install" && board.status === "untested" && snapshot.src === "release";
    let started = true;
    try {
      if (demoMod !== null) {
        // The first thing runDemo does is open its dialog, inside this click.
        const outcome = await demoMod.runDemo({
          board,
          tab,
          state: snapshot,
          ui,
          view: runPanel,
          signal: controller.signal,
          release: release?.tag ?? null,
          onBegin: () => {
            state.running = true;
            rel.setBusy(true);
            renderDevice();
            renderAction();
            updateMap();
          },
        });
        if (outcome.status === "done" && outcome.backup) state.lastBk = outcome.backup;
        started = outcome.status !== "declined";
        return;
      }
      const c = conn;
      if (c === null) return;
      state.running = true;
      rel.setBusy(true);
      renderDevice();
      renderAction();
      updateMap();
      ui.setSteps(
        board.chip === "nRF52840" ? (tab === "install" ? INSTALL_STEPS : ACTION_STEPS) : null,
      );
      runPanel.begin(runTitle(tab, board), []);
      runPanel.log(
        "info",
        board.deviceId === ""
          ? `> ${tab} on ${board.name}`
          : `> ${tab} on ${board.name} (${board.idKind} ${board.deviceId})`,
      );
      const runCtx = makeRunCtx(runPanel, controller.signal, ui);
      // nRF52: the device id arrives mid-run (maint logs it); show it in the device panel then.
      const nrfDriver = isNrf(c.driver) ? c.driver : null;
      let shownId = nrfDriver?.deviceId ?? null;
      let shownMode = nrfDriver?.mode ?? null;
      // The panel shows the id and what the board is doing now (app, bootloader, maint tool).
      const syncDevice = (): void => {
        const id = nrfDriver?.deviceId ?? null;
        const mode = nrfDriver?.mode ?? null;
        if (id !== shownId || mode !== shownMode) {
          shownId = id;
          shownMode = mode;
          renderDevice();
        }
      };
      const ctx: typeof runCtx = {
        ...runCtx,
        log: (level, text) => {
          runCtx.log(level, text);
          syncDevice();
        },
        progress: (p) => {
          runCtx.progress(p);
          syncDevice();
        },
      };
      try {
        const out = await runAction(tab, {
          board,
          state: snapshot,
          release,
          driver: c.driver,
          session,
          ctx,
          save,
        });
        if (out.backup) state.lastBk = out.backup;
        if (out.wrote) {
          c.stale = true;
          setNow(c, null);
        }
        refreshIdentity(c);
        runPanel.log("info", "Finished.");
        runPanel.finish("done");
        if (untestedInstall) {
          runPanel.setNote(
            h(
              "p",
              {},
              "Installed. This board is untested: please tell us how it went. ",
              reportLink(board.name, release?.tag ?? null, REPORT_LINK_TEXT),
            ),
          );
        }
      } catch (e) {
        const d = describeError(e);
        // Stopped mid bootloader update: what the panel showed of the node is out of date.
        if (d.code === "E_OTAFIX_PAUSED") c.stale = true;
        // Disconnect does not start a node whose write was cut short, and may have no link left to
        // start one after another failure.
        if (e instanceof DeviceError) {
          setNow(
            c,
            e.state === "interrupted"
              ? null
              : "Not running its firmware. If Disconnect does not start it, press RST.",
          );
        }
        refreshIdentity(c);
        if (d.kind === "failed") {
          runPanel.log("error", d.text);
          if (d.code !== null) runPanel.log("info", `Details: ${d.code}`);
          runPanel.finish("failed");
          if (untestedInstall) {
            runPanel.setNote(
              h(
                "p",
                {},
                reportLink(board.name, release?.tag ?? null, REPORT_FAILURE_TEXT),
                " ",
                FAILURE_HINT,
              ),
            );
          }
        } else {
          runPanel.log("warn", d.text);
          runPanel.finish("stopped");
        }
      }
    } catch (e) {
      const d = describeError(e);
      runPanel.log("error", d.text);
      if (d.code !== null) runPanel.log("info", `Details: ${d.code}`);
      runPanel.finish("failed");
    } finally {
      abort = null;
      state.running = false;
      state.rpass = "";
      Object.assign(state, bootAsksAfterRun(state));
      rel.setBusy(false);
      renderAll();
      // The button that started the run was rebuilt; put focus on the result.
      if (started) document.getElementById("run-title")?.focus();
    }
  }

  runPanel.onStop(() => {
    abort?.abort();
  });

  const pending = demoMod === null ? journalRead() : null;
  const note = h(
    "section",
    {
      class: demoMod === null ? "band note" : "band note demo-note",
      "aria-label": demoMod === null ? "Browser support" : "Demo build",
    },
    h(
      "div",
      { class: "wrap" },
      demoMod === null ? null : h("span", {}, DEMO_NOTICE),
      h("span", {}, "Chrome or Edge on desktop · Web Serial · WebUSB"),
    ),
  );
  const mainEl = h(
    "main",
    { class: "band", id: "main" },
    h(
      "div",
      { class: "wrap" },
      boardList.element,
      deviceHost,
      actionHost,
      runPanel.element,
      h(
        "div",
        { class: "foot" },
        h("span", {}, "Runs locally in your browser."),
        h(
          "span",
          {},
          demoMod === null
            ? "Source: github.com/embermesh-rs/flasher"
            : "Source: github.com/embermesh-rs/flasher · demo build",
        ),
      ),
    ),
  );
  const finishBoard =
    pending !== null && otafixResumable(pending, pending.board) ? boardById(pending.board) : null;
  const banner =
    pending === null
      ? null
      : journalBanner(
          pending,
          finishBoard === null ? null : () => chooseBoard(finishBoard, "bootloader"),
        );
  fill(root, header(rel, "h1", "install"), banner, note, mainEl);
  renderAll();
  void loadList();
}
