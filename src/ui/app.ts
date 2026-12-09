// Page shell and wiring: header, device panel, action panel, run panel.
// Boards come from the catalog (em-web), releases from the signed manifests mirrored into the
// build, runs from the operations in src/ops on a driver the Connect button creates. The
// simulated runs of ./demo load only with `?demo=1` and never touch a driver.
import { renderActionPanel, type ActionDeps } from "./action-panel";
import { parseBackup } from "../backup/archive";
import { hasMagic } from "../backup/envelope";
import { catalogBoards, withRelease } from "../catalog/boards";
import { loadRelease, type Release } from "../catalog/manifest";
import { otafixFor } from "../catalog/policy";
import { createDriver } from "../drivers";
import type { DeviceDriver, Identity } from "../drivers/types";
import { RELEASE_TAGS } from "../generated/releases";
import { isNrf } from "../ops/common";
import { opsDeps } from "../ops/deps";
import { otafixFinishOffered, otafixResumable } from "../ops/otafix";
import { otafixVerdict } from "../ops/otafix-rules";
import { journalClear, journalRead, newSession } from "../ops/session";
import { openBackupFile, saveFile } from "../transport/fsa";
import * as em from "../wasm/em";
import { runAction, runTitle } from "./actions";
import { modeFact, renderDevicePanel, type ConnectionView, type Fact } from "./device-panel";
import { fill, h, snapshotFocus, svgIcon } from "./dom";
import { describeError, journalNotice } from "./errors";
import { pickLocalFirmware, readDropped } from "./files";
import { createFlashMap } from "./flashmap";
import { formatSize } from "./format";
import { createPicker } from "./picker";
import { lightingFor } from "./rules";
import { createRunPanel, makeRunCtx, type RunView } from "./run-log";
import { initialState, TAB_NAMES, type TabId, type UiBoard, type UiState } from "./state";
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

const LOGO =
  '<defs><linearGradient id="fl" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#4C1D95"/><stop offset=".55" stop-color="#7C3AED"/><stop offset="1" stop-color="#C4B5FD"/></linearGradient></defs><path d="M32 3C39 14 52 23 52 40C52 52.2 43.1 61 32 61C20.9 61 12 52.2 12 40C12 30.5 17.2 23.6 21.6 18.4C22.4 25.6 25.6 29.6 29.2 31C27.6 21.8 28.6 11.6 32 3Z" fill="url(#fl)"/><g stroke="#F5F3FF" stroke-width="2.4" stroke-linecap="round" fill="none"><path d="M32 50L22 40L32 33L42 40Z"/><path d="M32 33L32 50"/></g><g fill="#F5F3FF"><circle cx="32" cy="50" r="3.6"/><circle cx="22" cy="40" r="3.2"/><circle cx="42" cy="40" r="3.2"/><circle cx="32" cy="33" r="3.2"/></g>';

/** The release picker and the badge that says whether its manifest was verified. */
interface ReleaseControls {
  readonly element: HTMLElement;
  setBusy(busy: boolean): void;
  show(status: "none" | "loading" | "ok" | "error", detail?: string): void;
}

function releaseControls(onSelect: (tag: string) => void): ReleaseControls {
  const none = RELEASE_TAGS.length === 0;
  const select = h(
    "select",
    { id: "release", "data-key": "release", disabled: none },
    ...(none
      ? [h("option", {}, "No firmware in this build")]
      : RELEASE_TAGS.map((t, i) => h("option", { value: t }, i === 0 ? `${t} (latest)` : t))),
  );
  select.addEventListener("change", () => {
    onSelect(select.value);
  });
  const badge = h("span", { class: "badge b-warn", role: "status" });
  return {
    element: h("div", { class: "rel" }, h("label", { for: "release" }, "Release"), select, badge),
    setBusy(busy) {
      select.disabled = busy || none;
    },
    show(status, detail) {
      badge.className = status === "ok" ? "badge b-ok" : "badge b-warn";
      badge.title =
        status === "ok"
          ? "manifest.json signature checked against the pinned manifest key"
          : (detail ?? "");
      badge.textContent =
        status === "none"
          ? "No firmware mirrored in this build"
          : status === "loading"
            ? "Checking manifest"
            : status === "ok"
              ? "Manifest signed"
              : "Manifest rejected";
    },
  };
}

