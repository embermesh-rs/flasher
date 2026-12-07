// Device panel: the picker, what we know about the board, and the flash map.
import { fill, h } from "./dom";
import type { FlashMap } from "./flashmap";
import { boardTag, type Picker } from "./picker";
import type { UiBoard } from "./state";

export interface DevicePanelDeps {
  picker: Picker;
  map: FlashMap;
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
        h("h2", { id: "device-h", tabindex: "-1" }, board.name),
        h("div", { class: "lead tight" }, board.via),
      ),
    ),
    h("div", { class: "row mt-12" }, deps.picker.element, disconnect),
    h(
      "dl",
      { class: "facts" },
      h("dt", {}, board.idKind),
      h("dd", { class: "mono" }, board.deviceId),
      h("dt", {}, "Running"),
      h("dd", {}, board.firmware),
      h("dt", {}, "Bootloader"),
      h(
        "dd",
        {},
        board.bootloader,
        board.otafix === "stock" ? " " : null,
        board.otafix === "stock" ? h("span", { class: "badge b-warn" }, "Update suggested") : null,
      ),
      h("dt", {}, "Flash"),
      h(
        "dd",
        {},
        board.flash,
        tag === "" ? null : " ",
        tag === "" ? null : h("span", { class: "badge b-warn" }, tag),
      ),
    ),
    board.status === "dev"
      ? h(
          "div",
          { class: "warn mt-14" },
          "Development and test images only: not soak tested. Do not use on a node you rely on.",
        )
      : null,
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
