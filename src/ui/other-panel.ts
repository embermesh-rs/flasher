// The "Flash other firmware" view: choose the board and connect, choose a file, the bootloader and
// a passphrase, one button, and how it went. Rebuilt from state on every change, as the panels of
// the Install view are; other-run.ts decides what the button does and when it may.
import { GDFU_BANDS, type BootKind } from "../catalog/types";
import type { Identity } from "../drivers/types";
import { GDFU_RISK_TEXT } from "../drivers/nrf52/hints";
import type { Chip } from "../wasm/types";
import { bandField, gdfuAckField, passphraseFields, radio } from "./action-panel";
import { connectParts, untestedWarning, type ConnectionView } from "./device-panel";
import { fill, h, type Child } from "./dom";
import {
  BOOT_NAME,
  needsRelease,
  otherBlocked,
  otherBoot,
  otherPlan,
  putBackOnForm,
  putBackRun,
  sealedOf,
  tabBackupOffered,
  usesTabBackup,
} from "./other-run";
import type { OtherDone, SealedBackup, UiBoard, UiState } from "./state";
import { VIEW_HREF } from "./view";

export interface OtherDeps {
  getState(): UiState;
  /** Merge into state and re-render. */
  update(patch: Partial<UiState>): void;
  /** Merge into state without re-rendering (typing in a text field). */
  quiet(patch: Partial<UiState>): void;
  boards: readonly UiBoard[];
  connection: ConnectionView;
  /** What the node runs, as a sentence ("" when that is not known). */
  runs: string;
  /** A connect is going on: the board cannot be changed. */
  locked: boolean;
  releaseTag: string | null;
  releaseLoading: boolean;
  /**
   * The backup in this tab that an install would use is of the connected node and known to be saved
   * as a file; to finish a bootloader update, the one that the update saved.
   */
  held: boolean;
  chooseBoard(id: string): void;
  connect(): void;
  disconnect(): void;
  /** Open the file picker. Must run inside the click. */
  chooseFile(): void;
  dropFile(file: File): void;
  /** "Back up and flash". */
  start(): void;
  putBack(): void;
}

export const OTHER_TITLE = "Flash other firmware";

/** What the node runs now, for the line under the title. */
export function runsText(id: Pick<Identity, "firmware" | "version">): string {
  const v = id.version ?? null;
  if (v?.product != null && v.version !== null) return `Runs ${v.product} ${v.version} now.`;
  switch (id.firmware) {
    case "embermesh":
      return "Runs EmberMesh now.";
    case "foreign":
      return "Runs other firmware now.";
    case "blank":
      return "It has no firmware now.";
    case "maint":
    case "wipe":
      return "An earlier run on it did not finish.";
    case "unknown":
      return "";
  }
}

const CHIPS: readonly Chip[] = ["ESP32-S3", "nRF52840", "nRF54L15"];

/** Which file a chip takes. */
function fileText(chip: Chip): Child[] {
  switch (chip) {
    case "ESP32-S3":
      return [
        "The full image. Its name usually ends in ",
        h("b", {}, "merged.bin"),
        " or ",
        h("b", {}, "factory.bin"),
        ".",
      ];
    case "nRF52840":
      return ["The ", h("b", {}, ".uf2"), " file."];
    case "nRF54L15":
      return ["The ", h("b", {}, ".hex"), " file."];
  }
}

/** The file to choose by chip, with a few boards of the catalog as examples. */
function fileGuide(boards: readonly UiBoard[]): HTMLElement {
  const examples = (chip: Chip): string => {
    const names = boards.filter((b) => b.chip === chip).map((b) => b.name);
    return `${names.slice(0, 3).join(", ")}${names.length > 3 ? " and others" : ""}`;
  };
  return h(
    "section",
    { class: "other-guide", "aria-labelledby": "guide-h" },
    h("h3", { id: "guide-h" }, "Which file do I need?"),
    h(
      "dl",
      {},
      ...CHIPS.filter((c) => boards.some((b) => b.chip === c)).flatMap((c) => [
        h("dt", {}, `${c} (${examples(c)})`),
        h("dd", {}, ...fileText(c)),
      ]),
    ),
  );
}

function button(
  key: string,
  label: string,
  cls: string,
  onClick: () => void,
  disabled = false,
): HTMLButtonElement {
  const b = h("button", { type: "button", class: cls, "data-key": key, disabled }, label);
  b.addEventListener("click", onClick);
  return b;
}

