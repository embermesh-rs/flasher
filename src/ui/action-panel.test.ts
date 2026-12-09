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

function render(patch: Partial<UiState>, hasBackup = false): FakeElement {
  installFakeDom({});
  const state = { ...initialState(BOARD.id), ...patch };
  const deps: ActionDeps = {
    getState: () => state,
    update: () => undefined,
    quiet: () => undefined,
    start: () => undefined,
    connected: () => true,
    hasBackup: () => hasBackup,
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

  it("drops the needs-a-backup notes once the session holds a backup of this node", () => {
    const need = "needs a backup of this node first";
    expect(render({ tab: "install", src: "local" }, false).textContent).toContain(need);
    expect(render({ tab: "install", src: "local" }, true).textContent).not.toContain(need);
    const fresh = { tab: "install" as const, keep: false };
    expect(render(fresh, false).textContent).toContain("Needs a backup first");
    expect(render(fresh, false).textContent).toContain("A backup from this session is required");
    expect(render(fresh, true).textContent).not.toContain("Needs a backup first");
    expect(render(fresh, true).textContent).not.toContain("is required");
  });

  it("asks for Everything or Data only on an nRF52 restore when the backup holds an app", () => {
    const bk = {
      name: "b.embackup",
      from: "x",
      same: true,
      full: true,
      hasApp: true,
      content: "app, lfs",
      parsed: { unencrypted: false, warning: null },
    };
    const withApp = render({ tab: "restore", bk }).textContent;
    expect(withApp).toContain("Everything");
    expect(withApp).toContain("App and data, as backed up");
    expect(withApp).toContain("Keep the node's app");
    expect(withApp).not.toContain("The app stays as it is on the node");
    const without = render({ tab: "restore", bk: { ...bk, hasApp: false } }).textContent;
    expect(without).not.toContain("Everything");
    expect(without).toContain("The app stays as it is on the node");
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
