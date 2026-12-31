import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeDocument, installFakeDom, type FakeElement } from "../../test/ui/fake-dom";
import { GDFU_RISK_TEXT } from "../drivers/nrf52/hints";
import { renderOther, runsText, type OtherDeps } from "./other-panel";
import { initialState, type OtherDone, type UiBoard, type UiState } from "./state";

afterEach(() => {
  vi.unstubAllGlobals();
});

const ESP: UiBoard = {
  id: "esp",
  name: "Some S3",
  maker: "x",
  chip: "ESP32-S3",
  status: "ok",
  via: "",
  idKind: "MAC",
  deviceId: "AA",
  firmware: "",
  bootloader: "",
  flash: "",
  otafix: "na",
  regions: [],
  ext: null,
  tabs: [],
  roles: [],
  defaultRole: "companion",
  images: {},
  otafixImage: null,
};
const PIN = {
  name: "GDFU",
  version: "1",
  boardId: "B",
  softdevice: "",
  upstreamUrl: "",
  upstreamSha256: "",
  band: "915",
} as const;
const NRF: UiBoard = {
  ...ESP,
  id: "nrf",
  name: "Some nRF",
  chip: "nRF52840",
  otafixPin: PIN,
  gdfu: {
    packages: { "915": { path: "g", pin: PIN } },
    tested: false,
    installed: false,
    finish: false,
  },
};
const FILE = { name: "<b>x</b>.bin", bytes: new Uint8Array(1) };
const SEALED = {
  boardId: "esp",
  deviceId: "AA",
  unverified: false,
  wrote: true,
  name: "first.embackup",
  bytes: new Uint8Array(1),
  savedSha256: Promise.resolve("00"),
  passphrase: "p",
  hasApp: true,
};
const done = (over: Partial<OtherDone> = {}): OtherDone => ({
  file: "f.bin",
  backup: null,
  boot: null,
  back: "no",
  ...over,
});

function render(
  board: UiBoard | null,
  patch: Partial<UiState> = {},
  over: Partial<OtherDeps> = {},
  connected = true,
): { host: FakeElement; key: (k: string) => FakeElement; patches: Partial<UiState>[] } {
  installFakeDom({});
  vi.stubGlobal("HTMLInputElement", FakeDocument);
  const state = { ...initialState(board?.id ?? null), ...patch };
  const patches: Partial<UiState>[] = [];
  const host = document.createElement("section");
  const no = (): void => undefined;
  renderOther(host, board, {
    getState: () => state,
    update: (p) => void patches.push(p),
    quiet: (p) => void Object.assign(state, p),
    boards: [ESP, NRF],
    connection: {
      status: connected ? "connected" : "disconnected",
      error: null,
      note: null,
      facts: [],
      stale: false,
      simulated: false,
    },
    runs: "Runs MeshCore now.",
    locked: false,
    releaseTag: "v1",
    releaseLoading: false,
    held: false,
    chooseBoard: no,
    connect: no,
    disconnect: no,
    chooseFile: no,
    dropFile: no,
    start: no,
    putBack: no,
    ...over,
  });
  const fake = host as unknown as FakeElement;
  return {
    host: fake,
    patches,
    key: (k) => {
      const e = fake.querySelector(`[data-key="${k}"]`);
      if (e === null) throw new Error(`no ${k}`);
      return e;
    },
  };
}
const ready = {
  local: FILE,
  fileCheck: { ok: true, kind: "full", namesBoard: false, text: "Fits." },
  pw1: "0123456789",
  pw2: "0123456789",
} as const;

describe("before connecting", () => {
  it("lists the catalog's boards and which file each chip takes", () => {
    const chosen: string[] = [];
    const { host, key } = render(null, {}, { chooseBoard: (id) => chosen.push(id) }, false);
    expect(host.textContent).toContain("Some S3");
    expect(host.textContent).toContain("nRF52840 (Some nRF)");
    expect(host.textContent).not.toContain("nRF54L15");
    const label = host.all().find((e) => e.attrs.get("for") === "other-board");
    expect(label?.textContent).toBe("Which board is it?");
    key("other-board").value = "nrf";
    key("other-board").dispatch("change");
    expect(chosen).toEqual(["nrf"]);
  });

  it("shows the board's notes and the untested warning, and no downloads", () => {
    const b: UiBoard = { ...ESP, status: "untested", notes: ["Antenna first."] };
    const { host, key } = render(b, {}, {}, false);
    expect(host.textContent).toContain("Antenna first.");
    expect(host.textContent).toContain("Untested board.");
    expect(host.querySelector('[data-key="fold-download"]')).toBeNull();
    expect(key("connect").textContent).toBe("Connect");
    expect(render(b).host.textContent).toContain("Untested board.");
  });
});