function untested(board: UiBoard, deps: OtherDeps): Child {
  return untestedWarning(
    board,
    deps.releaseTag,
    "Flashing it from this page has not been proven yet.",
  );
}

/** The heading takes the focus when the view, or what it shows, changes. */
function title(id: string, text: string): HTMLElement {
  return h("h2", { id, "data-key": id, tabindex: "-1" }, text);
}

function beforeConnect(host: HTMLElement, board: UiBoard | null, deps: OtherDeps): HTMLElement {
  const select = h(
    "select",
    { id: "other-board", "data-key": "other-board", disabled: deps.locked },
    board === null ? h("option", { value: "" }, "Choose your board") : null,
    ...deps.boards.map((b) => h("option", { value: b.id, selected: b.id === board?.id }, b.name)),
  );
  select.addEventListener("change", () => {
    if (select.value !== "") deps.chooseBoard(select.value);
  });
  const parts =
    board === null
      ? null
      : connectParts(host, board, {
          connection: deps.connection,
          onConnect: () => {
            deps.connect();
          },
        });
  return h(
    "div",
    { class: "other-start" },
    h(
      "div",
      { class: "other-lead" },
      title("other-h", OTHER_TITLE),
      h(
        "p",
        { class: "mute" },
        "Put MeshCore, Meshtastic, ZephCore or your own build on a node. The page saves a backup first, so you can go back.",
      ),
      h(
        "div",
        { class: "field" },
        h("label", { for: "other-board" }, "Which board is it?"),
        select,
      ),
      board === null ? null : untested(board, deps),
      parts?.notes,
      h(
        "div",
        { class: "other-connect" },
        parts?.button ??
          h("button", { type: "button", class: "btn primary", disabled: true }, "Connect"),
      ),
      ...(parts?.result ?? []),
      h(
        "p",
        { class: "small" },
        "Connecting only reads. You see everything that will happen before anything is written.",
      ),
      parts?.missing,
      h(
        "p",
        { class: "small" },
        "Want EmberMesh instead? ",
        h("a", { href: VIEW_HREF.install, "data-key": "to-install" }, "Install a release"),
        ".",
      ),
    ),
    fileGuide(deps.boards),
  );
}

/** The whole box takes a dropped file, before and after one is chosen. */
function fileBox(s: UiState, deps: OtherDeps): HTMLElement {
  const check = s.fileCheck;
  const choose = button("other-file", s.local === null ? "Choose a file" : "Change", "btn", () => {
    deps.chooseFile();
  });
  choose.setAttribute("aria-describedby", "other-check");
  const box =
    s.local === null
      ? h(
          "div",
          { class: "other-drop" },
          choose,
          h("span", { class: "mute" }, "or drop it here"),
          h("p", { class: "other-check bad", id: "other-check" }, check?.text),
        )
      : h(
          "div",
          { class: "other-drop has" },
          h(
            "div",
            { class: "other-file" },
            h("div", { class: "mono" }, s.local.name),
            h(
              "p",
              { class: `other-check ${check?.ok === false ? "bad" : "good"}`, id: "other-check" },
              check === null ? "Checking the file." : check.text,
            ),
          ),
          choose,
        );
  // The browser sends a "leave" for each child the file passes over, too.
  let depth = 0;
  const over = (on: boolean): void => {
    box.classList.toggle("over", on);
  };
  box.addEventListener("dragenter", () => {
    depth += 1;
    if (!deps.getState().running) over(true);
  });
  box.addEventListener("dragleave", () => {
    depth -= 1;
    if (depth <= 0) over(false);
  });
  box.addEventListener("dragover", (e) => {
    // Taken here, so the page's own handler (which refuses files) leaves it alone.
    if (!deps.getState().running) e.preventDefault();
  });
  box.addEventListener("drop", (e) => {
    e.preventDefault();
    depth = 0;
    over(false);
    const f = e.dataTransfer?.files[0];
    if (f !== undefined && !deps.getState().running) deps.dropFile(f);
  });
  return box;
}

const FILE_HELP: Record<Chip, string> = {
  "ESP32-S3":
    "Use the full image for your exact board. Its name usually ends in merged.bin or factory.bin.",
  nRF52840: "Use the .uf2 file for your exact board.",
  nRF54L15: "Use the .hex file for your exact board.",
};

