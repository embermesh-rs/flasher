// Action panel: tabs and the form for each action. Rebuilt from state on every change; controls
// carry `data-key` so focus survives the rebuild (see dom.snapshotFocus).
import { fill, fold, h, type Child } from "./dom";
import { backupFileName, PLAIN_BACKUP_WARNING } from "../backup/archive";
import { GDFU_RISK_TEXT, doublePressText, lowerFirst, nrfBoardHints } from "../drivers/nrf52/hints";
import { GDFU_BANDS, type BootKind } from "../catalog/types";
import {
  ESP_BRIDGE_READ_BYTES_PER_SECOND,
  ESP_READ_BYTES_PER_SECOND,
  espReadSeconds,
  formatDuration,
  formatSize,
} from "./format";
import {
  bootChoice,
  canStart,
  gdfuSelected,
  otafixUnchosen,
  confirmCode,
  newNodeOffered,
  PASSPHRASE_RULE,
  passphraseProblem,
  skipBackupChosen,
} from "./rules";
import { describeError } from "./errors";
import { verifyLines } from "./restore-text";
import { updateHint } from "./update-hint";
import { ACK_WHY_TEXT, ackBlocks, needsUntestedAck } from "./untested";
import {
  ROLE_BLURBS,
  ROLE_NAMES,
  TAB_NAMES,
  roleName,
  type RoleId,
  type SavedBackup,
  type TabId,
  type UiBoard,
  type UiGdfu,
  type UiState,
} from "./state";

export interface ActionDeps {
  getState(): UiState;
  /** Merge into state and re-render. */
  update(patch: Partial<UiState>): void;
  /** Merge into state without re-rendering (typing in a text field). */
  quiet(patch: Partial<UiState>): void;
  start(): void;
  /** True while a node is connected (or, in the demo build, simulated). */
  connected(): boolean;
  /** The flash-map drawing, shown folded beside the action. */
  readonly flashMap: HTMLElement;
  /** True when this tab holds a backup of the connected node (so Install needs no new one). */
  hasBackup(): boolean;
  /** The `?demo=1` build: runs are simulated and the sample-file shortcuts show. */
  readonly demo: boolean;
  /** Tag of the release whose manifest verified, or null while none is loaded. */
  releaseTag(): string | null;
  /** The release list or a manifest is still being fetched. */
  releaseLoading(): boolean;
  /**
   * Fetch a file of the loaded release by its manifest path, check its size and SHA-256, and save
   * it to the user's computer. Rejects when the file does not verify; nothing is saved then.
   */
  downloadVerified(path: string, name: string): Promise<void>;
  /** Demo: stand-in for choosing a backup file. */
  loadSampleBackup(same: boolean, fileName: string | null): void;
  /** Open the file picker for a backup (Restore, Recover). Must run inside the click. */
  chooseBackup(): void;
  /** A backup file dropped on the drop target. */
  dropBackup(file: File): void;
  /** Read the chosen backup with its passphrase and show what is in it. */
  checkBackup(): void;
  /** Open the file picker for an install file of the user's own. Must run inside the click. */
  chooseLocal(): void;
  /** Whether the user acknowledged the untested-board warning for this board on this browser. */
  untestedAcked(boardId: string): boolean;
  /** Remember (or forget) that acknowledgement. Does not re-render. */
  setUntestedAck(boardId: string, on: boolean): void;
  /** Copy text to the clipboard; resolves false when the browser refuses. */
  copy(text: string): Promise<boolean>;
}

function radio(
  name: string,
  value: string,
  checked: boolean,
  title: string,
  hint: string,
  onChange: () => void,
): HTMLElement {
  const input = h("input", { type: "radio", name, value, checked, "data-key": `${name}-${value}` });
  input.addEventListener("change", onChange);
  return h("label", { class: "opt" }, input, h("span", {}, title, h("small", {}, hint)));
}

function checkbox(
  key: string,
  checked: boolean,
  title: string,
  hint: string,
  onChange: (checked: boolean) => void,
  cls = "opt",
): HTMLElement {
  const input = h("input", { type: "checkbox", checked, "data-key": key });
  input.addEventListener("change", () => {
    onChange(input.checked);
  });
  return h("label", { class: cls }, input, h("span", {}, title, h("small", {}, hint)));
}

function roleChoice(
  name: string,
  labelId: string,
  roles: readonly RoleId[],
  selected: RoleId | "none",
  withNone: boolean,
  onChange: (r: RoleId | "none") => void,
): HTMLElement {
  const all: (RoleId | "none")[] = withNone ? [...roles, "none"] : [...roles];
  return h(
    "div",
    { class: "opts roles", role: "radiogroup", "aria-labelledby": labelId },
    ...all.map((r) => {
      const tile = radio(name, r, r === selected, ROLE_NAMES[r], ROLE_BLURBS[r], () => {
        onChange(r);
      });
      // Leaving the node without firmware is marked in the danger colour.
      if (r === "none") tile.setAttribute("class", "opt opt-none");
      return tile;
    }),
  );
}

/**
 * What the release has for this board but the page cannot install, with a link to it; null when that
 * is nothing. Names the manifest gives go in as text.
 */
function notOfferedLine(roles: readonly string[], tag: string | null): HTMLElement | null {
  if (roles.length === 0 || tag === null) return null;
  return h(
    "p",
    { class: "hint", "data-key": "not-offered" },
    `This release also has firmware for this board that this page cannot install yet: ${roles.map(roleName).join(", ")}. `,
    h(
      "a",
      {
        href: `https://github.com/embermesh-rs/embermesh/releases/tag/${encodeURIComponent(tag)}`,
        target: "_blank",
        rel: "noopener",
        "data-key": "not-offered-link",
      },
      "Find it in the release (GitHub, opens in a new tab)",
    ),
  );
}

function verifyBox(
  file: string,
  tag: string | null,
  loading: boolean,
  extra?: string,
): HTMLElement {
  const row = (...c: Child[]): HTMLElement =>
    h("div", {}, h("span", { class: "k", "aria-hidden": "true" }, "✓"), h("span", {}, ...c));
  if (tag === null) {
    return h(
      "div",
      { class: "verify" },
      h(
        "div",
        { class: "warn" },
        loading
          ? "The release is still being checked, so no file can be installed yet."
          : "No release manifest has been verified yet, so no file can be installed.",
      ),
    );
  }
  return h(
    "div",
    { class: "verify" },
    row(`Manifest of ${tag}: signature valid (pinned manifest key)`),
    row(
      h("span", { class: "mono" }, file),
      " is fetched and its SHA-256 compared with the manifest before anything is written",
    ),
    extra ? row(extra) : null,
  );
}