describe("a screen EmberMesh does not drive", () => {
  it("is not spoken of: the other firmware may drive it", () => {
    const b: UiBoard = { ...ESP, notes: ["Antenna first."], screen: "The screen stays dark." };
    const { host } = render(b, {}, {}, false);
    expect(host.textContent).toContain("Antenna first.");
    expect(host.textContent).not.toContain("screen stays dark");
    const only = render({ ...ESP, screen: "The screen stays dark." }, {}, {}, false).host;
    expect(only.textContent).not.toContain("Before you connect");
    expect(only.textContent).not.toContain("screen stays dark");
  });
});

describe("the form", () => {
  it("says why the button is off, and starts nothing", () => {
    const start = vi.fn();
    const { host, key } = render(ESP, {}, { start });
    expect(key("other-go").attrs.get("aria-disabled")).toBe("true");
    expect(key("other-go").attrs.get("aria-describedby")).toBe("other-plan");
    const plan = host.all().find((e) => e.attrs.get("id") === "other-plan");
    expect(plan?.textContent).toBe("Choose a firmware file.");
    key("other-go").click();
    expect(start).not.toHaveBeenCalled();
  });

  it("turns on while the passphrase is typed, without a rebuild", () => {
    const start = vi.fn();
    const { key } = render(ESP, { ...ready, pw2: "" }, { start });
    expect(key("other-go").attrs.get("aria-disabled")).toBe("true");
    key("pw2").value = ready.pw2;
    key("pw2").dispatch("input");
    expect(key("other-go").attrs.has("aria-disabled")).toBe(false);
    expect(key("other-go").textContent).toBe("Back up and flash");
    key("other-go").click();
    expect(start).toHaveBeenCalledOnce();
  });

  it("shows the file's name as text, with what its check says", () => {
    const { host, key } = render(ESP, ready);
    expect(host.textContent).toContain("<b>x</b>.bin");
    expect(host.textContent).toContain("Fits.");
    expect(key("other-file").textContent).toBe("Change");
  });

  it("takes a file dropped anywhere on the box, but not during a run", () => {
    const dropFile = vi.fn();
    const file = { name: "dropped.uf2" };
    const drop = (running: boolean): void => {
      const { host } = render(NRF, { running }, { dropFile });
      const box = host.querySelector(".other-drop");
      for (const fn of box?.listeners.get("drop") ?? []) {
        fn({ preventDefault: () => undefined, dataTransfer: { files: [file] } } as never);
      }
    };
    drop(true);
    expect(dropFile).not.toHaveBeenCalled();
    drop(false);
    expect(dropFile).toHaveBeenCalledExactlyOnceWith(file);
  });

  it("has nothing to choose on ESP32-S3, and keeps the bootloader by default on nRF52840", () => {
    expect(render(ESP).host.textContent).toContain("bootloader from the full image");
    const { key, patches } = render(NRF);
    expect(key("other-boot-keep").attrs.has("checked")).toBe(true);
    expect(key("other-boot-otafix").attrs.has("checked")).toBe(false);
    key("other-boot-gdfu").dispatch("change");
    expect(patches).toEqual([{ bootChoice: "gdfu" }]);
  });

  it("GDFU has its risk, its band and, on a board where it is untested, its tick", () => {
    const { host, key } = render(NRF, { ...ready, bootChoice: "gdfu" });
    expect(host.textContent).toContain(GDFU_RISK_TEXT);
    expect(key("band-915").attrs.has("checked")).toBe(false);
    expect(key("bl-ack").attrs.has("checked")).toBe(false);
    const g = NRF.gdfu;
    const tested = render(
      { ...NRF, gdfu: g ? { ...g, tested: true } : null },
      { bootChoice: "gdfu" },
    );
    expect(tested.host.querySelector('[data-key="bl-ack"]')).toBeNull();
    const otafix = render(NRF, { bootChoice: "otafix" }).host.textContent;
    expect(otafix).toContain("erases the whole node");
    expect(otafix).not.toContain(GDFU_RISK_TEXT);
  });

  it("offers to finish a stopped bootloader update in place of the choice", () => {
    const { host } = render({ ...NRF, lockedBoot: "otafix" }, ready);
    expect(host.textContent).toContain("2. Finish the bootloader update");
    expect(host.querySelector('[data-key="other-boot-keep"]')).toBeNull();
  });

  it("offers the backup in the tab only when there is one", () => {
    expect(render(ESP).host.querySelector('[data-key="other-tab-backup"]')).toBeNull();
    const { key, patches } = render(ESP, {}, { held: true });
    key("other-tab-backup").click();
    expect(patches).toEqual([{ useTabBackup: true }]);
    const used = render(ESP, { ...ready, useTabBackup: true, pw1: "", pw2: "" }, { held: true });
    expect(used.host.querySelector('[data-key="pw1"]')).toBeNull();
    expect(used.key("other-go").textContent).toBe("Flash");
  });

  it("after a stopped full image, says which backup is the good one", () => {
    const { host } = render(ESP, { ...ready, sealed: SEALED, tableChanged: "AA" }, { held: true });
    expect(host.textContent).toContain("Keep first.embackup: it is your good backup.");
    expect(host.querySelector('[data-key="other-tab-backup"]')).toBeNull();
    const nrf = render(NRF, { ...ready, sealed: { ...SEALED, boardId: "nrf" } }, { held: true });
    expect(nrf.key("other-tab-backup").textContent).toBe("Use the backup in this tab");
    const unwritten = render(ESP, { ...ready, sealed: { ...SEALED, wrote: false } });
    expect(unwritten.host.textContent).not.toContain("Keep first.embackup");
  });
});

