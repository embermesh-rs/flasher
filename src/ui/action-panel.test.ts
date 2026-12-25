import { afterEach, describe, expect, it, vi } from "vitest";
import { ManifestError } from "../catalog/manifest";
import { espBackupReason } from "../drivers/esp-board";
import { flush, installFakeDom, type FakeElement } from "../../test/ui/fake-dom";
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

function render(
  patch: Partial<UiState>,
  hasBackup = false,
  board: UiBoard = BOARD,
  over: Partial<ActionDeps> = {},
): FakeElement {
  installFakeDom({});
  const state = { ...initialState(BOARD.id), ...patch };
  const deps: ActionDeps = {
    getState: () => state,
    update: () => undefined,
    quiet: () => undefined,
    start: () => undefined,
    connected: () => true,
    flashMap: document.createElement("div"),
    hasBackup: () => hasBackup,
    demo: false,
    releaseTag: () => null,
    releaseLoading: () => false,
    untestedAcked: () => false,
    setUntestedAck: () => undefined,
    downloadVerified: () => Promise.resolve(),
    loadSampleBackup: () => undefined,
    chooseBackup: () => undefined,
    dropBackup: () => undefined,
    checkBackup: () => undefined,
    chooseLocal: () => undefined,
    copy: () => Promise.resolve(true),
    ...over,
  };
  const host = document.createElement("section") as unknown as FakeElement;
  renderActionPanel(host as unknown as HTMLElement, board, deps);
  return host;
}

function passwordInputs(host: FakeElement): FakeElement[] {
  return host.all().filter((e) => e.tagName === "INPUT" && e.attrs.get("class") === "secret");
}

