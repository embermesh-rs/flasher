// Page shell and wiring: header, board list, chosen board, action panel, run panel.
// Boards come from the catalog (em-web), releases from the same-origin firmware proxy (the list
// is untrusted; every manifest signature and file hash is checked here), runs from the operations in src/ops on a driver the Connect button creates. The
// simulated runs of ./demo load only with `?demo=1` and never touch a driver.
import { noFirmwareText, renderActionPanel, wipeUf2Field, type ActionDeps } from "./action-panel";
import { parseBackup, savedApp } from "../backup/archive";
import { hasMagic } from "../backup/envelope";
import { catalogBoards, withRelease } from "../catalog/boards";
import { loadRelease, type Release } from "../catalog/manifest";
import {
  canHideCandidates,
  defaultTag,
  listedTags,
  loadReleaseTags,
  shippedPolicy,
  tagLabels,
} from "../catalog/releases";
import type { BootKind } from "../catalog/types";
import { compareTags, isFinalTag } from "../../scripts/lib/releases-list.mjs";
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
import { journalClear, journalRead, newSession, sha256Hex } from "../ops/session";
import type { SessionBackup } from "../ops/types";
import { openBackupFile, saveFile, seesSaves } from "../transport/fsa";
import * as em from "../wasm/em";
import { runAction, runTitle } from "./actions";
import { modeFact, renderDevicePanel, type ConnectionView, type Fact } from "./device-panel";
import { fill, forgetFolds, h, snapshotFocus } from "./dom";
import { describeError, journalNotice } from "./errors";
import { pickLocalFirmware, readDropped, readDroppedFirmware } from "./files";
import { firmwareFiles } from "./firmware-files";
import { createFlashMap } from "./flashmap";
import { downloadBytes } from "./download";
import { formatSize } from "./format";
import { header, pageNav } from "./header";
import { inspectFile } from "./inspect-file";
import { guardLeaving } from "./leave-guard";
import { OTHER_TITLE, renderOther, runsText } from "./other-panel";
import {
  mayChangeTable,
  otherBlocked,
  otherBoot,
  otherRun,
  putBackRun,
  sameId,
  type MappedRun,
} from "./other-run";
import { createBoardList } from "./picker";
import { createRecents } from "./recents";
import { bootAsksAfterRun, lightingFor } from "./rules";
import { createRunPanel, makeRunCtx, type RunView } from "./run-log";
import {
  initialState,
  TAB_NAMES,
  type OtherDone,
  type SavedBackup,
  type SealedBackup,
  type TabId,
  type UiBoard,
  type UiState,
} from "./state";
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
import { VIEW_HREF, VIEW_TITLE, viewOf, type ViewId } from "./view";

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

/** A run of the "Flash other firmware" view. */
interface OtherRunNow {
  does: "flash" | "back";
  tab: TabId;
  boot: BootKind | null;
}