describe("after a run that stopped part way", () => {
  it("offers the way back on the form", () => {
    const putBack = vi.fn();
    const { host, key } = render(ESP, { ...ready, sealed: SEALED }, { putBack });
    expect(host.textContent).toContain("It had begun to change the node.");
    expect(host.textContent).toContain("first.embackup brings back the old firmware");
    key("other-back").click();
    expect(putBack).toHaveBeenCalledOnce();
    expect(key("other-go").textContent).toBe("Back up and flash");
  });

  it("promises nothing whole from an unverified backup, and needs the release's tool", () => {
    const putBack = vi.fn();
    const sealed = { ...SEALED, boardId: "nrf", unverified: true };
    const { host, key } = render(NRF, { ...ready, sealed }, { putBack, releaseTag: null });
    expect(host.textContent).toContain("so a part may be missing");
    expect(key("other-back").attrs.get("aria-disabled")).toBe("true");
    key("other-back").click();
    expect(putBack).not.toHaveBeenCalled();
  });

  it("does not offer it when nothing was written or an update is to be finished", () => {
    const unwritten = render(ESP, { ...ready, sealed: { ...SEALED, wrote: false } });
    const paused = render(
      { ...NRF, lockedBoot: "otafix" },
      { ...ready, sealed: { ...SEALED, boardId: "nrf" } },
    );
    for (const { host } of [unwritten, paused]) {
      expect(host.querySelector('[data-key="other-back"]')).toBeNull();
    }
  });
});

describe("the backup section", () => {
  it("says that a tool replaces the app only where one does", () => {
    const esp = render(ESP).host.textContent;
    expect(esp).toContain("saves a backup file before it writes anything");
    const nrf = render(NRF).host.textContent;
    expect(nrf).toContain("A small tool runs in place of the app");
    expect(nrf).toContain("the new firmware is not installed, until the file is saved");
    expect(nrf).not.toContain("before it writes anything");
  });

  it("to finish an update, goes by the backup that the update saved", () => {
    const b: UiBoard = { ...NRF, lockedBoot: "otafix" };
    const { host } = render(b, ready, { held: true });
    expect(host.textContent).toContain("This run uses the backup you saved.");
    expect(host.textContent).toContain("Uses the backup you saved, erases the node");
    expect(render(b, ready).host.textContent).toContain("saves a backup file first");
  });
});