/** The link at the right of the header: the page you are not on. */
export interface HeaderNav {
  href: string;
  text: string;
}

const BACKUP_NAV: HeaderNav = { href: "#/backup", text: "Open a T-Deck backup" };

export function header(
  rel: ReleaseControls | null,
  title: "h1" | "b" = "h1",
  nav: HeaderNav = BACKUP_NAV,
): HTMLElement {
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
          h(title, { class: "brand-name" }, "EmberMesh Flasher"),
          h("br"),
          h("span", {}, "flasher.embermesh.dev"),
        ),
      ),
      rel?.element ?? null,
      h("a", { class: "btn small", href: nav.href }, nav.text),
    ),
  );
}

/** Shown instead of the app when the browser has no Web Serial. */
export function mountUnsupported(root: HTMLElement): void {
  fill(
    root,
    header(null, "b"),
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
    header(null, "b"),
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
  onFinish: (() => void) | null,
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
    banner.remove();
    onFinish?.();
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
  let loadSeq = 0;
  const rel = releaseControls((tag) => {
    void selectRelease(tag);
  });
  const ui = createUserPort();
  const map = createFlashMap();
  const runPanel = createRunPanel();
  const state: UiState = initialState(null);
  const session = newSession();
  let abort: AbortController | null = null;
  let conn: Connected | null = null;
  let connecting = false;
  let connectError: string | null = null;
  let connectNote: string | null = null;

  const deviceHost = h("section", { class: "card", id: "device" });
  const actionHost = h("section", { class: "card", id: "action" });

  const boardById = (id: string | null): UiBoard | null => boards.find((b) => b.id === id) ?? null;
  /** The chosen board with the loaded release's roles and what the connected node reported. */
  const current = (): UiBoard | null => {
    const base = boardById(state.boardId);
    if (base === null) return null;
    const withRel = release ? withRelease(base, release.manifest.files) : base;
    if (demoMod !== null) return demoMod.withDemoDevice(withRel);
    if (conn === null) return withRel;
    const out: UiBoard = {
      ...withRel,
      // nRF52: the driver's id, dropped whenever the drive is read again (a board swapped while
      // connected must not keep the old one); identify gave none.
      deviceId: isNrf(conn.driver) ? (conn.driver.deviceId ?? "") : (conn.identity.deviceId ?? ""),
      firmware: FIRMWARE_LABEL[conn.identity.firmware],
      // What the node reported at Connect; a write since then makes it stale.
      nodeVersion: conn.stale ? null : (conn.identity.version ?? null),
    };
    // nRF52: the bootloader as INFO_UF2.TXT showed it, against the release's OTAFIX pin.
    const info = isNrf(conn.driver) ? conn.driver.bootInfo : null;
    const infoText = isNrf(conn.driver) ? conn.driver.bootInfoText : null;
    if (info !== null && infoText !== null) {
      out.bootloader = info.version;
      // A board may have one package per bootloader Board-ID: take the one for this drive.
      const entry = release ? otafixFor(release.manifest.files, base.id, info.boardId) : null;
      const pin = entry?.bootloader ?? null;
      if (entry !== null && pin !== null) {
        // em-web decides (otafixCheck): E_OTAFIX_NOT_NEWER means it is already there.
        const v = otafixVerdict(base.id, infoText, pin);
        const current = !v.ok && v.current;
        out.otafixImage = entry.path;
        out.otafixPin = pin;
        out.otafix = current ? "current" : "stock";
        out.otafixBlock = v.ok || current ? null : v.why;
        // The new bootloader is in, but the update stopped before the app went back on.
        // Evidence it stopped: no app on the node (blank, or a tool image), and no journal that
        // names another device. A node that runs an app is never offered it.
        const fw = conn.identity.firmware;
        const j = journalRead();
        const devId = isNrf(conn.driver) ? conn.driver.deviceId : null;
        const otherDevice =
          j !== null &&
          j.op === "otafix" &&
          j.board === base.id &&
          !otafixResumable(j, base.id, devId);
        out.otafixFinish =
          current && (fw === "blank" || fw === "wipe" || fw === "maint") && !otherDevice;
      } else if (withRel.otafixPin) {
        out.otafix = "na";
        out.otafixBlock = `This release has no OTAFIX package for a bootloader with Board-ID ${info.boardId}.`;
      }
    } else if (
      isNrf(conn.driver) &&
      otafixFinishOffered(
        journalRead(),
        base.id,
        conn.identity.firmware,
        false,
        conn.driver.deviceId,
      )
    ) {
      // Connect read no drive: the board is in its bootloader and a stopped OTAFIX run is
      // journalled for it. Finish is offered; its own identify checks the drive (the pinned
      // bootloader, no app, the same device) and refuses otherwise.
      const entry = release ? otafixFor(release.manifest.files, base.id) : null;
      if (entry?.bootloader !== undefined) {
        out.bootloader = "Checked when an action starts";
        out.otafixImage = entry.path;
        out.otafixPin = entry.bootloader;
        out.otafix = "current";
        out.otafixBlock = null;
        out.otafixFinish = true;
      }
    }
    return out;
  };
  const isConnected = (): boolean => (demo ? state.boardId !== null : conn !== null);

  async function selectRelease(tag: string): Promise<void> {
    const seq = ++loadSeq;
    release = null;
    rel.show("loading");
    renderAll();
    try {
      const loaded = await loadRelease(tag);
      if (seq !== loadSeq) return;
      release = loaded;
      rel.show("ok");
    } catch (e) {
      if (seq !== loadSeq) return;
      rel.show("error", e instanceof Error ? e.message : "The manifest could not be loaded.");
    }
    state.role = null;
    state.blFw = null;
    renderAll();
  }

  function renderAll(): void {
    renderDevice();
    renderAction();
  }

  function closeConnection(): void {
    const c = conn;
    conn = null;
    connectError = null;
    connectNote = null;
    c?.driver.close().catch((e: unknown) => {
      console.error(e);
    });
  }

  /** Choose a board (the picker, or the journal banner with the tab to open). */
  function chooseBoard(b: UiBoard, tab?: TabId): void {
    if (state.running || connecting) return;
    closeConnection();
    const want = tab ?? state.tab;
    Object.assign(state, initialState(b.id), {
      lastBk: state.lastBk,
      tab: b.tabs.includes(want) ? want : "install",
      pw1: state.pw1,
      pw2: state.pw2,
      enc: state.enc,
    });
    renderDevice();
    renderAction();
    document.getElementById("device-h")?.focus();
  }

  const picker = createPicker(boards, (b) => {
    chooseBoard(b);
  });

  function connectionView(board: UiBoard): ConnectionView {
    if (demoMod !== null) {
      const facts: Fact[] = [
        { label: board.idKind, value: board.deviceId, mono: true },
        { label: "Running", value: board.firmware },
        board.otafix === "stock"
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
        facts: [{ label: "Flash", value: board.flash }],
        stale: false,
        simulated: false,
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

  function emptyConnection(): ConnectionView {
    return {
      status: "disconnected",
      error: null,
      note: null,
      facts: [],
      stale: false,
      simulated: false,
    };
  }

  function renderDevice(): void {
    const board = current();
    picker.setCurrent(board);
    picker.setDisabled(state.running || connecting);
    renderDevicePanel(deviceHost, board, {
      picker,
      map,
      connection: board === null ? emptyConnection() : connectionView(board),
      onConnect: () => {
        void connect();
      },
      onDisconnect: () => {
        if (state.running || connecting) return;
        closeConnection();
        state.boardId = null;
        renderDevice();
        renderAction();
        document.getElementById("device-h")?.focus();
      },
    });
    updateMap();
  }

  /** The Connect button: create the driver and connect (the light, read-only path). The port picker is the first await. */
  async function connect(): Promise<void> {
    if (demoMod !== null || connecting || state.running || conn !== null) return;
    const base = boardById(state.boardId);
    const info = em.boards().find((b) => b.name === base?.id);
    if (base === null || info === undefined) return;
    connecting = true;
    connectError = null;
    connectNote = null;
    ui.setSteps(base.chip === "nRF52840" ? CONNECT_STEPS : null);
    renderDevice();
    let driver: DeviceDriver | null = null;
    try {
      driver = await createDriver(info, { em, release: () => release });
      const ctx = makeRunCtx(QUIET_VIEW, new AbortController().signal, ui);
      // The light path where the driver has one: Connect never restarts the node.
      const identity = await (driver.connect?.(ctx) ?? driver.identify(ctx));
      conn = { driver, identity, stale: false };
    } catch (e) {
      await driver?.close().catch((err: unknown) => {
        console.error(err);
      });
      const d = describeError(e, true);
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
      document.getElementById("device-h")?.focus();
    }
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
      const hasApp = parsed.files.has("app.bin");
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
      void begin();
    },
    connected: isConnected,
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
      openBackupFile().then(
        (f) => {
          useBackup(f);
        },
        (e: unknown) => {
          const d = describeError(e);
          if (d.kind !== "cancelled") deps.update({ bkError: d.text });
        },
      );
    },
    dropBackup(file) {
      readDropped(file).then(
        (f) => {
          useBackup(f);
        },
        (e: unknown) => {
          const d = describeError(e);
          if (d.kind !== "cancelled") deps.update({ bkError: d.text });
        },
      );
    },
    checkBackup() {
      void checkBackup();
    },
    chooseLocal() {
      pickLocalFirmware().then(
        (f) => {
          deps.update({ local: f, localAck: false });
        },
        (e: unknown) => {
          const d = describeError(e);
          if (d.kind !== "cancelled") runPanel.log("error", d.text);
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
      body: `Choose where to keep ${name}. Keep it somewhere you can find again: it is the way back if something goes wrong.`,
      action: "Save file…",
    });
    return saveFile(name, bytes);
  }

  /** nRF52: Connect showed the USB ids only; an action's identify read the drive. Show those facts. */
  function refreshIdentity(c: Connected): void {
    if (!isNrf(c.driver)) return;
    const full = c.driver.identity;
    // identify reads no version: keep what Connect read (`stale` covers a write since).
    if (full !== null)
      c.identity = { ...full, version: full.version ?? c.identity.version ?? null };
  }

  async function begin(): Promise<void> {
    const board = current();
    if (!board || state.running) return;
    if (demoMod === null && conn === null) return;
    const controller = new AbortController();
    abort = controller;
    const tab = state.tab;
    const snapshot = { ...state, wipe: { ...state.wipe } };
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
            picker.setDisabled(true);
            rel.setBusy(true);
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
      picker.setDisabled(true);
      rel.setBusy(true);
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
        if (out.wrote) c.stale = true;
        refreshIdentity(c);
        runPanel.log("info", "Finished.");
        runPanel.finish("done");
      } catch (e) {
        const d = describeError(e);
        // Stopped mid bootloader update: what the panel showed of the node is out of date.
        if (d.code === "E_OTAFIX_PAUSED") c.stale = true;
        refreshIdentity(c);
        if (d.kind === "failed") {
          runPanel.log("error", d.text);
          if (d.code !== null) runPanel.log("info", `Details: ${d.code}`);
          runPanel.finish("failed");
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
      picker.setDisabled(false);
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
      h("div", { class: "grid" }, deviceHost, actionHost),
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
                chooseBoard(finishBoard, "bootloader");
              },
        );
  fill(root, header(rel), banner, note, mainEl);
  renderAll();
  const first = RELEASE_TAGS[0];
  if (first === undefined) rel.show("none");
  else void selectRelease(first);
}