/** The connection to a node: its driver, what it said it is, and whether we wrote since. */
interface Connected {
  driver: DeviceDriver;
  identity: Identity;
  stale: boolean;
  /**
   * nRF52: a bootloader update paused with the new bootloader on. The drive read before shows the
   * old one, so what it said no longer counts.
   */
  paused?: boolean;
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
  // Kept across a new list; a reload starts unticked.
  const candidates = h("input", {
    type: "checkbox",
    id: "release-rcs",
    "data-key": "release-rcs",
  });
  const candidatesRow = h(
    "label",
    { class: "rel-rcs", for: "release-rcs", hidden: true },
    candidates,
    "Show release candidates",
  );
  const candidateBadge = h("span", { class: "badge b-rc", hidden: true }, "Release candidate");
  const sync = (): void => {
    select.disabled = busy || !ready;
    candidates.disabled = select.disabled;
    candidatesRow.hidden = !ready || !canHideCandidates(offered);
    candidateBadge.hidden = !ready || isFinalTag(select.value);
  };
  const only = (text: string): void => {
    ready = false;
    select.replaceChildren(h("option", {}, text));
    sync();
  };
  const list = (selected: string): void => {
    select.replaceChildren(
      ...tagLabels(listedTags(offered, candidates.checked)).map(({ tag, label, candidate }) =>
        h("option", { value: tag, class: candidate ? "rc" : null }, label),
      ),
    );
    select.value = selected;
    sync();
  };
  select.addEventListener("change", () => {
    sync();
    onSelect(select.value);
  });
  candidates.addEventListener("change", () => {
    const was = select.value;
    // A candidate about to leave the list gives way to the latest final, which is then loaded.
    const now = listedTags(offered, candidates.checked).includes(was)
      ? was
      : (defaultTag(offered) ?? "");
    list(now);
    if (now !== was) onSelect(now);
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
      candidatesRow,
      retry,
      candidateBadge,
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
      ready = true;
      list(defaultTag(tags) ?? "");
    },
    show(status, detail, signed) {
      retryFor = "manifest";
      retry.hidden = status !== "error";
      // The date comes from the signed manifest, not from the list. A candidate above the latest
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

/** Mount the flasher. False when it could not start and shows why instead. */
export async function mountApp(root: HTMLElement): Promise<boolean> {
  const demo = isDemoUrl(location.search);
  try {
    await em.initEm();
  } catch (e) {
    mountBroken(root, e instanceof Error ? e.message : "unknown error");
    return false;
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
  /** The action of the run going on; only read while `state.running`. */
  let runningTab: TabId = "install";
  let conn: Connected | null = null;
  /** The last connection's close, until Connect has waited for it. */
  let closing: Promise<void> | null = null;
  let connecting = false;
  let connectError: string | null = null;
  let connectNote: string | null = null;

  const deviceHost = h("section", { id: "device" });
  const actionHost = h("section", { id: "action" });
  // "Flash other firmware": the other view of this page, in place of the hosts above.
  const otherHost = h("section", { id: "other" });
  // Outside the hosts, which are rebuilt: a screen reader hears what a chosen file's check says.
  const said = h("p", { class: "sr-only", role: "status" });
  let view: ViewId = viewOf(location.hash) ?? "install";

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
          firmware: conn.paused === true ? "unknown" : conn.identity.firmware,
          app: conn.identity.app ?? null,
          drive: conn.paused !== true && info !== null && text !== null ? { info, text } : null,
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
    const install = view === "install";
    boardList.element.hidden = !install || state.boardId !== null;
    otherLink.hidden = boardList.element.hidden;
    otherHost.hidden = install;
    if (install) fill(otherHost);
    else {
      for (const host of [deviceHost, actionHost]) {
        host.hidden = true;
        fill(host);
      }
    }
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
  /** Counts the reads, and which one gave the file shown now: an earlier one comes too late. */
  let reads = 0;
  const shownRead = { firmware: 0, backup: 0 };

  /**
   * Hand on a file once it is read, or why it could not be. Nothing happens if the person went on
   * to another node in the meantime, or if a file of this kind chosen after it was read first. (A
   * later choice that was cancelled changes nothing.)
   */
  function whenRead<T>(
    kind: keyof typeof shownRead,
    file: Promise<T>,
    use: (f: T) => void,
    fail: (d: ReturnType<typeof describeError>) => void,
  ): void {
    const asked = choices;
    const nth = ++reads;
    /** Whether this is still the latest one; from then on, an earlier one is not. */
    const latest = (): boolean => {
      if (asked !== choices || nth < shownRead[kind]) return false;
      shownRead[kind] = nth;
      return true;
    };
    file.then(
      (f) => {
        if (latest()) use(f);
      },
      (e: unknown) => {
        const d = describeError(e);
        if (d.kind !== "cancelled" && latest()) fail(d);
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
    // By node, as the backups in this tab, which stay too.
    const { tableChanged } = state;
    Object.assign(state, initialState(boardId), { tab, downloads, tableChanged });
  }

  /** Focus the heading of what is shown now. */
  const focusBoard = (): void => {
    const id =
      view === "other"
        ? isConnected() && state.otherDone !== null
          ? "other-done-h"
          : "other-h"
        : state.boardId === null
          ? "pick-h"
          : "device-h";
    document.getElementById(id)?.focus();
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
    demoConnected = view === "install";
    if (view === "install") recents.add(b.id);
    renderAll();
    // In the other view the board is chosen in a list box, which keeps the focus.
    if (view === "install") focusBoard();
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
    // That run was on the last node.
    if (view === "other") runPanel.clear();
    renderAll();
    focusBoard();
  }

  const boardList = createBoardList(boards, recents, (b) => {
    chooseBoard(b);
  });

  const otherLink = h(
    "p",
    { class: "other-link" },
    "Not EmberMesh? ",
    h("a", { href: VIEW_HREF.other }, OTHER_TITLE),
  );

  /** Show the view of the hash. The node stays connected, and a run goes on. */
  function followView(): void {
    const next = viewOf(location.hash);
    if (next === null || next === view) return;
    view = next;
    // Each view asks for the bootloader in its own way: a choice made in one is none in the other.
    if (!state.running) resetBootAsks();
    showView();
    renderAll();
    focusBoard();
  }

  function showView(): void {
    document.title = VIEW_TITLE[view];
    root.querySelector(".pagenav")?.replaceWith(pageNav(view));
  }

  /** Hashes of backup files that were only downloaded, without the user's word that they arrived. */
  const unseen = new Set<string>();
  /** Whether a session backup is known to be on the user's disk. */
  const onDisk = (b: SessionBackup): boolean =>
    b.savedSha256 !== null && !unseen.has(b.savedSha256);

  /**
   * Whether this tab holds a backup of the connected node: any, or the saved one that finishing a
   * stopped bootloader update goes by.
   */
  function holdsBackup(which: "any" | "finish"): boolean {
    const b = current();
    if (b === null) return false;
    // nRF52 may not know its id yet (maint reads it); then any backup of the board stands.
    return session.backups.some(
      (x) =>
        x.board === b.id &&
        (which === "any" || (x.savedSha256 !== null && x.forFinish === true)) &&
        (b.deviceId === "" || x.deviceId.toUpperCase() === b.deviceId.toUpperCase()),
    );
  }

  /**
   * `held` of the other view (other-panel.ts). An install uses the newest backup of the node, so
   * that one counts, not an older one that was saved.
   */
  function otherHeld(): boolean {
    const b = current();
    if (b === null) return false;
    if (b.lockedBoot !== undefined) return holdsBackup("finish");
    const newest = session.current(b.id, b.deviceId === "" ? null : b.deviceId);
    return newest !== null && onDisk(newest);
  }

  /** The tag that "Flash other firmware" may go by; the demo needs no release. */
  const otherTag = (): string | null => release?.tag ?? (demo ? "demo" : null);

  function renderOtherView(): void {
    const board = current();
    // The release only matters here where it is missing: an nRF52840 needs a tool from it.
    rel.element.hidden = !(board?.chip === "nRF52840" && otherTag() === null);
    const restore = snapshotFocus(otherHost);
    renderOther(otherHost, board, {
      getState: () => state,
      update: (patch) => {
        deps.update(patch);
      },
      quiet: (patch) => {
        deps.quiet(patch);
      },
      boards,
      connection:
        board === null
          ? {
              status: "disconnected",
              error: null,
              note: null,
              facts: [],
              stale: false,
              simulated: demo,
            }
          : connectionView(board),
      runs:
        conn !== null
          ? conn.stale
            ? ""
            : runsText(conn.identity)
          : demo && board !== null && state.otherDone === null
            ? `Runs ${board.firmware} now.`
            : "",
      locked: connecting,
      releaseTag: otherTag(),
      releaseLoading,
      held: otherHeld(),
      chooseBoard(id) {
        const b = boardById(id);
        if (b !== null) chooseBoard(b);
      },
      connect() {
        if (state.boardId !== null) recents.add(state.boardId);
        void connect();
      },
      disconnect,
      chooseFile: () => {
        deps.chooseLocal();
      },
      dropFile(file) {
        takeFile(readDroppedFirmware(file));
      },
      start() {
        const b = current();
        if (b === null) return;
        const held = otherHeld();
        if (otherBlocked(b, state, otherTag(), releaseLoading, held) !== null) return;
        void begin({ ...otherRun(b, state, held), does: "flash" });
      },
      putBack() {
        const b = current();
        const run = b === null ? null : putBackRun(b, state);
        if (run !== null) void begin({ ...run, does: "back" });
      },
    });
    restore();
  }

  /** A firmware file was chosen or dropped: show it, and say whether it fits the board. */
  function takeFile(file: Promise<{ name: string; bytes: Uint8Array }>): void {
    whenRead(
      "firmware",
      file,
      (f) => {
        deps.update({ local: f, localAck: false, fileCheck: null });
        void checkFile(f);
      },
      (d) => {
        if (view === "install") {
          runPanel.log("error", d.text);
          return;
        }
        deps.update({
          local: null,
          localAck: false,
          fileCheck: { ok: false, text: d.text, code: d.code },
        });
        said.textContent = d.text;
      },
    );
  }

  async function checkFile(f: NonNullable<UiState["local"]>): Promise<void> {
    const info = em.boards().find((b) => b.name === state.boardId);
    if (info === undefined) return;
    const table = conn?.identity.espTable;
    const fileCheck = await inspectFile(info, f, table, conn !== null);
    // Another file or board was chosen meanwhile, or a run made the table out of date.
    if (state.local !== f || conn?.identity.espTable !== table) return;
    deps.update({ fileCheck });
    if (view === "other") said.textContent = fileCheck.text;
  }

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
      state.running ? TAB_NAMES[runningTab].toLowerCase() : null,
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
    if (view === "other") {
      renderOtherView();
      return;
    }
    rel.element.hidden = false;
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
    // One panel shows all of the other view, and renderDevice draws it.
    if (view === "other") return;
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
      if (view === "other") renderOtherView();
      else renderAction();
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
    hasBackup: () => holdsBackup("any"),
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
      whenRead("backup", openBackupFile(), useBackup, (d) => {
        deps.update({ bkError: d.text });
      });
    },
    dropBackup(file) {
      whenRead("backup", readDropped(file), useBackup, (d) => {
        deps.update({ bkError: d.text });
      });
    },
    checkBackup() {
      void checkBackup();
    },
    chooseLocal() {
      const b = current();
      if (demoMod !== null) {
        if (b !== null) deps.update(demoMod.sampleFirmware(b));
        return;
      }
      takeFile(pickLocalFirmware());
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

  /**
   * Hand a backup file to the user. The dialog's button gives the save picker a fresh gesture.
   * `relied`: the run goes on to change the node, so a download, which the page can't follow, needs
   * the user's word that the file is there.
   */
  async function save(name: string, bytes: Uint8Array, relied: boolean): Promise<string> {
    await ui.instruct({
      title: "Save the backup file",
      body: name.startsWith(UNVERIFIED_NAME)
        ? `Choose where to keep ${name}. It is unverified: the page can't tell whether the node's data is complete, so the file may hold only a part of it. Keep any backup file you saved earlier.`
        : `Choose where to keep ${name}. Keep it somewhere you can find again: it is the way back if something goes wrong.`,
      action: "Save file…",
    });
    if (!relied) {
      const chosen = await saveFile(name, bytes);
      if (!seesSaves()) unseen.add(await sha256Hex(bytes));
      return chosen;
    }
    return saveFile(name, bytes, () =>
      ui.confirm({
        title: "Is the backup file saved?",
        body: `Your browser downloads ${name}, but the page can't see whether it arrives. Look for it in your downloads folder now. The run goes on to change the node, and this file is the way back.`,
        action: "Yes, it is there",
        cancel: "No",
      }),
    );
  }

  /** nRF52: Connect showed the USB ids only; an action's identify read the drive. Show those facts. */
  function refreshIdentity(c: Connected): void {
    if (!isNrf(c.driver)) return;
    const full = c.driver.identity;
    // identify reads no version: keep what Connect read (`stale` covers a write since).
    if (full !== null) {
      delete c.paused;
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

  /**
   * A run may have changed the node: the partition table that Connect read says nothing now, and
   * neither does what was said about a file that goes by it.
   */
  function forgetTable(c: Connected): void {
    if (c.identity.espTable === undefined) return;
    const kept = { ...c.identity };
    delete kept.espTable;
    c.identity = kept;
    if (state.local === null) return;
    state.fileCheck = null;
    void checkFile(state.local);
  }

  /** Whether a backup holds the node's app, and whether the page could prove it whole. */
  function worthOf(
    board: UiBoard,
    b: SessionBackup | null,
  ): Pick<SealedBackup, "hasApp" | "unverified"> {
    const app = em.boards().find((b) => b.name === board.id)?.app.addr;
    const hasApp =
      demo ||
      board.chip !== "nRF52840" ||
      (b !== null && app !== undefined && appToPutBack(b.files, app) !== undefined);
    return { hasApp, unverified: b?.unverified !== undefined };
  }

  /** A backup that can't stand in for `kept`: it is unverified, or has no app, and `kept` isn't. */
  function holdsLess(b: Pick<SealedBackup, "hasApp" | "unverified">, kept: SealedBackup): boolean {
    return (b.unverified && !kept.unverified) || (kept.hasApp && !b.hasApp);
  }

  /**
   * Keep what "Put the old firmware back" needs: a copy of the backup file just saved. Once a run
   * has begun to change the node, its earlier copy stays: a later run backs up what a stopped write
   * left. So does a verified one, which an unverified one can't stand in for, and one that holds
   * the app, which one without can't.
   */
  function keepSealed(board: UiBoard, name: string, bytes: Uint8Array, passphrase: string): void {
    // The newest one is what this run has just read and saved. The demo has none.
    const b = session.current(board.id, null);
    const next: SealedBackup = {
      boardId: board.id,
      deviceId: b?.deviceId ?? board.deviceId,
      name,
      bytes: bytes.slice(),
      // Not awaited: the run is waiting for this save to return.
      savedSha256: sha256Hex(bytes),
      passphrase,
      ...worthOf(board, b),
      wrote: false,
    };
    const kept = state.sealed;
    if (
      kept !== null &&
      sameId(kept.deviceId, next.deviceId) &&
      (kept.wrote || holdsLess(next, kept))
    ) {
      return;
    }
    state.sealed = next;
  }

  /**
   * A run is about to rely on the backup in this tab. A kept copy of another save is out of date
   * then, unless a run has written since it was taken or the newer one holds less: that one stays
   * the good copy.
   */
  async function dropStaleSealed(board: UiBoard): Promise<void> {
    const kept = state.sealed;
    const used = session.current(board.id, board.deviceId === "" ? null : board.deviceId);
    if (kept === null || kept.wrote || used === null) return;
    if (sameId(kept.deviceId, used.deviceId) && holdsLess(worthOf(board, used), kept)) return;
    if ((await kept.savedSha256) !== used.savedSha256) state.sealed = null;
  }

  /**
   * What a run of the other view leaves behind; its page says how it went. `harmless`: the user
   * backed out before the run had begun to change the node.
   */
  function otherEnded(
    run: OtherRunNow,
    snapshot: UiState,
    how:
      | { done: true; backup: SavedBackup | null; earlier?: string | null }
      | { done: false; harmless: boolean },
  ): void {
    // `sealed` has its own passphrase; nothing else needs these after a run that is done.
    const forget = { pw1: "", pw2: "", local: null, fileCheck: null };
    if (run.does === "back") {
      const d = state.otherDone;
      if (how.done) {
        const unverified = state.sealed?.unverified === true;
        // From the form there is no install that went before.
        const before = d ?? { file: "", backup: null, boot: null };
        const otherDone = { ...before, back: "done", unverified };
        Object.assign(state, { ...forget, sealed: null, otherDone });
      } else if (d !== null && !how.harmless) state.otherDone = { ...d, back: "stopped" };
      return;
    }
    if (!how.done) return;
    const boot = run.tab === "bootloader" ? run.boot : null;
    const otherDone: OtherDone = {
      file: snapshot.local?.name ?? "",
      backup: how.backup,
      boot,
      back: "no",
    };
    if (how.earlier !== undefined) otherDone.earlier = how.earlier;
    Object.assign(state, { ...forget, otherDone });
  }

  /** Without `other`: the action of the Install view's tab. */
  async function begin(other?: MappedRun & Pick<OtherRunNow, "does">): Promise<void> {
    const board = current();
    if (!board || state.running) return;
    if (demoMod === null && conn === null) return;
    const controller = new AbortController();
    abort = controller;
    const tab = other?.tab ?? state.tab;
    const from = other?.state ?? state;
    const snapshot = { ...from, wipe: { ...from.wipe } };
    const mine: OtherRunNow | null =
      other === undefined
        ? null
        : { does: other.does, tab, boot: otherBoot(board, snapshot)?.kind ?? null };
    const title =
      mine === null
        ? runTitle(tab, board)
        : `${mine.does === "back" ? "Put the old firmware back" : OTHER_TITLE} · ${board.name}`;
    runningTab = tab;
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
          title,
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
        if (outcome.status === "done") {
          if (outcome.backup) {
            state.lastBk = outcome.backup;
            if (mine !== null) {
              keepSealed(board, outcome.backup.name, new Uint8Array(1), snapshot.pw1);
            }
          }
          if (mine !== null) otherEnded(mine, snapshot, { done: true, backup: outcome.backup });
        }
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
      runPanel.begin(title, []);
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
      // Whether the run had begun to change the node when it ended.
      let wrote = false;
      const ctx: typeof runCtx = {
        ...runCtx,
        wrote: () => {
          wrote = true;
        },
        log: (level, text) => {
          runCtx.log(level, text);
          syncDevice();
        },
        progress: (p) => {
          runCtx.progress(p);
          syncDevice();
        },
      };
      const saveIt = (name: string, bytes: Uint8Array): Promise<string> =>
        save(name, bytes, tab === "install" || tab === "bootloader");
      try {
        if (tab === "install" && !snapshot.backupFirst) await dropStaleSealed(board);
        const out = await runAction(tab, {
          board,
          state: snapshot,
          release,
          driver: c.driver,
          session,
          ctx,
          ...(mine?.does === "flash" ? { accepts: onDisk } : {}),
          save:
            mine?.does === "flash"
              ? async (name, bytes) => {
                  const chosen = await saveIt(name, bytes);
                  keepSealed(board, chosen, bytes, snapshot.pw1);
                  return chosen;
                }
              : saveIt,
        });
        wrote = out.wrote;
        if (out.backup) state.lastBk = out.backup;
        // The node is as in the backup just taken.
        if (tab === "backup" && sameId(state.tableChanged ?? "", board.deviceId)) {
          state.tableChanged = null;
        }
        if (mine !== null) otherEnded(mine, snapshot, { ...out, done: true });
        // The node is no longer as the other view left it.
        else if (out.wrote) Object.assign(state, { sealed: null, otherDone: null });
        if (out.wrote) {
          c.stale = true;
          setNow(c, null);
        }
        refreshIdentity(c);
        delete c.paused;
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
        const d = describeError(e, null, wrote);
        // Sending the tool that reads an nRF52840 was cut short, or it is still in place of the app.
        wrote ||=
          (e instanceof DeviceError && e.state === "interrupted") || nrfDriver?.mode === "maint";
        // Stopped mid bootloader update: what the panel showed of the node is out of date.
        if (d.code === "E_OTAFIX_PAUSED") c.stale = true;
        if (mine !== null) {
          otherEnded(mine, snapshot, { done: false, harmless: d.kind === "cancelled" && !wrote });
        }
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
        if (d.code === "E_OTAFIX_PAUSED") c.paused = true;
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
      if (wrote) {
        if (state.sealed !== null) state.sealed.wrote = true;
        if (
          board.chip === "ESP32-S3" &&
          mayChangeTable({ tab, does: mine?.does ?? null, keep: snapshot.keep })
        ) {
          state.tableChanged = board.deviceId;
        }
        forgetTable(c);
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
      // The other view keeps showing which bootloader was chosen: a retry must not lose it.
      Object.assign(
        state,
        bootAsksAfterRun(state),
        mine === null || view === "install" ? {} : { bootChoice: state.bootChoice },
      );
      rel.setBusy(false);
      renderAll();
      // The button that started the run was rebuilt; put focus on the result.
      const shown = mine !== null && view === "other" ? state.otherDone : null;
      if (started && shown !== null && shown.back !== "stopped") focusBoard();
      else if (started) document.getElementById("run-title")?.focus();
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
      otherLink,
      deviceHost,
      actionHost,
      otherHost,
      said,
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
          finishBoard === null
            ? null
            : () => {
                const chosen = chooseBoard(finishBoard, "bootloader");
                // The tabs are on the Install view.
                if (chosen && view === "other") location.hash = VIEW_HREF.install;
                return chosen;
              },
        );
  fill(root, header(rel, "h1", view), banner, note, mainEl);
  showView();
  window.addEventListener("hashchange", followView);
  // A file dropped beside its box would make the browser open it and leave the page.
  window.addEventListener("dragover", (e) => {
    if (e.defaultPrevented || e.dataTransfer?.types.includes("Files") !== true) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "none";
  });
  window.addEventListener("drop", (e) => {
    if (e.dataTransfer?.types.includes("Files") === true) e.preventDefault();
  });
  renderAll();
  void loadList();
  return true;
}