function section(id: string, heading: string, help: Child, ...children: Child[]): HTMLElement {
  return h(
    "section",
    { class: "other-section", "aria-labelledby": id },
    h("h3", { id }, heading),
    help === null ? null : h("p", { class: "mute" }, help),
    ...children,
  );
}

/** Section 2 on an nRF52840: keep the bootloader, or put on one that the release has. */
function bootSection(board: UiBoard, s: UiState, deps: OtherDeps): HTMLElement {
  const boot = otherBoot(board, s);
  if (boot?.finish === true) {
    return section(
      "other-boot-h",
      "2. Finish the bootloader update",
      `${BOOT_NAME[boot.kind]} is on this node, but the update stopped before the end. This run finishes it with your file.`,
    );
  }
  const otafix = (board.otafixPin ?? null) !== null;
  const g = board.gdfu ?? null;
  if (!otafix && g === null) {
    return section("other-boot-h", "2. Bootloader", "The one on the node stays.");
  }
  const pick = (kind: BootKind | null, name: string, text: string): HTMLElement =>
    radio("other-boot", kind ?? "keep", (boot?.kind ?? null) === kind, name, text, () => {
      deps.update({ bootChoice: kind });
    });
  return section(
    "other-boot-h",
    "2. Bootloader",
    "The page checks which one is on the node when the run starts.",
    h(
      "div",
      { class: "other-boots", role: "radiogroup", "aria-labelledby": "other-boot-h" },
      pick(null, "Keep the one on the node", "Safest. The firmware works the same."),
      otafix
        ? pick("otafix", "Install OTAFIX", "Adds safer firmware updates over Bluetooth.")
        : null,
      g === null
        ? null
        : pick(
            "gdfu",
            "Install GDFU",
            "Firmware updates over LoRa, for repeaters out of reach. No updates over Bluetooth.",
          ),
    ),
    boot === null
      ? null
      : h(
          "p",
          { class: "other-warn" },
          "A new bootloader erases the whole node. Keep it plugged in: losing power at the wrong moment needs a debug probe to fix.",
        ),
    boot?.kind === "gdfu" ? h("div", { class: "warn danger" }, GDFU_RISK_TEXT) : null,
    boot?.kind === "gdfu" && g !== null && GDFU_BANDS.some((b) => g.packages[b] !== undefined)
      ? bandField(g, s, deps)
      : null,
    boot?.kind === "gdfu" && g?.tested === false ? gdfuAckField(s, deps) : null,
  );
}

function bootText(board: UiBoard, s: UiState): string {
  if (board.chip !== "ESP32-S3") return "There is nothing to choose for this board.";
  return s.fileCheck?.ok === true && s.fileCheck.kind === "app"
    ? "Your file has no bootloader, so the one on the node stays."
    : "This board gets its bootloader from the full image. There is nothing to choose.";
}

/** How the backup is taken. On an nRF52840 a tool has to replace the app to read the node. */
function backupText(board: UiBoard, finishing: boolean, held: boolean): string {
  const lock = "The file holds the private key, so lock it with a passphrase.";
  if (finishing && held) {
    return "This run uses the backup you saved. If the node's data has changed since, it saves a new file with this passphrase first.";
  }
  return board.chip === "nRF52840"
    ? `The page reads the node and saves a backup file first. A small tool runs in place of the app while the page reads the node. Your data is not changed, and the new firmware is not installed, until the file is saved. Keep it plugged in. ${lock}`
    : `The page reads the node and saves a backup file before it writes anything. ${lock}`;
}

/** What putting `sealed` back brings. */
function backText(sealed: SealedBackup): string {
  return sealed.unverified
    ? `${sealed.name} puts back the firmware and data that the page read from the node. The page couldn't tell whether they were complete, so a part may be missing.`
    : `${sealed.name} brings back the old firmware with its identity, contacts and settings.`;
}

/** "Put the old firmware back", and why it is off. */
function backParts(
  board: UiBoard,
  deps: OtherDeps,
): { button: HTMLButtonElement; why: HTMLElement | null } {
  const blocked = needsRelease(board, deps.releaseTag, deps.releaseLoading);
  const back = button("other-back", "Put the old firmware back", "btn", () => {
    if (blocked === null) deps.putBack();
  });
  if (blocked === null) return { button: back, why: null };
  back.setAttribute("aria-disabled", "true");
  back.setAttribute("aria-describedby", "other-back-why");
  return { button: back, why: h("p", { class: "hint", id: "other-back-why" }, blocked) };
}