function backupBox(
  b: UiBoard,
  saved: SavedBackup | null,
  name: string,
  deps: ActionDeps,
): HTMLElement {
  if (saved === null || saved.boardId !== b.id) {
    return h(
      "div",
      { class: "verify spaced" },
      h("div", {}, h("span", { class: "mute" }, "File"), h("span", { class: "mono" }, name)),
      h(
        "div",
        {},
        h("span", { class: "mute" }, "SHA-256"),
        h("span", {}, "Shown here once the backup is saved"),
      ),
    );
  }
  const copy = h("button", { type: "button", class: "btn small", "data-key": "copy-hash" }, "Copy");
  copy.addEventListener("click", () => {
    void deps.copy(saved.hash).then((ok) => {
      copy.textContent = ok ? "Copied" : "Select and copy";
    });
  });
  return h(
    "div",
    { class: "verify spaced saved" },
    h(
      "div",
      {},
      h("span", { class: "k", "aria-hidden": "true" }, "✓"),
      h(
        "span",
        {},
        "Saved ",
        h("span", { class: "mono" }, saved.name),
        ` · ${saved.size}${saved.enc ? " · encrypted" : ""}`,
      ),
    ),
    h(
      "div",
      { class: "block" },
      h("span", { class: "lbl tight" }, "SHA-256 of the saved file"),
      h("div", { class: "row nowrap top" }, h("code", { class: "mono hash" }, saved.hash), copy),
      h(
        "small",
        { class: "mute block" },
        "Check it later with ",
        h("span", { class: "mono" }, `sha256sum ${saved.name}`),
        ". The file's manifest also holds a SHA-256 per region, and Restore checks both.",
      ),
    ),
  );
}

/**
 * A plain box around passphrase inputs. Not a <form>: there is nothing to submit, and Chrome
 * treats a form with a field like a password as a login.
 */
function passphraseForm(cls: string, ...children: Child[]): HTMLElement {
  return h("div", { class: cls }, ...children);
}

/**
 * A passphrase field: type="text" masked by CSS (class "secret"), because Chrome's password
 * manager offers to save anything of type="password" and autocomplete="off" does not stop it.
 */
function secretAttrs(): Record<string, string> {
  return {
    type: "text",
    class: "secret",
    autocomplete: "off",
    autocapitalize: "off",
    spellcheck: "false",
  };
}

/**
 * The two passphrase inputs, the rule (shown before typing) and a polite live region that says
 * what is wrong as the user types. Both inputs and the disabled action button point at them with
 * aria-describedby; `refresh` is called on every keystroke to update the message and the button.
 * A backup passphrase is not a site password: nothing offers to save it (passphraseForm).
 */
function passphraseFields(
  deps: ActionDeps,
  s: UiState,
  msg: HTMLElement,
  refresh: () => void,
): HTMLElement {
  const mk = (
    id: string,
    label: string,
    key: "pw1" | "pw2",
    value: string,
    describedBy: string,
  ): HTMLElement => {
    const input = h("input", {
      ...secretAttrs(),
      id,
      value,
      "aria-describedby": describedBy,
      "data-key": id,
    });
    input.addEventListener("input", () => {
      deps.quiet({ [key]: input.value });
      refresh();
    });
    return h("div", { class: "field" }, h("label", { for: id }, label), input);
  };
  return passphraseForm(
    "opts pw",
    h("p", { class: "hint", id: "pw-rule" }, PASSPHRASE_RULE),
    mk("pw1", "Passphrase", "pw1", s.pw1, "pw-rule pw-msg"),
    mk("pw2", "Repeat the passphrase", "pw2", s.pw2, "pw-msg"),
    msg,
  );
}

const KEEP_PLUGGED = "Keep the cable plugged in.";

/** How long the two whole-flash reads of a backup take on an ESP32-S3. */
function readTime(bytes: number, slowLink: boolean): string {
  const rate = slowLink ? ESP_BRIDGE_READ_BYTES_PER_SECOND : ESP_READ_BYTES_PER_SECOND;
  const once = espReadSeconds(bytes, rate);
  return `Reads at about ${String(rate / 1024)} KiB/s: about ${formatDuration(once)} per ${formatSize(bytes)}, read twice (about ${formatDuration(2 * once)}). ${KEEP_PLUGGED}`;
}

function localFileBox(s: UiState, deps: ActionDeps): HTMLElement {
  const choose = h(
    "button",
    { type: "button", class: "btn", "data-key": "choose-local" },
    s.local === null ? "Choose a firmware file" : "Choose another file",
  );
  choose.addEventListener("click", () => {
    deps.chooseLocal();
  });
  const ack = h("input", {
    type: "checkbox",
    id: "local-ack",
    checked: s.localAck,
    "data-key": "local-ack",
  });
  ack.addEventListener("change", () => {
    deps.update({ localAck: ack.checked });
  });
  return h(
    "div",
    { class: "field" },
    h("span", { class: "lbl" }, "Your file"),
    h("div", { class: "row" }, choose),
    s.local === null
      ? null
      : h(
          "div",
          { class: "verify spaced" },
          h(
            "div",
            {},
            h("span", { class: "mute" }, "File"),
            h("span", { class: "mono" }, s.local.name),
            ` · ${formatSize(s.local.bytes.length)} · `,
            h("span", { class: "badge b-bad" }, "Unverified"),
          ),
        ),
    deps.hasBackup()
      ? null
      : h(
          "div",
          { class: "warn", id: "local-backup" },
          "Installing your own file needs a backup of this node first; take one on the Back up tab.",
        ),
    h(
      "div",
      { class: "warn danger" },
      "This file is not from a signed release. Nobody has checked it. It can stop the node from working or expose its keys. The flasher still checks that it fits this board, and asks again before it writes.",
      h(
        "label",
        { class: "inline", for: "local-ack" },
        ack,
        " I understand this file is not verified and I accept the risk",
      ),
    ),
  );
}

/**
 * The button that saves a wipe UF2 of the loaded release. The file is fetched and checked against
 * the signed manifest first; a failure is shown next to the button and nothing is saved.
 */
