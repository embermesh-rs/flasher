import { afterEach, describe, expect, it, vi } from "vitest";
import { installFakeDom, type FakeElement } from "../../test/ui/fake-dom";
import { renderActionPanel, type ActionDeps } from "./action-panel";
import { initialState, type UiBoard, type UiState } from "./state";

afterEach(() => {
  vi.unstubAllGlobals();
});

const BOARD: UiBoard = {
  id: "rak3401-1w",
  name: "RAK3401 + RAK13302 1 W",
  maker: "RAKwireless",
  chip: "nRF52840",
  status: "ok",
  via: "Web Serial",
  idKind: "Device ID",
  deviceId: "",
  firmware: "Other firmware",
  bootloader: "",
  flash: "1 MiB",
  otafix: "na",
  regions: [],
  ext: null,
  tabs: ["install", "backup", "restore", "erase"],
  roles: [],
  defaultRole: "companion",
  images: {},
  otafixImage: null,
};

function render(patch: Partial<UiState>): FakeElement {
  installFakeDom({});
  const state = { ...initialState(BOARD.id), ...patch };
  const deps: ActionDeps = {
    getState: () => state,
    update: () => undefined,
    quiet: () => undefined,
    start: () => undefined,
    connected: () => true,
    demo: false,
    releaseTag: () => null,
    loadSampleBackup: () => undefined,
    chooseBackup: () => undefined,
    dropBackup: () => undefined,
    checkBackup: () => undefined,
    chooseLocal: () => undefined,
    copy: () => Promise.resolve(true),
  };
  const host = document.createElement("section") as unknown as FakeElement;
  renderActionPanel(host as unknown as HTMLElement, BOARD, deps);
  return host;
}

function passwordInputs(host: FakeElement): FakeElement[] {
  return host.all().filter((e) => e.tagName === "INPUT" && e.attrs.get("type") === "password");
}

describe("action panel", () => {
  it("says up front that installing your own file needs a backup of this node", () => {
    const host = render({ tab: "install", src: "local" });
    expect(host.textContent).toContain(
      "Installing your own file needs a backup of this node first; take one on the Back up tab.",
    );
    expect(render({ tab: "install", src: "release" }).textContent).not.toContain(
      "Installing your own file",
    );
  });

  it("keeps password managers from offering to save the backup passphrase", () => {
    const host = render({ tab: "backup", enc: true });
    const inputs = passwordInputs(host);
    expect(inputs).toHaveLength(2);
    for (const input of inputs) {
      expect(input.attrs.get("autocomplete")).toBe("off");
      // In a form of their own, with no other text field to take for a username.
      const form = input.parent?.parent;
      expect(form?.tagName).toBe("FORM");
      expect(form?.attrs.get("autocomplete")).toBe("off");
      const fields = form?.all().filter((e) => e.tagName === "INPUT") ?? [];
      expect(fields.every((e) => e.attrs.get("type") === "password")).toBe(true);
    }
  });

  it("does the same for the passphrase that opens a backup", () => {
    const host = render({
      tab: "restore",
      bk: { name: "b.embackup", from: "x", same: true, full: false, content: "", encrypted: true },
    });
    const [input] = passwordInputs(host);
    expect(input?.attrs.get("autocomplete")).toBe("off");
    expect(input?.parent?.parent?.tagName).toBe("FORM");
  });
});