/** The way back after a run that stopped part way. */
function stoppedSection(board: UiBoard, sealed: SealedBackup, deps: OtherDeps): HTMLElement {
  const back = backParts(board, deps);
  return section(
    "other-stopped-h",
    "The last run stopped",
    `It had begun to change the node. Flash again below, or go back: ${backText(sealed)}${board.chip === "nRF52840" ? " If a new bootloader went on, it stays." : ""}`,
    h("div", { class: "row" }, back.button),
    back.why,
  );
}

function form(board: UiBoard, deps: OtherDeps): HTMLElement {
  const s = deps.getState();
  const sealed = sealedOf(board, s);
  const useTab = usesTabBackup(board, s, deps.held);
  const why = (): string | null =>
    otherBlocked(board, deps.getState(), deps.releaseTag, deps.releaseLoading, deps.held);
  const plan = h("p", { id: "other-plan", role: "status" });
  const go = button("other-go", useTab ? "Flash" : "Back up and flash", "btn primary", () => {
    if (why() === null) deps.start();
  });
  go.setAttribute("aria-describedby", "other-plan");
  const refresh = (): void => {
    const blocked = why();
    const text = blocked ?? otherPlan(board, deps.getState(), deps.held);
    // Set only when it changes, so that typing is not read out over and over.
    if (plan.textContent !== text) plan.textContent = text;
    // Not `disabled`: it can be reached, and says why it is off.
    if (blocked === null) go.removeAttribute("aria-disabled");
    else go.setAttribute("aria-disabled", "true");
  };
  refresh();
  const toggle = (label: string, on: boolean): HTMLElement =>
    button("other-tab-backup", label, "linkish", () => {
      deps.update({ useTabBackup: on });
    });
  const offered = tabBackupOffered(board, s, deps.held);
  const back = putBackOnForm(board, s);
  return h(
    "fieldset",
    { class: "plain other-form", disabled: s.running },
    back === null ? null : stoppedSection(board, back, deps),
    section(
      "other-file-h",
      "1. Firmware file",
      FILE_HELP[board.chip],
      fileBox(s, deps),
      s.local === null
        ? null
        : h(
            "p",
            { class: "small" },
            "The page can't tell who made this file. Only use one you trust.",
          ),
    ),
    board.chip === "nRF52840"
      ? bootSection(board, s, deps)
      : section("other-boot-h", "2. Bootloader", bootText(board, s)),
    useTab
      ? section(
          "other-backup-h",
          "3. Backup",
          "This run uses the backup that you saved from this tab.",
          toggle("Take a new backup", false),
        )
      : section(
          "other-backup-h",
          "3. Backup",
          backupText(board, otherBoot(board, s)?.finish === true, deps.held),
          sealed?.wrote === true && board.chip === "ESP32-S3"
            ? h(
                "p",
                { class: "other-warn" },
                `The last run stopped. Keep ${sealed.name}: it is your good backup. The new one may hold only a part of the node.`,
              )
            : null,
          // The line beside the button says what is wrong with the passphrase.
          passphraseFields(deps, s, h("p", { class: "pw-msg", id: "pw-msg" }), refresh),
          offered
            ? toggle(
                sealed === null
                  ? "I already backed up this node just now"
                  : "Use the backup in this tab",
                true,
              )
            : null,
        ),
    h("div", { class: "other-bar" }, plan, go),
  );
}

/** What a finished run may claim: an nRF52840's bootloader takes the firmware and shows none back. */
function doneText(chip: Chip): string {
  switch (chip) {
    case "ESP32-S3":
      return "It was written, read back and checked. If the node does not start, press RST.";
    case "nRF52840":
      return "It was sent to the bootloader, which accepted it, and the node restarted.";
    case "nRF54L15":
      return "It was written, read back and checked, and the node restarted.";
  }
}