describe("when it is done", () => {
  it("claims a read-back only where there was one", () => {
    const text = (b: UiBoard): string => render(b, { otherDone: done() }).host.textContent;
    expect(text(ESP)).toContain("read back and checked");
    expect(text(NRF)).not.toContain("read back");
    expect(text(NRF)).toContain("sent to the bootloader, which accepted it");
  });

  it("offers the way back from the first backup", () => {
    const putBack = vi.fn();
    const { host, key } = render(ESP, { otherDone: done(), sealed: SEALED }, { putBack });
    expect(host.textContent).toContain("first.embackup, saved");
    key("other-back").click();
    expect(putBack).toHaveBeenCalledOnce();
  });

  it("names the file that the button restores, not the one saved last", () => {
    const backup = {
      boardId: "esp",
      name: "second.embackup",
      enc: true,
      size: "",
      hash: "",
      viaBootloader: false,
    };
    const { host } = render(ESP, { otherDone: done({ backup }), sealed: SEALED });
    expect(host.textContent).toContain("second.embackup, saved");
    expect(host.textContent).toContain("first.embackup brings back the old firmware");
  });

  it("does not offer the backup of another node, or speak of it", () => {
    const sealed = { ...SEALED, deviceId: "BB" };
    const { host } = render(ESP, { otherDone: done(), sealed });
    expect(host.querySelector('[data-key="other-back"]')).toBeNull();
    expect(host.textContent).not.toContain("first.embackup");
  });

  it("promises nothing whole from an unverified backup", () => {
    const sealed = { ...SEALED, boardId: "nrf", unverified: true };
    const { host, key } = render(NRF, { otherDone: done(), sealed });
    expect(key("other-back").textContent).toBe("Put the old firmware back");
    expect(host.textContent).toContain("couldn't tell whether they were complete");
    expect(host.textContent).not.toContain("with its identity, contacts and settings");
    const back = render(NRF, { otherDone: done({ back: "done", unverified: true }) });
    expect(back.host.textContent).toContain("couldn't tell whether they were complete");
    expect(back.host.textContent).not.toContain("The node has its old firmware");
  });

  it("does not offer it without a copy or without firmware in it", () => {
    for (const sealed of [null, { ...SEALED, hasApp: false }]) {
      const { host } = render(ESP, { otherDone: done(), sealed });
      expect(host.querySelector('[data-key="other-back"]')).toBeNull();
    }
  });

  it("on nRF52840 says the new bootloader stays, and why it can't go back with no release", () => {
    const putBack = vi.fn();
    const { host, key } = render(
      NRF,
      { otherDone: done({ boot: "otafix" }), sealed: { ...SEALED, boardId: "nrf" } },
      { putBack, releaseTag: null },
    );
    expect(host.textContent).toContain("The new bootloader stays.");
    expect(host.textContent).toContain("OTAFIX installed, node erased");
    expect(key("other-back").attrs.get("aria-disabled")).toBe("true");
    key("other-back").click();
    expect(putBack).not.toHaveBeenCalled();
  });

  it("after a finish that went by an earlier backup, names it and says how to go back", () => {
    const text = (earlier?: string | null): string =>
      render(NRF, { otherDone: done({ boot: "otafix", earlier }) }).host.textContent;
    expect(text("boot.embackup")).toContain("boot.embackup, saved before this run");
    expect(text("boot.embackup")).toContain("Restore on the Install page with boot.embackup.");
    expect(text(null)).toContain("The one you saved before this run");
    expect(text(null)).toContain("with the backup you saved before this run.");
    for (const t of [text("boot.embackup"), text(null)]) {
      expect(t).not.toContain("there was no data on the node");
    }
    expect(text()).toContain("None: there was no data on the node");
  });

  it("does not call a half finished way back done", () => {
    const text = (back: OtherDone["back"]): string =>
      render(ESP, { otherDone: done({ back }), sealed: SEALED }).host.textContent;
    expect(text("stopped")).toContain("The old firmware is not back yet");
    expect(text("stopped")).toContain("Put the old firmware back");
    expect(text("done")).toContain("The old firmware is back");
  });
});

it("says what the node runs", () => {
  const version = { product: "EmberMesh", version: "1.19.0.1", build: null, role: null };
  expect(runsText({ firmware: "embermesh", version })).toBe("Runs EmberMesh 1.19.0.1 now.");
  expect(runsText({ firmware: "foreign" })).toBe("Runs other firmware now.");
  expect(runsText({ firmware: "blank" })).toBe("It has no firmware now.");
});
