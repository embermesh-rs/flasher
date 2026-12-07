// Action panel: tabs and the form for each action. Rebuilt from state on every change; controls
// carry `data-key` so focus survives the rebuild (see dom.snapshotFocus).
import { fill, h, svgIcon, type Child } from "./dom";
import { MIN_PASSPHRASE_CODE_POINTS } from "../backup/envelope";
import { canStart, confirmCode } from "./rules";
import { verifyLines } from "./restore-text";
import {
  ROLE_BLURBS,
  ROLE_NAMES,
  TAB_NAMES,
  type RoleId,
  type SavedBackup,
  type TabId,
  type UiBoard,
  type UiState,
} from "./state";

export interface ActionDeps {
  getState(): UiState;
  /** Merge into state and re-render. */
  update(patch: Partial<UiState>): void;
  /** Merge into state without re-rendering (typing in a text field). */
  quiet(patch: Partial<UiState>): void;
  start(): void;
  /** Demo: stand-in for choosing a backup file. */
  loadSampleBackup(same: boolean, fileName: string | null): void;
  /** Copy text to the clipboard; resolves false when the browser refuses. */
  copy(text: string): Promise<boolean>;
}

const ICON: Record<RoleId | "none", string> = {
  companion:
    '<rect x="7" y="2.5" width="10" height="19" rx="2.2"/><path d="M10.5 18.5h3"/><path d="M19.5 7.5a5 5 0 0 1 0 6M21.5 5.5a8 8 0 0 1 0 10"/>',
  repeater:
    '<path d="M12 9v12.5M8.5 21.5l3.5-12 3.5 12M9.6 17.5h4.8"/><circle cx="12" cy="7.5" r="1.6"/><path d="M8 4a5.5 5.5 0 0 0 0 7M16 4a5.5 5.5 0 0 1 0 7M5.2 1.8a9 9 0 0 0 0 11.4M18.8 1.8a9 9 0 0 1 0 11.4"/>',
  room_server:
    '<path d="M4 5h12a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 16 14H9l-4 3.5V14H4a1.5 1.5 0 0 1-1.5-1.5v-6A1.5 1.5 0 0 1 4 5z"/><path d="M19.5 9.5h.5a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 20 18.5h-.5V21l-3-2.5H11"/>',
  sensor:
    '<path d="M10 4a2 2 0 0 1 4 0v9.5a4 4 0 1 1-4 0z"/><path d="M12 8v8"/><circle cx="12" cy="17" r="1.3"/>',
  kiss: '<rect x="3" y="7" width="18" height="10" rx="2"/><path d="M7 12h.01M11 12h.01M15 12h2"/><path d="M8 7V4.5M16 7V4.5"/>',
  observer:
    '<path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z"/><circle cx="12" cy="12" r="2.8"/><path d="M18.5 3.5a3 3 0 0 1 2 2M17.8 1.5a5.5 5.5 0 0 1 4.7 4.7"/>',
  none: '<path d="M3.5 7h17M9 7V4.5h6V7M6 7l1 13.5h10L18 7"/><path d="M10 11v6M14 11v6"/>',
};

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
): HTMLElement {
  const input = h("input", { type: "checkbox", checked, "data-key": key });
  input.addEventListener("change", () => {
    onChange(input.checked);
  });
  return h("label", { class: "opt" }, input, h("span", {}, title, h("small", {}, hint)));
}

function roleTiles(
  name: string,
  labelId: string,
  roles: readonly RoleId[],
  selected: RoleId | "none",
  withNone: boolean,
  onChange: (r: RoleId | "none") => void,
): HTMLElement {
  const all: (RoleId | "none")[] = withNone ? [...roles, "none"] : [...roles];
  const grid = h("div", { class: "roles", role: "radiogroup", "aria-labelledby": labelId });
  grid.style.setProperty("--n", String(all.length > 5 ? 3 : all.length));
  for (const r of all) {
    const input = h("input", {
      type: "radio",
      name,
      value: r,
      checked: r === selected,
      "data-key": `${name}-${r}`,
    });
    input.addEventListener("change", () => {
      onChange(r);
    });
    grid.append(
      h(
        "label",
        { class: r === "none" ? "rt rt-none" : "rt" },
        input,
        svgIcon("0 0 24 24", ICON[r]),
        h("b", {}, ROLE_NAMES[r]),
        h("small", {}, ROLE_BLURBS[r]),
      ),
    );
  }
  return grid;
}

const demoKeyLabel = "em-manifest 7d1e…a40c";