function doneView(board: UiBoard, d: OtherDone, deps: OtherDeps): HTMLElement {
  const s = deps.getState();
  const again = button("other-again", "Flash another node", "btn primary", () => {
    deps.disconnect();
  });
  if (d.back === "done" && d.unverified === true) {
    return h(
      "fieldset",
      { class: "plain other-form", disabled: s.running },
      title("other-done-h", "The backup is back on the node"),
      h(
        "p",
        { class: "mute" },
        "The node has the firmware and data that the backup holds. The page couldn't tell whether they were complete when it saved them, so check the node's name, contacts and settings.",
      ),
      h("div", { class: "row" }, again),
    );
  }
  if (d.back === "done") {
    return h(
      "fieldset",
      { class: "plain other-form", disabled: s.running },
      title("other-done-h", "The old firmware is back"),
      h("p", { class: "mute" }, "The node has its old firmware, identity, contacts and settings."),
      h("div", { class: "row" }, again),
    );
  }
  const sealed = sealedOf(board, s);
  // Of an update that was begun on the Bootloader tab, only the finish is known here.
  const earlier = d.backup === null ? d.earlier : undefined;
  const saved = d.backup?.name ?? sealed?.name ?? null;
  // Only a new bootloader goes on without a backup file: on a node whose data was erased already.
  const nothing = saved === null && earlier === undefined && d.boot !== null;
  const rows: [string, string][] = [
    [
      "Backup",
      earlier !== undefined
        ? earlier === null
          ? "The one you saved before this run"
          : `${earlier}, saved before this run`
        : saved !== null
          ? `${saved}, saved`
          : nothing
            ? "None: there was no data on the node"
            : "The one from this tab",
    ],
    ...(d.boot === null
      ? []
      : ([["Bootloader", `${BOOT_NAME[d.boot]} installed, node erased`]] as [string, string][])),
    ["Firmware", d.file],
  ];
  const canGoBack = putBackRun(board, s) !== null;
  const back = backParts(board, deps);
  const stopped = d.back === "stopped";
  return h(
    "fieldset",
    { class: "plain other-form", disabled: s.running },
    title(
      "other-done-h",
      stopped ? "The old firmware is not back yet" : "The new firmware is on the node",
    ),
    h(
      "p",
      { class: "mute" },
      stopped ? "The run stopped. See below for why, then try again." : doneText(board.chip),
    ),
    stopped
      ? null
      : h(
          "dl",
          { class: "other-steps" },
          ...rows.map(([name, text]) => h("div", {}, h("dt", {}, name), h("dd", {}, text))),
        ),
    h("h3", {}, "Changed your mind?"),
    h(
      "p",
      {},
      canGoBack && sealed !== null
        ? `${backText(sealed)}${d.boot === null ? "" : " The new bootloader stays."} Keep the file and its passphrase.`
        : sealed !== null
          ? `${sealed.name} holds the data that was on the node but no firmware, because there was no complete one to save.${
              sealed.unverified
                ? " The page couldn't tell whether the data was complete, so a part may be missing."
                : ""
            } Keep the file and its passphrase.`
          : earlier !== undefined
            ? `To go back, use Restore on the Install page with ${earlier ?? "the backup you saved before this run"}. The new bootloader stays. Keep the file and its passphrase.`
            : nothing
              ? "If you saved a backup of this node before, Restore on the Install page brings it back."
              : "Restore on the Install page brings back the old firmware from your backup file. Keep the file and its passphrase.",
    ),
    h("div", { class: "row" }, again, canGoBack ? back.button : null),
    canGoBack ? back.why : null,
  );
}

export function renderOther(host: HTMLElement, board: UiBoard | null, deps: OtherDeps): void {
  host.setAttribute("aria-labelledby", "other-h");
  if (board === null || deps.connection.status !== "connected") {
    fill(host, beforeConnect(host, board, deps));
    return;
  }
  const s = deps.getState();
  // Why the node is dark, or how to start it. Not said when a run may have changed it.
  const now = deps.connection.facts.find((f) => f.label === "Now")?.value ?? null;
  fill(
    host,
    h(
      "div",
      { class: "board-bar" },
      h(
        "div",
        { class: "board-id" },
        title("other-h", OTHER_TITLE),
        h("p", { class: "board-state" }, `${board.name}. ${deps.runs}`.trim()),
        now === null ? null : h("p", { class: "hint" }, now),
      ),
      button(
        "disconnect",
        "Disconnect",
        "btn",
        () => {
          deps.disconnect();
        },
        s.running,
      ),
    ),
    untested(board, deps),
    s.otherDone === null ? form(board, deps) : doneView(board, s.otherDone, deps),
  );
}
