// Saving files of the loaded release to the user's computer. No node is needed, and every file is
// checked against the signed manifest before it is saved.
import type { ActionDeps } from "./action-panel";
import { h } from "./dom";
import { describeError } from "./errors";
import { roleName, type FileDownload, type FirmwareKind, type UiBoard } from "./state";

type Deps = Pick<ActionDeps, "getState" | "downloadVerified">;

/** What each kind of firmware file is called on its button, and what it is for. */
const KINDS: Record<FirmwareKind, { label: string; use: string }> = {
  "nrf-uf2": {
    label: "USB drive file (.uf2)",
    use: "Copy it to the node's bootloader drive. A node that runs EmberMesh keeps its identity and contacts. Coming from other firmware, back up first and read the flashing guide: it may need the wipe file once.",
  },
  "nrf-dfu": {
    label: "Bluetooth or serial update (.zip)",
    use: "An update package for the bootloader, sent over Bluetooth with a phone DFU app or over serial with adafruit-nrfutil. Do not copy it to the drive.",
  },
  "esp-ota": {
    label: "Update (.ota)",
    use: "A signed update over WiFi (on a T-Deck also over Bluetooth) for a node that already runs EmberMesh. The node keeps its data.",
  },
  "esp-merged": {
    label: "Full image, erases (.bin)",
    use: "An image of the whole flash, written at address 0 with esptool. For a blank board, or to start over.",
  },
  "nrf54-hex": {
    label: "Firmware (.hex)",
    use: "Flash it with a debug probe. Do not erase the whole chip first: that also erases identity and contacts.",
  },
};

/** A release file's plain name, without the manifest's folder. */
export function fileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/**
 * The button that saves one file of the release, and the line under it, which says how it went.
 * What is going on is kept in the state per file, so a rebuilt panel shows it. The state's map is a
 * new one for another board or release: a late answer then shows nowhere.
 */
export function fileDownload(
  deps: Deps,
  file: { path: string; key: string; text: string; label?: string; describedBy?: string },
): { button: HTMLButtonElement; status: HTMLElement } {
  const { downloads } = deps.getState();
  const name = fileName(file.path);
  const button = h(
    "button",
    {
      type: "button",
      class: "btn small",
      "data-key": file.key,
      "aria-label": file.label,
      "aria-describedby": file.describedBy,
    },
    file.text,
  );
  const status = h("p", { class: "hint dl-status", role: "status" });
  /** Show this download on this button, now and when its answer comes. */
  const bind = (d: FileDownload): void => {
    d.show = () => {
      status.textContent = d.note;
      // aria-disabled, not disabled: the focus stays on the button while the file is checked.
      if (d.busy) button.setAttribute("aria-disabled", "true");
      else button.removeAttribute("aria-disabled");
    };
    d.show();
  };
  const known = downloads.get(file.path);
  if (known !== undefined) bind(known);
  button.addEventListener("click", () => {
    if (downloads.get(file.path)?.busy === true) return;
    const d: FileDownload = {
      busy: true,
      note: `Checking ${name} against the signed release…`,
      show: () => undefined,
    };
    downloads.set(file.path, d);
    bind(d);
    const done = (note: string): void => {
      d.busy = false;
      d.note = note;
      d.show();
    };
    deps
      .downloadVerified(file.path, name)
      .then(() => {
        done(`Checked ${name}. Look for it in your browser's downloads.`);
      })
      .catch((e: unknown) => {
        done(`Not saved (${name}): ${describeError(e).text}`);
      });
  });
  return { button, status };
}

/** The id of the warning that the whole-flash image erases the node. */
const ERASE_WARN_ID = "dl-erase";

/**
 * The firmware files of a board in the loaded release: what each kind of file is for, then a row per
 * role (those `wanted`). Null when there is none.
 */
export function firmwareFiles(
  board: UiBoard,
  tag: string | null,
  deps: Deps,
  wanted: (role: string) => boolean = () => true,
): HTMLElement | null {
  const rows = (board.downloads ?? []).filter((r) => wanted(r.role));
  if (tag === null || rows.length === 0) return null;
  const kinds = [...new Set(rows.flatMap((r) => r.files.map((f) => f.kind)))];
  return h(
    "div",
    { class: "dl" },
    h(
      "p",
      { class: "hint" },
      `From release ${tag}. Each file is checked against the signed release before it is saved. Flash only a file named for your board.`,
    ),
    kinds.includes("esp-merged")
      ? h(
          "div",
          { class: "warn danger", id: ERASE_WARN_ID },
          h("b", {}, "The full image (-merged.bin) erases the node."),
          " Writing it at address 0 overwrites the whole flash: identity, contacts, channels, settings, saved WiFi passwords and Bluetooth pairings. Back up first.",
        )
      : null,
    h(
      "dl",
      { class: "dl-kinds" },
      ...kinds.flatMap((k) => [h("dt", {}, KINDS[k].label), h("dd", {}, KINDS[k].use)]),
    ),
    h(
      "ul",
      { class: "dl-roles" },
      ...rows.map((r) => {
        const files = r.files.map((f) => {
          const { label } = KINDS[f.kind];
          const name = fileName(f.path);
          return fileDownload(deps, {
            path: f.path,
            key: `dl-${name}`,
            text: label,
            // Starts with the visible text, then names the role and the file.
            label: `${label} for ${roleName(r.role)}: ${name}`,
            describedBy: f.kind === "esp-merged" ? ERASE_WARN_ID : undefined,
          });
        });
        return h(
          "li",
          {},
          h("span", { class: "lbl tight" }, roleName(r.role)),
          h("div", { class: "row" }, ...files.map((f) => f.button)),
          ...files.map((f) => f.status),
        );
      }),
    ),
  );
}