function wipeDownload(
  name: string,
  path: string,
  note: string | null,
  deps: ActionDeps,
): HTMLElement {
  const button = h(
    "button",
    { type: "button", class: "btn small", "data-key": "wipe-uf2" },
    `Download ${name}`,
  );
  // The board this file is for: a late answer must not show on another one.
  const boardId = deps.getState().boardId;
  const stillHere = (): boolean => deps.getState().boardId === boardId;
  const status = h("p", { class: "hint", role: "status" }, note ?? "");
  button.addEventListener("click", () => {
    button.disabled = true;
    status.textContent = "Checking the file against the signed release…";
    deps
      .downloadVerified(path, name)
      .then(() => {
        status.textContent = "";
        if (note !== null && stillHere()) deps.update({ wipeNote: null });
      })
      .catch((e: unknown) => {
        // Kept in the state, so a re-render does not lose it.
        const text = `Not saved: ${describeError(e).text}`;
        status.textContent = text;
        if (stillHere()) deps.update({ wipeNote: text });
      })
      .finally(() => {
        button.disabled = false;
      });
  });
  return h("div", {}, button, status);
}

/** The wipe UF2 of the loaded release with its warnings, or null when there is none. */
export function wipeUf2Field(
  board: UiBoard,
  tag: string | null,
  note: string | null,
  deps: ActionDeps,
): HTMLElement | null {
  if (!board.wipeUf2 || tag === null) return null;
  const name = board.wipeUf2.slice(board.wipeUf2.lastIndexOf("/") + 1);
  return h(
    "div",
    { class: "field" },
    h("span", { class: "lbl" }, "Wipe without this site"),
    h(
      "p",
      { class: "hint" },
      "Drop this file on the node's bootloader drive to erase it with no browser connection.",
    ),
    h(
      "div",
      { class: "warn danger" },
      h("b", {}, "Back up first: this erases identity and contacts."),
    ),
    wipeDownload(name, board.wipeUf2, note, deps),
  );
}

/** Why the loaded release (or the lack of one) has nothing to install on a board. */
export function noFirmwareText(tag: string | null, loading: boolean): string {
  if (loading) {
    return "The release is still loading, so there is nothing to install yet. Back up, restore and erase work in the meantime.";
  }
  return tag === null
    ? "No release is loaded, so there is nothing to install. If the release list could not be loaded, use Retry above. Back up, restore and erase still work."
    : "No firmware for this board in this release. Choose another release above, or try again later.";
}

/** Switch between the signed release and a file of the user's own, keeping focus on the choice. */
function sourceSwitch(
  host: HTMLElement,
  local: boolean,
  disabled: boolean,
  deps: ActionDeps,
): HTMLElement {
  const button = h(
    "button",
    {
      type: "button",
      class: "btn small",
      "data-key": local ? "src-release" : "src-local",
      disabled,
    },
    local ? "Use the signed release instead" : "Use a file from my computer",
  );
  button.addEventListener("click", () => {
    deps.update({ src: local ? "release" : "local" });
    host
      .querySelector<HTMLElement>(`[data-key="${local ? "src-local" : "choose-local"}"]`)
      ?.focus();
  });
  return button;
}

const GDFU_BAND_HINT =
  "The band must match the board's radio hardware, the GDFU sender, and what is legal where you are.";

/** The choice of bootloader, when the release has GDFU for this board. */
function bootChoiceField(
  board: UiBoard,
  kind: BootKind,
  s: UiState,
  deps: ActionDeps,
): HTMLElement {
  // Left unchecked on a GDFU node until chosen, so that choosing it is an act of the person's.
  const checked = (value: BootKind): boolean =>
    kind === value && !(value === "otafix" && otafixUnchosen(board, s));
  const pick = (value: BootKind, title: string, hint: string): HTMLElement =>
    radio("boot", value, checked(value), title, hint, () => {
      deps.update({ bootChoice: value });
    });
  return h(
    "div",
    { class: "field" },
    h("span", { class: "lbl", id: "boot-l" }, "Bootloader"),
    h(
      "div",
      { class: "opts", role: "radiogroup", "aria-labelledby": "boot-l" },
      (board.otafixPin ?? null) === null
        ? null
        : pick("otafix", "OTAFIX", "Updates over Bluetooth from a phone nearby."),
      board.gdfu
        ? pick(
            "gdfu",
            "GDFU",
            "Updates over the LoRa radio through a GDFU sender. No Bluetooth updates, so for repeaters and not for companions.",
          )
        : null,
    ),
  );
}

function bandField(g: UiGdfu, s: UiState, deps: ActionDeps): HTMLElement {
  return h(
    "div",
    { class: "field" },
    h("span", { class: "lbl", id: "band-l" }, "Radio band"),
    h(
      "div",
      {
        class: "opts",
        role: "radiogroup",
        "aria-labelledby": "band-l",
        "aria-describedby": "band-help",
      },
      ...GDFU_BANDS.filter((b) => g.packages[b] !== undefined).map((b) =>
        radio("band", b, s.blBand === b, `${b} MHz`, "", () => {
          deps.update({ blBand: b });
        }),
      ),
    ),
    h("p", { class: "hint", id: "band-help" }, GDFU_BAND_HINT),
  );
}