function verifyBox(file: string, extra?: string): HTMLElement {
  const row = (...c: Child[]): HTMLElement =>
    h("div", {}, h("span", { class: "k", "aria-hidden": "true" }, "✓"), h("span", {}, ...c));
  return h(
    "div",
    { class: "verify" },
    row("Manifest signature valid (key ", h("span", { class: "mono" }, demoKeyLabel), ")"),
    row(h("span", { class: "mono" }, file), " SHA-256 matches the manifest"),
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

function passphraseFields(deps: ActionDeps, s: UiState, refreshGo: () => void): HTMLElement {
  const mk = (id: string, label: string, key: "pw1" | "pw2", value: string): HTMLElement => {
    const input = h("input", {
      type: "password",
      id,
      autocomplete: "new-password",
      value,
      "data-key": id,
    });
    input.addEventListener("input", () => {
      deps.quiet({ [key]: input.value });
      refreshGo();
    });
    return h("div", { class: "field" }, h("label", { for: id }, label), input);
  };
  return h(
    "div",
    { class: "opts" },
    mk("pw1", `Passphrase (${String(MIN_PASSPHRASE_CODE_POINTS)}+ characters)`, "pw1", s.pw1),
    mk("pw2", "Repeat", "pw2", s.pw2),
  );
}

export function renderActionPanel(
  host: HTMLElement,
  board: UiBoard | null,
  deps: ActionDeps,
): void {
  host.setAttribute("aria-labelledby", "action-h");
  if (board === null) {
    fill(
      host,
      h("h2", { id: "action-h" }, "What you can do"),
      h(
        "p",
        { class: "lead" },
        "Install a release, back up a node's identity and contacts, restore them, erase a node, or update an nRF52840 bootloader. Every file is checked against the signed release manifest before anything is written.",
      ),
    );
    return;
  }
  const s = deps.getState();
  const tab = s.tab;
  const role = s.role ?? board.defaultRole;
  const file = board.images[role] ?? "no image in this release";
  const nrf52 = board.chip === "nRF52840";
  const hasExt = board.ext !== null;
  let goLabel = "";
  let goClass = "btn primary";
  let goText: string | null = null;
  const body: Child[] = [];

  // Disabled state of the primary button is recomputed on typing without a rebuild.
  const go = h("button", { type: "button", class: goClass, "data-key": "go" });
  const refreshGo = (): void => {
    go.disabled = !canStart(board, deps.getState());
  };

  if (tab === "install") {
    body.push(
      h(
        "p",
        { class: "lead" },
        `Put an EmberMesh release on this node. ${
          board.chip === "ESP32-S3"
            ? "The app goes into slot ota_0 and the boot slot is reset."
            : nrf52
              ? "Sent to the bootloader over serial DFU, like a phone BLE update."
              : "Written over SWD with read-back verify."
        }`,
      ),
      board.roles.length === 0
        ? h(
            "div",
            { class: "warn" },
            "No firmware mirrored in this build, so there is nothing to install. Back up, restore and erase still work.",
          )
        : h(
            "div",
            { class: "field" },
            h("span", { class: "lbl", id: "role-l" }, "Role"),
            roleTiles("role", "role-l", board.roles, role, false, (r) => {
              if (r !== "none") deps.update({ role: r });
            }),
          ),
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
            "New identity, no contacts. Needs a backup first",
            () => {
              deps.update({ keep: false });
            },
          ),
        ),
      ),
      verifyBox(
        file,
        board.chip === "ESP32-S3"
          ? `Ed25519 OTA header: board ${board.id}, role ${role}`
          : undefined,
      ),
      /^(Zeph|Mesh)/.test(board.firmware)
        ? h(
            "div",
            { class: "warn" },
            "This node runs ",
            h("b", {}, board.firmware),
            ". Take a backup first so you can go back.",
          )
        : null,
      s.keep
        ? null
        : h(
            "div",
            { class: "warn danger" },
            "Starting fresh erases this node's identity and contacts. A backup from this session is required.",
          ),
    );
    goLabel =
      board.status === "soon" || board.roles.length === 0
        ? "No release for this board yet"
        : `Install ${role.replace("_", " ")}`;
  }

  if (tab === "backup") {
    const name = `${board.id}-${board.deviceId.replace(/[^0-9A-Za-z]/g, "").slice(-6)}-2026-12-01.embackup`;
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
            (board.id === "xiao_esp32s3" ? " and, on an observer, its WiFi password" : "") +
            ". Recommended.",
          (c) => {
            deps.update({ enc: c });
          },
        ),
      ),
      s.enc
        ? passphraseFields(deps, s, refreshGo)
        : h(
            "div",
            { class: "warn" },
            "An unencrypted backup is a copy of this node's private key. Store it like a password.",
          ),
      backupBox(board, s.lastBk, name, deps),
    );
    goLabel = "Back up and save";
    goText = `About ${board.chip === "ESP32-S3" ? "1 minute" : "2 minutes"}`;
  }

  if (tab === "restore") {
    const bk = s.bk;
    const pickFile = h("input", {
      type: "file",
      accept: ".embackup",
      class: "sr-only",
      tabindex: "-1",
      "aria-hidden": "true",
    });
    pickFile.addEventListener("change", () => {
      deps.loadSampleBackup(true, pickFile.files?.[0]?.name ?? null);
    });
    const drop = h(
      "button",
      { type: "button", class: bk ? "drop has" : "drop", "data-key": "drop" },
      ...(bk
        ? [
            h("b", { class: "mono" }, bk.name),
            h("br"),
            `Taken 2026-11-28 from ${bk.from} · ${bk.content} · `,
            h(
              "span",
              { class: bk.same ? "badge b-ok" : "badge b-bad" },
              bk.same ? "Same node" : "Another node",
            ),
          ]
        : ["Drop a .embackup file here, or click to pick one"]),
    );
    drop.addEventListener("click", () => {
      pickFile.click();
    });
    drop.addEventListener("dragover", (e) => {
      e.preventDefault();
    });
    drop.addEventListener("drop", (e) => {
      e.preventDefault();
      deps.loadSampleBackup(true, e.dataTransfer?.files[0]?.name ?? null);
    });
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
    body.push(
      h(
        "p",
        { class: "lead" },
        "Put a backup back on the node it came from. A safety backup of the node as it is now is taken first.",
      ),
      drop,
      pickFile,
      h(
        "div",
        { class: "row sample" },
        "Sample files: ",
        sample("this node", true),
        sample("another node", false),
      ),
      bk
        ? h(
            "div",
            { class: "field" },
            h("span", { class: "lbl", id: "full-l" }, "What to restore"),
            h(
              "div",
              { class: "opts", role: "radiogroup", "aria-labelledby": "full-l" },
              radio("full", "1", bk.full, "Everything", "App and data, as backed up", () => {
                deps.update({ bk: { ...bk, full: true } });
              }),
              radio("full", "0", !bk.full, "Data only", "Keep the app running now", () => {
                deps.update({ bk: { ...bk, full: false } });
              }),
            ),
          )
        : null,
      bk && !bk.same
        ? h(
            "div",
            { class: "warn danger" },
            "This backup is from node ",
            h("span", { class: "mono" }, bk.from),
            ". Restoring it here gives two nodes the same identity. ",
            (() => {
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
                " I mean to clone this identity",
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
            h(
              "div",
              {},
              h("span", { class: "k", "aria-hidden": "true" }, "✓"),
              h("span", {}, `Board in backup matches: ${board.name}`),
            ),
          )
        : null,
    );
    goLabel = "Restore";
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
      h(
        "div",
        { class: "field" },
        h(
          "label",
          { for: "conf" },
          `Type the last 4 characters of the ${board.idKind} (`,
          h("span", { class: "mono" }, code),
          ") to confirm",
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
    const current = board.otafix === "current";
    body.push(
      h(
        "p",
        { class: "lead" },
        "Update the bootloader to OTAFIX 0.9.2. With it, a failed Bluetooth update falls back to the bootloader instead of leaving the node unreachable.",
      ),
      h(
        "dl",
        { class: "facts flush" },
        h("dt", {}, "Now"),
        h("dd", {}, board.bootloader),
        h("dt", {}, "New"),
        h("dd", {}, `OTAFIX 0.9.2, build for ${board.name}`),
      ),
    );
    if (current) {
      body.push(h("div", { class: "warn" }, "This node already runs OTAFIX 0.9.2. Nothing to do."));
    } else {
      body.push(
        h(
          "div",
          { class: "warn danger" },
          h("b", {}, "This wipes the node."),
          ` OTAFIX needs a full erase after the bootloader goes in: bonds, /lfs${hasExt ? " and the external flash" : ""} are all cleared. The flasher takes a backup first and will not start without it.`,
        ),
        h(
          "div",
          { class: "field" },
          checkbox(
            "blsave",
            s.blSave,
            "Also download the backup as a file",
            s.blSave
              ? "Saved encrypted with your passphrase, and its SHA-256 shown when done. Recommended: the copy in this tab is lost if the tab closes."
              : "The backup stays only in this browser tab, long enough to restore it. Close the tab and it is gone.",
            (c) => {
              deps.update({ blSave: c });
            },
          ),
        ),
        s.blSave && s.enc ? passphraseFields(deps, s, refreshGo) : null,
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
                  "From the backup taken in step 1",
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
          roleTiles("blfw", "blfw-l", board.roles, none ? "none" : (s.blFw ?? role), true, (r) => {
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
        verifyBox(
          board.otafixImage ?? "no OTAFIX package in this release",
          "Board-ID in the package matches this bootloader",
        ),
        h(
          "div",
          { class: "warn" },
          "Keep the node on USB power until this finishes. If power is lost while the bootloader is being written, the node needs an SWD probe to recover.",
        ),
      );
    }
    goLabel = none ? "Back up, update and wipe only" : "Back up, update and wipe";
  }

  go.className = goClass;
  go.textContent = goLabel;
  go.addEventListener("click", () => {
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
      { id: "tabpanel", role: "tabpanel", "aria-labelledby": `tab-${tab}` },
      h("h2", { id: "action-h" }, TAB_NAMES[tab]),
      h(
        "fieldset",
        { class: "plain", disabled: s.running },
        ...body,
        h(
          "div",
          { class: "row" },
          go,
          goText === null ? null : h("span", { class: "hint" }, goText),
        ),
      ),
    ),
  );
}