describe("action panel", () => {
  it("offers 'new node' on Install when a backup would be required", () => {
    const host = render({ tab: "install" });
    expect(host.textContent).toContain("This is a new node: install without a backup");
    const box = host.all().find((e) => e.attrs.get("data-key") === "new-node");
    expect(box?.attrs.has("checked")).toBe(false);
    expect(render({ tab: "install" }, true).textContent).not.toContain("new node");
    expect(render({ tab: "restore" }).textContent).not.toContain("new node");
    expect(render({ tab: "erase" }).textContent).not.toContain("new node");
  });

  it("says on Install why this node needs a backup, until there is one", () => {
    const node = (app: "unmarked" | "none"): UiBoard => ({
      ...BOARD,
      id: "heltec-v3",
      chip: "ESP32-S3",
      firmware: "EmberMesh",
      mustBackUp: espBackupReason({
        board: "heltec-v3",
        espNode: {
          layout: "ours",
          layoutOf: [],
          app: { kind: app },
          gate: "needs-backup",
          implausible: false,
        },
      }),
    });
    const text = (b: UiBoard, has = false): string =>
      render({ tab: "install" }, has, b).textContent;
    expect(text(node("unmarked"))).toContain("does not say it is for the Heltec WiFi LoRa 32 V3");
    expect(text(node("none"))).toContain("no app in the slot it starts");
    expect(text(node("none"))).toContain("Take a backup on the Back up tab first");
    expect(text(node("none"))).not.toContain("This is a new node");
    expect(text(node("none"), true)).not.toContain("no app in the slot");
    expect(text({ ...BOARD, mustBackUp: null })).not.toContain("an install needs one here");
  });

  it("says an ESP32-S3 backup can hold WiFi and MQTT passwords", () => {
    const esp: UiBoard = { ...BOARD, id: "xiao-esp32s3", chip: "ESP32-S3" };
    expect(render({ tab: "backup" }, false, esp).textContent).toContain("WiFi and MQTT passwords");
    expect(render({ tab: "backup" }).textContent).not.toContain("WiFi");
  });

  it("on a node with no firmware, leaves the box unticked", () => {
    const blank = { ...BOARD, firmware: "Nothing installed (blank)" };
    const host = render({ tab: "install" }, false, blank);
    expect(host.textContent).toContain("This is a new node: install without a backup");
    const box = host.all().find((e) => e.attrs.get("data-key") === "new-node");
    expect(box?.attrs.has("checked")).toBe(false);
  });

  it("names the released roles it cannot install, as text, and where to download them", () => {
    const board: UiBoard = { ...BOARD, roles: ["companion"], notOffered: ["sensor", "<b>x</b>"] };
    const at = (b: UiBoard, patch: Partial<UiState> = {}): FakeElement | null =>
      render({ tab: "install", ...patch }, false, b, {
        releaseTag: () => "v1.19.0.1",
      }).querySelector('[data-key="not-offered"]');
    const line = at(board);
    expect(line?.textContent).toContain("cannot install yet: Sensor, <b>x</b>.");
    expect(line?.textContent).toContain('under "Download the firmware"');
    expect(at({ ...board, notOffered: [] })).toBeNull();
    expect(at(board, { src: "local" })).toBeNull();
    expect(at(BOARD)).toBeNull();
  });

  it("says Install with the role's name on the button", () => {
    const board: UiBoard = { ...BOARD, roles: ["companion", "room-server"] };
    const go = render({ tab: "install", role: "room-server" }, false, board).querySelector(
      '[data-key="go"]',
    );
    expect(go?.textContent).toBe("Install room server");
  });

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

  it("gives a T1000-E its button sequence for a node that will not start", () => {
    const t1000e = { ...BOARD, id: "seeed-t1000e", name: "Seeed T1000-E" };
    const text = render({ tab: "restore" }, false, t1000e).textContent;
    expect(text).toContain(
      "If the node does not start: press and hold the T1000-E's button, then quickly connect",
    );
    expect(text).not.toContain("reset button");
    expect(render({ tab: "restore" }).textContent).toContain("double-tap its reset button");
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
      // type=password makes Chrome offer to save it; the text is masked by CSS instead.
      expect(input.attrs.get("type")).toBe("text");
      expect(input.attrs.get("autocomplete")).toBe("off");
      expect(input.attrs.get("autocapitalize")).toBe("off");
      expect(input.attrs.get("spellcheck")).toBe("false");
    }
    expect(host.all().some((e) => e.tagName === "FORM")).toBe(false);
    expect(host.all().some((e) => e.attrs.get("type") === "password")).toBe(false);
  });

  it("does the same for the passphrase that opens a backup", () => {
    const host = render({
      tab: "restore",
      bk: { name: "b.embackup", from: "x", same: true, full: false, content: "", encrypted: true },
    });
    const [input] = passwordInputs(host);
    expect(input?.attrs.get("type")).toBe("text");
    expect(input?.attrs.get("autocomplete")).toBe("off");
    expect(host.all().some((e) => e.tagName === "FORM")).toBe(false);
  });

  describe("wipe UF2 download", () => {
    const WIPE_BOARD: UiBoard = {
      ...BOARD,
      chip: "nRF52840",
      otafix: "stock",
      tabs: ["install", "bootloader"],
      wipeUf2: "tools/xiao_nrf52840_WIPE-identity-and-contacts.uf2",
    };
    const wipeButton = (host: FakeElement): FakeElement | undefined =>
      host.all().find((e) => e.attrs.get("data-key") === "wipe-uf2");

    it("is a button that downloads through the verified path, not a link to /firmware", () => {
      const calls: string[][] = [];
      const host = render({ tab: "bootloader" }, false, WIPE_BOARD, {
        releaseTag: () => "v1.0.0.1",
        downloadVerified: (path, name) => {
          calls.push([path, name]);
          return Promise.resolve();
        },
      });
      const b = wipeButton(host);
      expect(b?.tagName).toBe("BUTTON");
      expect(b?.textContent).toBe("Download xiao_nrf52840_WIPE-identity-and-contacts.uf2");
      expect(host.all().some((e) => e.tagName === "A" && e.attrs.has("href"))).toBe(false);
      b?.click();
      expect(calls).toEqual([
        [
          "tools/xiao_nrf52840_WIPE-identity-and-contacts.uf2",
          "xiao_nrf52840_WIPE-identity-and-contacts.uf2",
        ],
      ]);
    });

    it("shows why nothing was saved when the file does not verify, and can be tried again", async () => {
      const host = render({ tab: "bootloader" }, false, WIPE_BOARD, {
        releaseTag: () => "v1.0.0.1",
        downloadVerified: () =>
          Promise.reject(new ManifestError("E_FILE_HASH", "x does not match its SHA-256")),
      });
      const b = wipeButton(host);
      b?.click();
      expect(b?.attrs.get("aria-disabled")).toBe("true");
      await flush();
      expect(b?.attrs.has("aria-disabled")).toBe(false);
      expect(host.textContent).toContain(
        "Not saved (xiao_nrf52840_WIPE-identity-and-contacts.uf2):",
      );
      expect(host.textContent).toContain("does not match its SHA-256");
    });
  });

  describe("firmware download on Install", () => {
    const esp: UiBoard = {
      ...BOARD,
      id: "xiao-esp32s3",
      chip: "ESP32-S3",
      roles: ["companion", "repeater"],
      downloads: [
        { role: "companion", files: [{ kind: "esp-ota", path: "x_companion.ota" }] },
        { role: "repeater", files: [{ kind: "esp-ota", path: "x_repeater.ota" }] },
        { role: "sensor", files: [{ kind: "esp-merged", path: "x_sensor-merged.bin" }] },
      ],
    };
    const fold = (host: FakeElement): string =>
      host.querySelector('[data-fold="fold-download"]')?.textContent ?? "";

    it("has the chosen role's files and those of roles that cannot be chosen", () => {
      const host = render({ tab: "install", role: "repeater" }, false, esp, {
        releaseTag: () => "v1.0.0.1",
      });
      expect(fold(host)).toContain("From release v1.0.0.1.");
      expect(host.querySelector('[data-key="dl-x_repeater.ota"]')).not.toBeNull();
      expect(host.querySelector('[data-key="dl-x_sensor-merged.bin"]')).not.toBeNull();
      expect(host.querySelector('[data-key="dl-x_companion.ota"]')).toBeNull();
    });

    it("is not there without a release, without files, or on another tab", () => {
      expect(fold(render({ tab: "install" }, false, esp))).toBe("");
      const tag = { releaseTag: () => "v1.0.0.1" };
      expect(fold(render({ tab: "install" }, false, { ...esp, downloads: [] }, tag))).toBe("");
      expect(fold(render({ tab: "backup" }, false, esp, tag))).toBe("");
    });
  });

  describe("untested board install", () => {
    const UNTESTED: UiBoard = { ...BOARD, status: "untested", roles: ["companion"] };
    const byKey = (host: FakeElement, key: string): FakeElement | undefined =>
      host.all().find((e) => e.attrs.get("data-key") === key);
    const ids = (host: FakeElement, id: string): FakeElement | undefined =>
      host.all().find((e) => e.attrs.get("id") === id);

    it("shows a real checkbox with a visible label and helper, and an aria-disabled Install", () => {
      const host = render({ tab: "install" }, true, UNTESTED);
      const box = byKey(host, "untested-ack");
      expect(box?.tagName).toBe("INPUT");
      expect(box?.attrs.get("type")).toBe("checkbox");
      expect(box?.attrs.has("checked")).toBe(false);
      expect(host.byText("LABEL", "I understand this may have bugs.")?.attrs.get("for")).toBe(
        "untested-ack",
      );
      expect(host.textContent).toContain("You can still back up and restore this node as usual.");
      const go = byKey(host, "go");
      expect(go?.attrs.get("aria-disabled")).toBe("true");
      // Still focusable: aria-disabled, not disabled.
      expect(go?.disabled).toBe(false);
      expect(go?.attrs.get("aria-describedby")).toContain("ack-why");
      expect(ids(host, "ack-why")?.textContent).toBe("Tick the box above to install");
    });

    it("activating Install unticked starts nothing, moves focus to the box and announces why", () => {
      vi.useFakeTimers();
      try {
        let started = 0;
        const host = render({ tab: "install" }, true, UNTESTED, {
          start: () => {
            started++;
          },
        });
        byKey(host, "go")?.click();
        expect(started).toBe(0);
        expect((document as unknown as { activeElement: FakeElement }).activeElement).toBe(
          byKey(host, "untested-ack"),
        );
        const live = ids(host, "ack-live");
        expect(live?.attrs.get("role")).toBe("status");
        vi.advanceTimersByTime(100);
        expect(live?.textContent).toBe("Tick the box above to install");
      } finally {
        vi.useRealTimers();
      }
    });

    it("ticking remembers the acknowledgement for that board", () => {
      const calls: [string, boolean][] = [];
      const host = render({ tab: "install" }, true, UNTESTED, {
        setUntestedAck: (id, on) => {
          calls.push([id, on]);
        },
      });
      const box = byKey(host, "untested-ack");
      (box as unknown as { checked: boolean }).checked = true;
      box?.dispatch("change");
      expect(calls).toEqual([[UNTESTED.id, true]]);
    });

    it("Clear moves focus to the acknowledgement box", () => {
      const host = render({ tab: "install" }, true, UNTESTED, { untestedAcked: () => true });
      byKey(host, "untested-ack-clear")?.click();
      expect((document as unknown as { activeElement: FakeElement }).activeElement).toBe(
        byKey(host, "untested-ack"),
      );
    });

    it("with the acknowledgement stored: pre-ticked, Install live, and a Clear button", () => {
      const calls: [string, boolean][] = [];
      let started = 0;
      const host = render({ tab: "install" }, true, UNTESTED, {
        untestedAcked: () => true,
        setUntestedAck: (id, on) => {
          calls.push([id, on]);
        },
        start: () => {
          started++;
        },
      });
      expect(byKey(host, "untested-ack")?.attrs.has("checked")).toBe(true);
      expect(host.textContent).toContain(
        `You acknowledged this for ${UNTESTED.name} on this browser`,
      );
      const go = byKey(host, "go");
      expect(go?.attrs.has("aria-disabled")).toBe(false);
      expect(ids(host, "ack-why")).toBeUndefined();
      go?.click();
      expect(started).toBe(1);
      byKey(host, "untested-ack-clear")?.click();
      expect(calls).toEqual([[UNTESTED.id, false]]);
    });

    it("asks nothing of a tested board or a local file", () => {
      expect(byKey(render({ tab: "install" }, true, BOARD), "untested-ack")).toBeUndefined();
      expect(
        byKey(render({ tab: "install", src: "local" }, true, UNTESTED), "untested-ack"),
      ).toBeUndefined();
    });

    it("never gates backup or restore", () => {
      for (const tab of ["backup", "restore"] as const) {
        const host = render({ tab }, true, UNTESTED);
        expect(byKey(host, "untested-ack")).toBeUndefined();
        expect(byKey(host, "go")?.attrs.has("aria-disabled")).toBe(false);
      }
    });
  });
});