export function renderActionPanel(host: HTMLElement, board: UiBoard, deps: ActionDeps): void {
  host.setAttribute("aria-labelledby", "action-h");
  const s = deps.getState();
  const tab = s.tab;
  const role = s.role ?? board.defaultRole;
  const file = board.images[role] ?? "no image in this release";
  const nrf52 = board.chip === "nRF52840";
  const esp = board.chip === "ESP32-S3";
  const flashBytes = board.regions[board.regions.length - 1]?.end ?? 0;
  const hasExt = board.ext !== null;
  let goLabel = "";
  let goClass = "btn primary";
  let goText: string | null = null;
  const body: Child[] = [];
  // The folded column beside the options.
  const side: Child[] = [];
  const flashMapFold = (): HTMLElement =>
    fold(
      host,
      "fold-map",
      tab === "install" ? "Flash map: what gets written" : "Flash map: what this action touches",
      false,
      deps.flashMap,
    );

  const passphraseDone = (st: UiState): boolean =>
    passphraseProblem(st.pw1, st.pw2) === "" && st.pw1 !== "";
  // Disabled state of the primary button is recomputed on typing without a rebuild.
  const go = h("button", { type: "button", class: goClass, "data-key": "go" });
  const pwMsg = h("p", {
    class: "pw-msg",
    id: "pw-msg",
    "aria-live": "polite",
    "aria-atomic": "true",
  });
  const refreshGo = (): void => {
    const st = deps.getState();
    const pwUsed =
      (st.tab === "backup" && st.enc) ||
      (st.tab === "erase" && st.saveSafety && !deps.demo) ||
      (st.tab === "bootloader" && st.blSave && st.enc);
    const problem = pwUsed ? passphraseProblem(st.pw1, st.pw2) : "";
    pwMsg.textContent = problem;
    go.disabled =
      !deps.connected() ||
      !canStart(board, st) ||
      (st.tab === "bootloader" &&
        !deps.demo &&
        bootChoice(board, st) === "otafix" &&
        ((board.otafixPin ?? null) === null ||
          Boolean(board.otafixBlock) ||
          (board.otafixFinish !== true && otafixUnchosen(board, st))));
    const ackOff = ackShown && ackBlocks(board, st.src, deps.untestedAcked(board.id));
    if (ackOff) go.setAttribute("aria-disabled", "true");
    else go.removeAttribute("aria-disabled");
    // A disabled button says why: the passphrase rule and message, why there is nothing to install
    // or to choose yet, or the missing tick.
    const why = [
      go.disabled && pwUsed && !passphraseDone(st) ? "pw-rule pw-msg" : "",
      go.disabled && whyId !== null ? whyId : "",
      ackOff ? "ack-why" : "",
    ]
      .filter((x) => x !== "")
      .join(" ");
    if (why === "") go.removeAttribute("aria-describedby");
    else go.setAttribute("aria-describedby", why);
  };
  /** Id of a message in the body that explains why the button is off. */
  let whyId: string | null = null;
  // Installing a release on an untested board needs the acknowledgement. The button then stays
  // focusable (aria-disabled) so a keyboard or screen-reader user can find out why.
  const ackShown = tab === "install" && needsUntestedAck(board, s.src) && board.roles.length > 0;
  const ackLive = h("p", { class: "sr-only", id: "ack-live", role: "status" });
  let ackInput: HTMLInputElement | null = null;

  /** The acknowledgement for an untested board: a checkbox, its help, and what was remembered. */
  function untestedAckBlock(): HTMLElement {
    const acked = deps.untestedAcked(board.id);
    const input = h("input", {
      type: "checkbox",
      id: "untested-ack",
      checked: acked,
      "aria-describedby": "untested-ack-help",
      "data-key": "untested-ack",
    });
    ackInput = input;
    input.addEventListener("change", () => {
      deps.setUntestedAck(board.id, input.checked);
      deps.update({});
    });
    const clear = h(
      "button",
      { type: "button", class: "btn small", "data-key": "untested-ack-clear" },
      "Clear",
    );
    clear.addEventListener("click", () => {
      deps.setUntestedAck(board.id, false);
      deps.update({});
      // The Clear button is gone after the re-render: put focus on the box it cleared.
      host.querySelector<HTMLElement>('[data-key="untested-ack"]')?.focus();
    });
    return h(
      "div",
      { class: "field" },
      h(
        "div",
        { class: "ack" },
        input,
        h(
          "div",
          {},
          h("label", { for: "untested-ack" }, "I understand this may have bugs."),
          h(
            "small",
            { id: "untested-ack-help" },
            "You can still back up and restore this node as usual.",
          ),
        ),
      ),
      acked
        ? h(
            "p",
            { class: "hint", "data-key": "untested-ack-saved" },
            `You acknowledged this for ${board.name} on this browser `,
            clear,
          )
        : null,
    );
  }

  if (tab === "install") {
    const hint = deps.demo ? null : updateHint(board.nodeVersion, deps.releaseTag());
    body.push(
      h(
        "p",
        { class: "lead" },
        s.src === "local" && !deps.demo
          ? "Put a firmware file from your computer on this node."
          : `Put an EmberMesh release on this node. ${
              board.chip === "ESP32-S3"
                ? "The app goes into slot ota_0 and the boot slot is reset."
                : nrf52
                  ? "Sent to the bootloader over serial DFU, like a phone BLE update."
                  : "Written over SWD with read-back verify."
            }`,
      ),
      hint === null ? null : h("p", { class: "plain-note", "data-key": "update-hint" }, hint),
      s.src === "local" && !deps.demo
        ? localFileBox(s, deps)
        : board.roles.length === 0
          ? h(
              "div",
              { class: "warn", id: "install-why" },
              noFirmwareText(deps.releaseTag(), deps.releaseLoading()),
            )
          : h(
              "div",
              { class: "field" },
              h("span", { class: "lbl", id: "role-l" }, "Role"),
              roleChoice("role", "role-l", board.roles, role, false, (r) => {
                if (r !== "none") deps.update({ role: r });
              }),
            ),
      s.src === "local" && !deps.demo
        ? null
        : notOfferedLine(board.notOffered ?? [], deps.releaseTag()),
      h(
        "div",
        { class: "field" },
        h("span", { class: "lbl", id: "keep-l" }, "Node data"),
        h(
          "div",
          { class: "opts", role: "radiogroup", "aria-labelledby": "keep-l" },
          radio(
            "keep",
            "1",
            s.keep,
            "Keep identity and contacts",
            "Bonds and /lfs are not touched",
            () => {
              deps.update({ keep: true });
            },
          ),
          radio(
            "keep",
            "0",
            !s.keep,
            "Start fresh",
            deps.hasBackup()
              ? "New identity, no contacts"
              : "New identity, no contacts. Needs a backup first",
            () => {
              deps.update({ keep: false });
            },
          ),
        ),
      ),
      board.mustBackUp == null || deps.hasBackup()
        ? null
        : h(
            "div",
            { class: "warn", "data-key": "must-back-up" },
            `${board.mustBackUp} Take a backup on the Back up tab first: an install needs one here, even on a new node.`,
          ),
      /^(Zeph|Mesh|Other firmware)/.test(board.firmware)
        ? h(
            "div",
            { class: "warn" },
            "This node runs ",
            h("b", {}, board.firmware),
            deps.hasBackup() ? "." : ". Take a backup first so you can go back.",
          )
        : null,
      s.keep
        ? null
        : h(
            "div",
            { class: "warn danger" },
            deps.hasBackup()
              ? "Starting fresh erases this node's identity and contacts. Your backup from this session is the way back."
              : "Starting fresh erases this node's identity and contacts. A backup from this session is required.",
          ),
      deps.demo || !newNodeOffered(board, s, deps.hasBackup())
        ? null
        : h(
            "div",
            { class: "field" },
            checkbox(
              "new-node",
              skipBackupChosen(board, s, deps.hasBackup()),
              "This is a new node: install without a backup",
              "Anything on this node now, including any identity, contacts and settings, will not be saved and may be lost. You are asked to confirm before anything is written.",
              (c) => {
                deps.update({ newNode: c });
              },
              "check-row",
            ),
          ),
      ackShown ? untestedAckBlock() : null,
    );
    const local = s.src === "local" && !deps.demo;
    if (!local) {
      side.push(
        fold(
          host,
          "fold-checks",
          "Checks before anything is written",
          false,
          verifyBox(
            file,
            deps.releaseTag(),
            deps.releaseLoading(),
            esp
              ? `The OTA package's signed header is checked for board ${board.id}, role ${role}`
              : undefined,
          ),
        ),
      );
    }
    side.push(flashMapFold());
    if (!deps.demo) {
      side.push(
        fold(
          host,
          "fold-local",
          "Install a file from my computer instead",
          local,
          h("p", { class: "hint" }, "Unverified: nobody has checked it."),
          sourceSwitch(host, local, s.running, deps),
        ),
      );
    }
    const nothing = board.status === "soon" || board.roles.length === 0;
    if (nothing && !(s.src === "local" && !deps.demo)) whyId = "install-why";
    goLabel =
      s.src === "local" && !deps.demo
        ? "Install this file (unverified)"
        : nothing
          ? "Install"
          : `Install ${role.replace("-", " ")}`;
  }

  if (tab === "backup") {
    const name = backupFileName(board.id, board.deviceId, new Date(), s.enc);
    body.push(
      h(
        "p",
        { class: "lead" },
        `Read ${board.chip === "ESP32-S3" ? "the whole flash" : `the app, bonds, /lfs${hasExt ? " and external flash" : ""}`} twice and keep it only if both reads match. ${nrf52 ? "A small maint tool runs in place of the app for a minute, then your app goes back." : ""}`,
      ),
      h(
        "div",
        { class: "field" },
        checkbox(
          "enc",
          s.enc,
          "Encrypt the backup with a passphrase",
          "It holds this node's private key" +
            (esp ? " and any WiFi and MQTT passwords, which an observer or uplink node has" : "") +
            ". Recommended.",
          (c) => {
            deps.update({ enc: c });
          },
        ),
      ),
      s.enc
        ? passphraseFields(deps, s, pwMsg, refreshGo)
        : h("div", { class: "warn danger", role: "note" }, PLAIN_BACKUP_WARNING),
      backupBox(board, s.lastBk, name, deps),
    );
    // Without a passphrase the button is the quiet one: the safe choice is the default.
    goLabel = s.enc ? "Back up and save" : "Back up without a passphrase";
    if (!s.enc) goClass = "btn";
    goText = esp
      ? readTime(flashBytes, board.slowLink === true)
      : `About 2 minutes. ${KEEP_PLUGGED}`;
  }

  if (tab === "restore" || tab === "recover") {
    const bk = s.bk;
    const recovering = tab === "recover";
    // A real button (reachable by keyboard) inside a drop target (for the mouse).
    const choose = h(
      "button",
      { type: "button", class: "btn", "data-key": "drop" },
      deps.demo
        ? "Use a sample file"
        : bk
          ? "Choose another .embackup file…"
          : "Choose a .embackup file…",
    );
    choose.addEventListener("click", () => {
      if (deps.demo) deps.loadSampleBackup(true, null);
      else deps.chooseBackup();
    });
    const drop = h(
      "div",
      { class: bk ? "drop has" : "drop" },
      bk
        ? h(
            "p",
            { class: "drop-file" },
            h("b", { class: "mono", title: bk.name }, bk.name),
            h("br"),
            bk.parsed === undefined ? "Not read yet" : `From ${bk.from} · ${bk.content} · `,
            bk.parsed === undefined
              ? null
              : h(
                  "span",
                  { class: bk.same ? "badge b-ok" : "badge b-bad" },
                  bk.same ? "Same node" : "Another node",
                ),
          )
        : null,
      choose,
      deps.demo ? null : h("p", { class: "hint" }, "or drop the file here"),
    );
    if (!deps.demo) {
      drop.addEventListener("dragover", (e) => {
        e.preventDefault();
        drop.classList.add("over");
      });
      drop.addEventListener("dragleave", () => {
        drop.classList.remove("over");
      });
      drop.addEventListener("drop", (e) => {
        e.preventDefault();
        drop.classList.remove("over");
        const f = e.dataTransfer?.files[0];
        if (f !== undefined) deps.dropBackup(f);
      });
    }
    const sample = (label: string, same: boolean): HTMLElement => {
      const b = h(
        "button",
        { type: "button", class: "btn small", "data-key": `sample-${same ? "same" : "other"}` },
        label,
      );
      b.addEventListener("click", () => {
        deps.loadSampleBackup(same, null);
      });
      return b;
    };
    let unlock: HTMLElement | null = null;
    if (bk?.encrypted === true && !deps.demo) {
      const pass = h("input", {
        ...secretAttrs(),
        id: "rpass",
        value: s.rpass,
        "data-key": "rpass",
      });
      const check = h(
        "button",
        { type: "button", class: "btn", "data-key": "check-backup" },
        bk.parsed === undefined ? "Open the backup" : "Open again",
      );
      pass.addEventListener("input", () => {
        deps.quiet({ rpass: pass.value });
      });
      pass.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          deps.quiet({ rpass: pass.value });
          deps.checkBackup();
        }
      });
      check.addEventListener("click", () => {
        deps.quiet({ rpass: pass.value });
        deps.checkBackup();
      });
      unlock = passphraseForm(
        "field",
        h("label", { for: "rpass" }, "Passphrase of this backup"),
        h("div", { class: "row" }, pass, check),
      );
    } else if (bk !== null && bk.encrypted === false && bk.parsed === undefined && !deps.demo) {
      const check = h(
        "button",
        { type: "button", class: "btn", "data-key": "check-backup" },
        "Open the backup",
      );
      check.addEventListener("click", () => {
        deps.checkBackup();
      });
      unlock = h("div", { class: "row" }, check);
    }
    body.push(
      h(
        "p",
        { class: "lead" },
        recovering
          ? "For a node that will not start: the whole chip is erased, then this node's own full backup is written back. What is on the node now is not saved first."
          : `Put a backup back on the node it came from. A safety backup of the node as it is now is taken first.${
              nrf52
                ? nrfBoardHints(board.id).reset === null
                  ? ` If the node does not start: ${lowerFirst(doublePressText(board.id))} so its bootloader drive shows, then connect and restore.`
                  : " If the node does not start, double-tap its reset button so its bootloader drive shows, then connect and restore."
                : ""
            }`,
      ),
      drop,
      deps.demo
        ? h(
            "div",
            { class: "row sample" },
            "Sample files: ",
            sample("this node", true),
            sample("another node", false),
          )
        : null,
      unlock,
      s.bkError === null ? null : h("div", { class: "warn danger", role: "alert" }, s.bkError),
      nrf52 && !recovering && bk !== null && bk.parsed !== undefined && bk.hasApp !== true
        ? h(
            "p",
            { class: "lead" },
            "Restores your identity, keys and contacts. The app stays as it is on the node. This backup holds no app: if the node has none, install firmware afterwards.",
          )
        : null,
      bk && !recovering && bk.parsed !== undefined && (!nrf52 || bk.hasApp === true)
        ? h(
            "div",
            { class: "field" },
            h("span", { class: "lbl", id: "full-l" }, "What to restore"),
            h(
              "div",
              { class: "opts", role: "radiogroup", "aria-labelledby": "full-l" },
              radio(
                "full",
                "1",
                bk.full,
                "Everything",
                esp ? "The whole flash, as backed up" : "App and data, as backed up",
                () => {
                  deps.update({ bk: { ...bk, full: true } });
                },
              ),
              radio(
                "full",
                "0",
                !bk.full,
                "Data only",
                nrf52 ? "Keep the node's app" : "Keep the app running now",
                () => {
                  deps.update({ bk: { ...bk, full: false } });
                },
              ),
            ),
          )
        : null,
      bk && bk.parsed !== undefined && !bk.same
        ? h(
            "div",
            { class: "warn danger", id: "clone-why" },
            "This backup is from node ",
            h("span", { class: "mono" }, bk.from),
            recovering
              ? ". Recover only restores a node's own backup, so it cannot be used here."
              : ". Restoring it here gives two nodes the same identity. Both will pretend to be the same node and may disrupt your mesh. ",
            recovering
              ? null
              : (() => {
                  const c = h("input", {
                    type: "checkbox",
                    id: "clone",
                    checked: s.clone,
                    "data-key": "clone",
                  });
                  c.addEventListener("change", () => {
                    deps.update({ clone: c.checked });
                  });
                  return h(
                    "label",
                    { class: "inline", for: "clone" },
                    c,
                    " I understand, and I want to clone this identity",
                  );
                })(),
          )
        : null,
      bk
        ? h(
            "div",
            { class: "verify" },
            ...verifyLines(bk).map((l) =>
              h(
                "div",
                l.ok ? {} : { class: "warn danger", role: "alert" },
                h("span", { class: "k", "aria-hidden": "true" }, l.ok ? "✓" : "!"),
                h("span", {}, l.text),
              ),
            ),
            bk.parsed === undefined
              ? null
              : h(
                  "div",
                  {},
                  h("span", { class: "k", "aria-hidden": "true" }, "✓"),
                  h("span", {}, `Board in backup matches: ${board.name}`),
                ),
          )
        : null,
    );
    if (bk?.parsed !== undefined && !bk.same) whyId = "clone-why";
    goLabel = recovering ? "Erase the chip and recover" : "Restore";
    if (recovering) goClass = "btn red";
    if (esp) goText = readTime(flashBytes, board.slowLink === true);
  }

  if (tab === "erase") {
    const code = confirmCode(board.deviceId);
    const conf = h("input", {
      type: "text",
      id: "conf",
      class: "mono conf",
      value: s.confirm,
      autocomplete: "off",
      autocapitalize: "off",
      spellcheck: "false",
      "data-key": "conf",
    });
    conf.addEventListener("input", () => {
      deps.quiet({ confirm: conf.value });
      refreshGo();
    });
    body.push(
      h(
        "p",
        { class: "lead" },
        "Factory erase: the node gets a new identity and forgets every contact and paired phone. The app stays, so the node boots straight back up. Unlike MeshCore's erase file, this also clears the Bluetooth bonds.",
      ),
      h(
        "div",
        { class: "field" },
        h("span", { class: "lbl", id: "wipe-l" }, "Erase"),
        h(
          "div",
          { class: "opts", role: "group", "aria-labelledby": "wipe-l" },
          checkbox("wipe-bonds", s.wipe.bonds, "Bluetooth bonds", "Paired phones", (c) => {
            deps.update({ wipe: { ...s.wipe, bonds: c } });
          }),
          checkbox(
            "wipe-lfs",
            s.wipe.lfs,
            "/lfs",
            `Identity, settings${hasExt ? "" : ", contacts"}`,
            (c) => {
              deps.update({ wipe: { ...s.wipe, lfs: c } });
            },
          ),
          hasExt
            ? checkbox("wipe-ext", s.wipe.ext, "External flash", "Contacts, channels", (c) => {
                deps.update({ wipe: { ...s.wipe, ext: c } });
              })
            : null,
        ),
      ),
      h("div", { class: "warn danger" }, "This cannot be undone without a backup."),
      deps.demo
        ? null
        : h(
            "div",
            { class: "field" },
            checkbox(
              "save-safety",
              s.saveSafety,
              "Also offer to save the safety backup as a file",
              "A backup is always taken first and held in this tab. This keeps an encrypted copy on your computer.",
              (c) => {
                deps.update({ saveSafety: c });
              },
            ),
          ),
      s.saveSafety && !deps.demo ? passphraseFields(deps, s, pwMsg, refreshGo) : null,
      h(
        "div",
        { class: "field" },
        h(
          "label",
          { for: "conf" },
          `Type the last 4 characters of the ${board.idKind} (`,
          h("code", { class: "mono" }, code),
          ") to confirm. Capital letters do not matter.",
        ),
        conf,
      ),
    );
    goLabel = "Erase node data";
    goClass = "btn red";
  }

  if (tab === "bootloader") {
    const none = s.blFw === "none";
    const after = none ? "fresh" : s.blAfter;
    const kind = bootChoice(board, s);
    const g = kind === "gdfu" ? (board.gdfu ?? null) : null;
    const selected = g === null ? null : gdfuSelected(g, s);
    const offer = selected?.shown?.offer ?? null;
    const current = g === null ? board.otafix === "current" : offer?.state === "same";
    const finishing = g === null ? current && board.otafixFinish === true : g.finish;
    const bleName = nrfBoardHints(board.id).bleName;
    const pin = g === null ? (board.otafixPin ?? null) : (selected?.shown?.pin ?? null);
    const pinText = pin === null ? "OTAFIX" : `${pin.name} ${pin.version}`;
    const image =
      g === null
        ? board.otafixImage
        : ((g.finish ? selected?.shown : selected?.chosen)?.path ?? null);
    const block = g === null ? board.otafixBlock : offer?.state === "refused" ? offer.why : null;
    const boot = g === null ? "OTAFIX" : "GDFU";
    const waits =
      g === null
        ? `waits in Bluetooth update mode${bleName === null ? "" : ` (as ${bleName})`}`
        : "waits for an update over the LoRa radio";
    const tag = deps.releaseTag();
    body.push(
      h(
        "p",
        { class: "lead" },
        finishing
          ? `Finish updating the bootloader to ${pinText}.`
          : g === null
            ? `Update the bootloader to ${pinText}. With it, a failed Bluetooth update falls back to the bootloader instead of leaving the node unreachable.`
            : `Update the bootloader to ${pinText}. Updates then come over the LoRa radio through a GDFU sender, not over Bluetooth.`,
      ),
      h(
        "dl",
        { class: "facts flush" },
        h("dt", {}, "Installed"),
        h("dd", {}, board.bootloader),
        h("dt", {}, "Pinned"),
        h(
          "dd",
          {},
          pin === null
            ? deps.releaseLoading()
              ? "The release is still loading"
              : "No OTAFIX package for this board in this release"
            : `${pinText}, Board-ID ${pin.boardId}, SoftDevice ${pin.softdevice}${selected?.chosen ? `, ${selected.chosen.pin.band} MHz` : ""}`,
        ),
      ),
    );
    if ((board.gdfu || board.runsGdfu) && board.lockedBoot === undefined) {
      body.push(bootChoiceField(board, kind, s, deps));
    }
    if (g !== null) {
      body.push(h("div", { class: "warn danger" }, GDFU_RISK_TEXT));
    } else if (board.runsGdfu && !finishing) {
      body.push(
        h(
          "div",
          { class: "warn danger" },
          "This node runs GDFU. OTAFIX replaces it, and LoRa radio updates stop working.",
        ),
      );
      if (otafixUnchosen(board, s)) {
        body.push(h("p", { class: "hint", id: "bl-why" }, "Choose OTAFIX above to replace GDFU."));
        whyId = "bl-why";
      }
    }
    if (g !== null && !finishing) {
      body.push(bandField(g, s, deps));
      if (!g.tested) {
        body.push(
          h(
            "div",
            { class: "warn danger" },
            h("b", {}, "Not tested on this board"),
            checkbox(
              "bl-ack",
              s.blAck,
              "I understand that a failed bootloader install needs an SWD probe to recover",
              "",
              (c) => {
                deps.update({ blAck: c });
              },
            ),
          ),
        );
      }
      if (offer?.state === "same") {
        body.push(
          h("div", { class: "warn" }, `This node already runs ${pinText}.`),
          h(
            "div",
            { class: "field" },
            checkbox(
              "bl-reinstall",
              s.blReinstall,
              "Reinstall to change the radio band",
              "Installs the same version again, built for the band chosen above.",
              (c) => {
                deps.update({ blReinstall: c });
              },
            ),
          ),
        );
      }
      const why =
        s.blBand === null
          ? "Choose a radio band."
          : !g.tested && !s.blAck
            ? "Tick the box above."
            : null;
      if (why !== null && offer?.state !== "newer" && offer?.state !== "refused") {
        body.push(h("p", { class: "hint", id: "bl-why" }, why));
        whyId = "bl-why";
      }
    }
    if (pin === null) {
      body.push(
        h(
          "div",
          { class: "warn" },
          "This release has no OTAFIX package for this board, so the bootloader cannot be updated here.",
        ),
      );
    } else if (g !== null && offer?.state === "newer" && !finishing) {
      body.push(h("div", { class: "warn" }, `${offer.why} Nothing to do.`));
    } else if (current && !finishing && (g === null || !s.blReinstall)) {
      if (g === null) {
        body.push(
          h("div", { class: "warn" }, `This node already runs ${pinText} or newer. Nothing to do.`),
        );
      }
    } else if (block && !finishing) {
      body.push(h("div", { class: "warn danger" }, block));
    } else {
      body.push(
        h(
          "div",
          { class: "warn danger" },
          h("b", {}, "This wipes the node."),
          ` ${boot} needs a full erase after the bootloader goes in: bonds, /lfs${hasExt ? " and the external flash" : ""} are all cleared. The flasher takes a backup first and will not start without it.`,
        ),
        finishing
          ? h(
              "div",
              { class: "warn" },
              `${pinText} is already on this node, but the update stopped before the node was wiped and its app put back. Finish it here.${
                g === null
                  ? ""
                  : ` The drive does not show the radio band, so it is not checked.${board.lockedBoot === undefined ? " To change the band, install firmware first, then reinstall." : ""}`
              }`,
            )
          : null,
        h(
          "ol",
          { class: "bl-steps" },
          ...(finishing
            ? [
                h("li", {}, `Check that the bootloader drive reports ${pinText}.`),
                h(
                  "li",
                  {},
                  "Back up the whole node again. If the backup taken before the update is still in this tab, your data comes from it.",
                ),
              ]
            : [
                h(
                  "li",
                  {},
                  "Check the Board-ID, the installed version and the SoftDevice against the package.",
                ),
                h(
                  "li",
                  {},
                  "Back up the whole node (kept in this tab; a file if you ask for one).",
                ),
                h("li", {}, "You confirm the node is on USB power."),
                h("li", {}, `Send the updater; it writes ${pinText}.`),
                h(
                  "li",
                  {},
                  `When asked, ${lowerFirst(doublePressText(board.id))}. Until then the node shows nothing on USB: with no app, the new bootloader ${waits}. That is expected.`,
                ),
                h("li", {}, "Select the bootloader drive again: it must report the new version."),
              ]),
          h("li", {}, "Send the wipe tool, then check that every data region is blank."),
          h(
            "li",
            {},
            after === "restore"
              ? "Write your identity and contacts back."
              : "Leave the data blank.",
          ),
          h(
            "li",
            {},
            none
              ? "Send the wipe tool again: the node stays in its bootloader."
              : "Install the app.",
          ),
        ),
        h(
          "div",
          { class: "field" },
          checkbox(
            "blsave",
            s.blSave,
            "Also download the backup as a file",
            finishing
              ? "Required, unless you opened this node's backup file on the Restore tab: it is the way back if the run stops part way."
              : "Required: the update can stop part way (before the drive is back, or after the wipe), and the file is the way back. Saved encrypted with your passphrase, and its SHA-256 shown when done.",
            (c) => {
              deps.update({ blSave: c });
            },
          ),
        ),
        s.blSave && s.enc ? passphraseFields(deps, s, pwMsg, refreshGo) : null,
        s.lastBk?.viaBootloader === true ? backupBox(board, s.lastBk, s.lastBk.name, deps) : null,
        none
          ? null
          : h(
              "div",
              { class: "field" },
              h("span", { class: "lbl", id: "blafter-l" }, "After the wipe"),
              h(
                "div",
                { class: "opts", role: "radiogroup", "aria-labelledby": "blafter-l" },
                radio(
                  "blafter",
                  "restore",
                  after === "restore",
                  "Put my identity and contacts back",
                  "From the backup taken in step 2",
                  () => {
                    deps.update({ blAfter: "restore" });
                  },
                ),
                radio(
                  "blafter",
                  "fresh",
                  after === "fresh",
                  "Start fresh",
                  "New identity, no contacts",
                  () => {
                    deps.update({ blAfter: "fresh" });
                  },
                ),
              ),
            ),
        h(
          "div",
          { class: "field" },
          h("span", { class: "lbl", id: "blfw-l" }, "Then install"),
          roleChoice("blfw", "blfw-l", board.roles, none ? "none" : (s.blFw ?? role), true, (r) => {
            deps.update(r === "none" ? { blFw: "none" } : { blFw: r, role: r });
          }),
        ),
        none
          ? h(
              "div",
              { class: "warn" },
              "The node ends up blank in its bootloader: the UF2 drive shows and the node runs nothing until you install firmware. Use this to hand a board on or to start clean with another firmware.",
            )
          : null,
        g !== null &&
          !finishing &&
          board.roles.includes("companion") &&
          (s.blFw ?? role) === "companion"
          ? h(
              "div",
              { class: "warn" },
              "GDFU is meant for repeaters. A companion with GDFU gets no Bluetooth updates.",
            )
          : null,
        verifyBox(
          image ?? (g === null ? "no OTAFIX package in this release" : "the package of your band"),
          tag,
          deps.releaseLoading(),
          `Board-ID ${pin.boardId} in the manifest must match this bootloader`,
        ),
        h(
          "div",
          { class: "warn" },
          "Keep the node on USB power until this finishes. If power is lost while the bootloader is being written, the node needs an SWD probe to recover.",
        ),
      );
    }
    body.push(wipeUf2Field(board, tag, s.wipeNote, deps));
    goLabel = finishing
      ? "Finish bootloader update"
      : none
        ? "Back up, update and wipe only"
        : "Back up, update and wipe";
  }

  if (tab !== "install") side.push(flashMapFold());

  go.className = goClass;
  go.textContent = goLabel;
  go.addEventListener("click", () => {
    if (go.getAttribute("aria-disabled") === "true") {
      // Not disabled, so it can be reached: send the user to the box and say what to do.
      ackInput?.focus();
      ackLive.textContent = "";
      setTimeout(() => {
        ackLive.textContent = ACK_WHY_TEXT;
      }, 50);
      return;
    }
    deps.start();
  });
  refreshGo();

  const tabs = board.tabs;
  const tablist = h("div", { class: "tabs", role: "tablist", "aria-label": "Action" });
  for (const t of tabs) {
    const selected = t === tab;
    const b = h(
      "button",
      {
        type: "button",
        class: "tab",
        role: "tab",
        id: `tab-${t}`,
        "aria-selected": String(selected),
        "aria-controls": "tabpanel",
        tabindex: selected ? 0 : -1,
        disabled: s.running,
        "data-key": `tab-${t}`,
      },
      TAB_NAMES[t],
    );
    b.addEventListener("click", () => {
      deps.update({ tab: t, confirm: "" });
    });
    b.addEventListener("keydown", (e) => {
      const i = tabs.indexOf(t);
      const to: TabId | undefined =
        e.key === "ArrowRight"
          ? tabs[(i + 1) % tabs.length]
          : e.key === "ArrowLeft"
            ? tabs[(i - 1 + tabs.length) % tabs.length]
            : e.key === "Home"
              ? tabs[0]
              : e.key === "End"
                ? tabs[tabs.length - 1]
                : undefined;
      if (to === undefined) return;
      e.preventDefault();
      deps.update({ tab: to, confirm: "" });
      document.getElementById(`tab-${to}`)?.focus();
    });
    tablist.append(b);
  }

  fill(
    host,
    tablist,
    h(
      "div",
      { id: "tabpanel", role: "tabpanel", "aria-labelledby": `tab-${tab}`, tabindex: 0 },
      // The selected tab already names the install form; the heading stays for screen readers.
      h("h2", { id: "action-h", class: tab === "install" ? "sr-only" : null }, TAB_NAMES[tab]),
      h(
        "fieldset",
        { class: "plain cols", disabled: s.running },
        h(
          "div",
          { class: "col-main" },
          ...body,
          h(
            "div",
            { class: "row" },
            go,
            goText === null ? null : h("span", { class: "hint" }, goText),
            ackShown && ackBlocks(board, s.src, deps.untestedAcked(board.id))
              ? h("span", { class: "hint", id: "ack-why" }, ACK_WHY_TEXT)
              : null,
            ackLive,
          ),
        ),
        h("div", { class: "col-side" }, ...side),
      ),
    ),
  );
}