describe("folded detail beside the options", () => {
  const find = (host: FakeElement, key: string): FakeElement | null =>
    host.querySelector(`[data-key="${key}"]`);

  it("offers a file of your own in a folded section, and the way back to the release", () => {
    const patches: Partial<UiState>[] = [];
    const over = { update: (p: Partial<UiState>) => void patches.push(p) };
    const release = render({ tab: "install" }, false, BOARD, over);
    expect(release.textContent).toContain("Install a file from my computer instead");
    expect(find(release, "choose-local")).toBeNull();
    find(release, "src-local")?.click();
    const local = render({ tab: "install", src: "local" }, false, BOARD, over);
    expect(find(local, "choose-local")).not.toBeNull();
    find(local, "src-release")?.click();
    expect(patches).toEqual([{ src: "local" }, { src: "release" }]);
  });

  it("shows the file as Unverified with the risk unticked, and Install off", () => {
    const local = { name: "my.bin", bytes: new Uint8Array(16) };
    const host = render({ tab: "install", src: "local", local }, true);
    expect(host.textContent).toContain("Unverified");
    expect(host.textContent).toContain("Nobody has checked it.");
    expect(find(host, "local-ack")?.attrs.has("checked")).toBe(false);
    expect(find(host, "go")?.disabled).toBe(true);
  });

  it("has the flash map folded on every tab", () => {
    for (const tab of ["install", "backup", "restore", "erase"] as const) {
      expect(find(render({ tab }), "fold-map")?.tagName, tab).toBe("DETAILS");
    }
  });

  it("gives Restore a real button to choose a backup file", () => {
    const host = render({ tab: "restore" });
    expect(find(host, "drop")?.tagName).toBe("BUTTON");
    expect(find(host, "drop")?.textContent).toBe("Choose a .embackup file…");
    expect(find(host, "sample-same")).toBeNull();
  });
});
