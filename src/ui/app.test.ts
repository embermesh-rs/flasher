import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDocument, flush, installFakeDom, type FakeElement } from "../../test/ui/fake-dom";
import { loadEm } from "../../test/load-em";
import { catalogBoards } from "../catalog/boards";
import { mountApp } from "./app";

const fake = vi.hoisted(() => ({
  close: vi.fn<() => Promise<void>>(),
  identify: vi.fn(),
  createDriver: vi.fn(),
  loadReleaseTags: vi.fn<() => Promise<string[]>>(),
  /** When set, the next manifest waits for it. */
  manifestGate: null as Promise<void> | null,
  failFetch: [] as ((e: Error) => void)[],
  runAction: vi.fn(),
  pickLocalFirmware: vi.fn(),
  openBackupFile: vi.fn(),
  parseBackup: vi.fn(),
}));

vi.mock("../drivers", async (original) => ({
  ...(await original<typeof import("../drivers")>()),
  createDriver: fake.createDriver,
}));
vi.mock("../catalog/releases", async (original) => ({
  ...(await original<typeof import("../catalog/releases")>()),
  loadReleaseTags: fake.loadReleaseTags,
  shippedPolicy: () => ({}),
}));
/** A release with a companion image and a wipe file for every listed board. */
vi.mock("../catalog/manifest", async (original) => ({
  ...(await original<typeof import("../catalog/manifest")>()),
  loadRelease: async (tag: string) => {
    await fake.manifestGate;
    return {
      tag,
      manifest: {
        created: "2026-01-01T00:00:00Z",
        files: catalogBoards().flatMap((b) => [
          { path: `${b.id}.uf2`, board: b.id, role: null, kind: "wipe-uf2" },
          {
            path: `${b.id}.bin`,
            board: b.id,
            role: "companion",
            kind:
              b.chip === "ESP32-S3" ? "esp-ota" : b.chip === "nRF52840" ? "nrf-dfu" : "nrf54-hex",
          },
        ]),
      },
      fetchVerified: () => new Promise((_, reject) => fake.failFetch.push(reject)),
    };
  },
}));
vi.mock("./actions", async (original) => ({
  ...(await original<typeof import("./actions")>()),
  runAction: fake.runAction,
}));
vi.mock("./files", async (original) => ({
  ...(await original<typeof import("./files")>()),
  pickLocalFirmware: fake.pickLocalFirmware,
}));
vi.mock("../transport/fsa", async (original) => ({
  ...(await original<typeof import("../transport/fsa")>()),
  openBackupFile: fake.openBackupFile,
}));
vi.mock("../backup/archive", async (original) => ({
  ...(await original<typeof import("../backup/archive")>()),
  parseBackup: fake.parseBackup,
}));

let doc: FakeDocument;
let root: FakeElement;
const windowListeners = new Map<string, (e: Event) => void>();
const UNTESTED = "lilygo-tdeck";
const TESTED = "xiao-esp32s3";

beforeEach(async () => {
  loadEm();
  doc = installFakeDom({});
  const el = doc.createElement("div");
  doc.body.append(el);
  root = el;
  Object.assign(doc, {
    getElementById: (id: string) => root.all().find((e) => e.attrs.get("id") === id) ?? null,
  });
  // Focus restoring asks whether the control is a text field; no fake one is.
  vi.stubGlobal("HTMLInputElement", FakeDocument);
  vi.stubGlobal("HTMLTextAreaElement", FakeDocument);
  windowListeners.clear();
  vi.stubGlobal("window", {
    addEventListener: (type: string, fn: (e: Event) => void) => windowListeners.set(type, fn),
  });
  vi.stubGlobal("location", { search: "" });
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => stored.set(k, v),
    removeItem: (k: string) => stored.delete(k),
  });
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.clearAllMocks();
  fake.manifestGate = null;
  fake.close.mockImplementation(() => Promise.resolve());
  fake.loadReleaseTags.mockImplementation(() => Promise.resolve(["v1.0.0.1"]));
  fake.createDriver.mockImplementation((board: unknown) =>
    Promise.resolve({
      board,
      connect: () =>
        Promise.resolve({ firmware: "foreign", deviceId: "AA:BB:CC:DD:EE:FF", facts: [] }),
      identify: fake.identify,
      close: fake.close,
    }),
  );
  await mount();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** As much of an nRF52 driver as opening a backup asks for. */
function nrfDriver(board: unknown, toolInApp: () => Promise<string | null>): object {
  const no = (): Promise<never> => Promise.reject(new Error("unused"));
  return {
    board,
    connect: () => Promise.resolve({ firmware: "foreign", deviceId: null, facts: [] }),
    close: fake.close,
    identity: null,
    mode: "app",
    deviceId: null,
    bondFromDrive: null,
    bootInfo: null,
    bootInfoText: null,
    wroteData: false,
    expectDevice: () => undefined,
    learnDeviceId: no,
    packageApp: no,
    regionSha256: no,
    waitBootloader: no,
    toolInApp,
  };
}
const stalledNrfDriver = (board: unknown): object =>
  nrfDriver(board, () => new Promise(() => undefined));

const q = (selector: string): FakeElement | null => root.querySelector(selector);
const key = (k: string): FakeElement => {
  const el = q(`[data-key="${k}"]`);
  if (el === null) throw new Error(`no control ${k}`);
  return el;
};
function need(el: FakeElement | null | undefined, what: string): FakeElement {
  if (el === null || el === undefined) throw new Error(`no ${what}`);
  return el;
}
const byId = (id: string): FakeElement =>
  need(
    root.all().find((e) => e.attrs.get("id") === id),
    id,
  );
const listShown = (): boolean =>
  !need(
    root.all().find((e) => e.attrs.get("class") === "picking"),
    "board list",
  ).hidden;
const actions = (): FakeElement => byId("action");
const device = (): FakeElement => byId("device");

async function pick(id: string): Promise<void> {
  need(q(`[data-board="${id}"]`), id).click();
  await flush();
}
async function connect(): Promise<void> {
  key("connect").click();
  await flush();
  await flush();
}
/** A fresh page in place of the one there, as after a reload. */
async function mount(): Promise<void> {
  const el = doc.createElement("div");
  doc.body.replaceChildren(el);
  root = el;
  await mountApp(root as unknown as HTMLElement);
  await flush();
}
async function changeTo(id: string): Promise<void> {
  key("change-board").click();
  await pick(id);
}
function type(k: string, value: string): void {
  const input = key(k);
  input.value = value;
  input.dispatch("input");
}
function tick(k: string): void {
  const box = key(k);
  box.checked = true;
  box.dispatch("change");
}
const run = (): FakeElement =>
  need(
    root.all().find((e) => e.attrs.get("class") === "card run"),
    "run panel",
  );
/** Hold the manifest back; the returned function lets it arrive. */
async function holdManifest(): Promise<() => Promise<void>> {
  let release = (): void => undefined;
  fake.manifestGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await mount();
  return async () => {
    release();
    await flush();
    await flush();
  };
}
/** Back up the connected node; the run reports a saved file. */
async function backUp(): Promise<void> {
  fake.runAction.mockResolvedValue({
    wrote: false,
    backup: {
      boardId: TESTED,
      name: "node-a.embackup",
      enc: true,
      size: "8 MB",
      hash: "abc123",
      viaBootloader: false,
    },
  });
  key("tab-backup").click();
  type("pw1", "passphrase of node A");
  type("pw2", "passphrase of node A");
  key("go").click();
  await flush();
  await flush();
}

describe("choosing, connecting and leaving a board", () => {
  it("starts with the list and nothing else", () => {
    expect(listShown()).toBe(true);
    expect(device().hidden).toBe(true);
    expect(actions().hidden).toBe(true);
  });

  it("shows the chosen board without the action tabs until a node is connected", async () => {
    await pick(TESTED);
    expect(listShown()).toBe(false);
    expect(device().textContent).toContain("Not connected. ESP32-S3");
    expect(actions().hidden).toBe(true);
    expect(q('[data-key="tab-install"]')).toBeNull();
    expect(doc.activeElement).toBe(byId("device-h"));
    await connect();
    expect(actions().hidden).toBe(false);
    expect(key("tab-install").attrs.get("aria-selected")).toBe("true");
    expect(device().textContent).toContain("Connected. ESP32-S3");
  });

  it("stays on the board after Disconnect, and closes the connection", async () => {
    await pick(TESTED);
    await connect();
    key("tab-backup").click();
    key("disconnect").click();
    expect(fake.close).toHaveBeenCalledTimes(1);
    expect(listShown()).toBe(false);
    expect(actions().hidden).toBe(true);
    expect(device().textContent).toContain("Not connected.");
    // The tab is where it was when the node is connected again.
    await connect();
    expect(key("tab-backup").attrs.get("aria-selected")).toBe("true");
  });

  it("locks Change board while connecting", async () => {
    await pick(TESTED);
    key("connect").click();
    expect(key("change-board").attrs.has("disabled")).toBe(true);
    key("change-board").dispatch("click");
    expect(listShown()).toBe(false);
    await flush();
    await flush();
    expect(key("change-board").attrs.has("disabled")).toBe(false);
  });

  it("closes the connection on Change board and returns focus to that board in the list", async () => {
    await pick(TESTED);
    await connect();
    key("change-board").click();
    expect(fake.close).toHaveBeenCalledTimes(1);
    expect(listShown()).toBe(true);
    expect(device().hidden).toBe(true);
    expect(actions().hidden).toBe(true);
    expect(doc.activeElement).toBe(q(`[data-board="${TESTED}"]`));
    expect(q(`[data-recent="${TESTED}"]`)).not.toBeNull();
  });
});

describe("an untested board", () => {
  const warning = (): FakeElement | undefined =>
    device()
      .all()
      .find((e) => e.attrs.get("id") === "untested-warn");

  it("is warned about before and after connecting, and Install waits for the tick", async () => {
    await pick(UNTESTED);
    expect(warning()?.textContent).toContain("Untested board.");
    await connect();
    expect(warning()?.textContent).toContain("Untested board.");

    expect(key("go").attrs.get("aria-disabled")).toBe("true");
    key("go").click();
    // No run started: the acknowledgement is missing.
    expect(fake.identify).not.toHaveBeenCalled();
    expect(doc.activeElement).toBe(key("untested-ack"));
    expect(key("change-board").attrs.has("disabled")).toBe(false);

    const box = key("untested-ack");
    box.checked = true;
    box.dispatch("change");
    expect(key("go").attrs.has("aria-disabled")).toBe(false);
  });

  it("has no warning or tick on a tested board", async () => {
    await pick(TESTED);
    expect(warning()).toBeUndefined();
    await connect();
    expect(warning()).toBeUndefined();
    expect(q('[data-key="untested-ack"]')).toBeNull();
  });
});

describe("the banner of an unfinished bootloader update", () => {
  it("opens that board, and its Bootloader tab once connected", async () => {
    const entry = JSON.stringify({ op: "otafix", board: "lilygo-techo", step: "updater" });
    vi.stubGlobal("sessionStorage", {
      getItem: () => entry,
      setItem: () => undefined,
      removeItem: () => undefined,
    });
    await mount();
    key("journal-finish").click();
    expect(q('[data-key="journal-finish"]')).toBeNull();
    expect(device().textContent).toContain("LilyGo T-Echo");
    expect(actions().hidden).toBe(true);
    await connect();
    expect(key("tab-bootloader").attrs.get("aria-selected")).toBe("true");
  });

  it("keeps the banner when the board could not be chosen", async () => {
    const entry = JSON.stringify({ op: "otafix", board: "lilygo-techo", step: "updater" });
    vi.stubGlobal("sessionStorage", {
      getItem: () => entry,
      setItem: () => undefined,
      removeItem: () => undefined,
    });
    await mount();
    await pick(TESTED);
    // A connect is going on: the board cannot change now.
    key("connect").click();
    key("journal-finish").click();
    expect(q('[data-key="journal-finish"]')).not.toBeNull();
    expect(device().textContent).toContain("Seeed XIAO ESP32-S3");
  });
});

describe("the backup of a node that had no app", () => {
  it.each([
    ["erased", 0xff, false],
    ["there", 0x20, true],
  ])("offers Everything only with an app in it: %s", async (_, byte, everything) => {
    fake.openBackupFile.mockResolvedValue({ name: "a.tar", bytes: new Uint8Array(4) });
    fake.parseBackup.mockResolvedValue({
      meta: { device: "AA:BB:CC:DD:EE:FF" },
      files: new Map([
        ["app.bin", new Uint8Array(4).fill(byte)],
        ["bond.bin", new Uint8Array(4)],
      ]),
      unencrypted: true,
      warning: null,
    });
    await pick("lilygo-techo");
    await connect();
    key("tab-restore").click();
    key("drop").click();
    await flush();
    await flush();
    expect(actions().textContent.includes("Everything")).toBe(everything);
    expect(actions().textContent.includes("This backup holds no app")).toBe(!everything);
  });
});

describe("the backup of an nRF52 node that held a tool instead of an app", () => {
  it.each([
    ["maint", false],
    [null, true],
  ])("offers Everything only with an app in it: %s", async (tool, everything) => {
    fake.createDriver.mockImplementation((board: unknown) =>
      Promise.resolve(nrfDriver(board, () => Promise.resolve(tool))),
    );
    fake.openBackupFile.mockResolvedValue({ name: "a.tar", bytes: new Uint8Array(4) });
    fake.parseBackup.mockResolvedValue({
      meta: { device: "0123456789ABCDEF" },
      files: new Map([
        ["app.bin", new Uint8Array(4).fill(0x20)],
        ["bond.bin", new Uint8Array(4)],
      ]),
      unencrypted: true,
      warning: null,
    });
    await pick("lilygo-techo");
    await connect();
    key("tab-restore").click();
    key("drop").click();
    await flush();
    await flush();
    expect(actions().textContent.includes("Everything")).toBe(everything);
    expect(actions().textContent.includes("This backup holds no app")).toBe(!everything);
  });
});

describe("a backup opened while the release's tools do not arrive", () => {
  it("is shown after 3 seconds, without telling a tool from an app", async () => {
    fake.createDriver.mockImplementation((board: unknown) =>
      Promise.resolve(stalledNrfDriver(board)),
    );
    fake.openBackupFile.mockResolvedValue({ name: "a.tar", bytes: new Uint8Array(4) });
    fake.parseBackup.mockResolvedValue({
      meta: { device: "0123456789ABCDEF" },
      files: new Map([["app.bin", new Uint8Array(4).fill(0x20)]]),
      unencrypted: true,
      warning: null,
    });
    await pick("lilygo-techo");
    await connect();
    key("tab-restore").click();
    vi.useFakeTimers();
    try {
      key("drop").click();
      await vi.advanceTimersByTimeAsync(2900);
      expect(actions().textContent).toContain("Not read yet");
      await vi.advanceTimersByTimeAsync(200);
      expect(actions().textContent).not.toContain("Not read yet");
      expect(actions().textContent).toContain("Everything");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("what does not carry over to the next node", () => {
  const leave: [string, () => Promise<void>][] = [
    [
      "Disconnect",
      async () => {
        key("disconnect").click();
        await flush();
      },
    ],
    [
      "Change board",
      async () => {
        await changeTo(TESTED);
      },
    ],
  ];

  it.each(leave)("forgets the passphrase, Encrypt and the last backup on %s", async (_, go) => {
    await pick(TESTED);
    await connect();
    await backUp();
    expect(actions().textContent).toContain("node-a.embackup");
    key("enc").checked = false;
    key("enc").dispatch("change");
    await go();
    await connect();
    key("tab-backup").click();
    expect(key("enc").attrs.has("checked")).toBe(true);
    expect(key("pw1").attrs.get("value") ?? "").toBe("");
    expect(key("pw2").attrs.get("value") ?? "").toBe("");
    expect(actions().textContent).not.toContain("node-a.embackup");
    expect(actions().textContent).not.toContain("abc123");
  });

  it.each(leave)("forgets a local file, its tick and the new-node tick on %s", async (_, go) => {
    fake.pickLocalFirmware.mockResolvedValue({ name: "own.bin", bytes: new Uint8Array(4) });
    await pick(TESTED);
    await connect();
    tick("new-node");
    key("src-local").click();
    key("choose-local").click();
    await flush();
    tick("local-ack");
    expect(actions().textContent).toContain("own.bin");
    await go();
    await connect();
    expect(q('[data-key="choose-local"]')).toBeNull();
    expect(key("new-node").attrs.has("checked")).toBe(false);
    key("src-local").click();
    expect(actions().textContent).not.toContain("own.bin");
    expect(key("local-ack").attrs.has("checked")).toBe(false);
  });

  it.each(leave)("ignores a file that is read only after %s", async (_, go) => {
    let read: (f: unknown) => void = () => undefined;
    fake.pickLocalFirmware.mockReturnValue(new Promise((done) => (read = done)));
    await pick(TESTED);
    await connect();
    key("src-local").click();
    key("choose-local").click();
    await go();
    await connect();
    read({ name: "own.bin", bytes: new Uint8Array(4) });
    await flush();
    key("src-local").click();
    expect(actions().textContent).not.toContain("own.bin");
  });

  it.each(leave)("forgets the restore file and the clone tick on %s", async (_, go) => {
    fake.openBackupFile.mockResolvedValue({ name: "old.embackup", bytes: new Uint8Array(4) });
    fake.parseBackup.mockResolvedValue({
      meta: { device: "11:22:33:44:55:66" },
      files: new Map([["full.bin", new Uint8Array(4)]]),
      unencrypted: true,
      warning: null,
    });
    await pick(TESTED);
    await connect();
    key("tab-restore").click();
    key("drop").click();
    await flush();
    await flush();
    tick("clone");
    expect(actions().textContent).toContain("old.embackup");
    await go();
    await connect();
    key("tab-restore").click();
    expect(actions().textContent).not.toContain("old.embackup");
    expect(q('[data-key="clone"]')).toBeNull();
    // Chosen again, the box starts unticked.
    key("drop").click();
    await flush();
    await flush();
    expect(key("clone").attrs.has("checked")).toBe(false);
  });

  it("takes the run log away on Change board, not on Disconnect", async () => {
    await pick(TESTED);
    await connect();
    await backUp();
    expect(run().hidden).toBe(false);
    key("disconnect").click();
    expect(run().hidden).toBe(false);
    key("change-board").click();
    expect(run().hidden).toBe(true);
    expect(run().textContent).not.toContain("Finished.");
  });

  it("does not show a failed wipe download of one board on another", async () => {
    await pick("heltec-t1");
    key("wipe-uf2").click();
    await changeTo("lilygo-techo");
    const fail = fake.failFetch.at(-1);
    if (fail === undefined) throw new Error("no pending download");
    fail(new Error("boom"));
    await flush();
    // Any later render of the board panel, here from loading the release again.
    byId("release").dispatch("change");
    await flush();
    expect(device().textContent).toContain("LilyGo T-Echo");
    expect(device().textContent).not.toContain("Not saved");
  });
});

describe("the refusal to start without the tick", () => {
  it("holds when the tick is gone from storage but the panel was not redrawn", async () => {
    await pick(UNTESTED);
    await connect();
    tick("untested-ack");
    expect(key("go").attrs.has("aria-disabled")).toBe(false);
    localStorage.removeItem(`em.untestedAck.${UNTESTED}`);
    key("go").click();
    await flush();
    expect(fake.runAction).not.toHaveBeenCalled();
  });
});

describe("connecting again", () => {
  it("waits for the last port to close", async () => {
    let closed = (): void => undefined;
    fake.close.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          closed = resolve;
        }),
    );
    await pick(TESTED);
    await connect();
    key("disconnect").click();
    await connect();
    expect(fake.createDriver).toHaveBeenCalledTimes(1);
    closed();
    await flush();
    await flush();
    expect(fake.createDriver).toHaveBeenCalledTimes(2);
  });

  it("does not wait for long on a port that never closes", async () => {
    fake.close.mockImplementation(() => new Promise<void>(() => undefined));
    await pick(TESTED);
    await connect();
    key("disconnect").click();
    vi.useFakeTimers();
    try {
      key("connect").click();
      await vi.advanceTimersByTimeAsync(2000);
      expect(fake.createDriver).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("while the release is loading", () => {
  it("does not say that none is loaded, and keeps focus on the name when it arrives", async () => {
    const arrive = await holdManifest();
    await pick(TESTED);
    expect(device().textContent).toContain("still loading");
    expect(device().textContent).not.toContain("No release is loaded");
    expect(device().textContent).not.toContain("Retry");
    const before = byId("device-h");
    expect(doc.activeElement).toBe(before);
    await arrive();
    expect(byId("device-h")).not.toBe(before);
    expect(doc.activeElement).toBe(byId("device-h"));
    expect(device().textContent).not.toContain("still loading");
  });

  it("says the same on the Install and Bootloader tabs", async () => {
    await holdManifest();
    await pick("lilygo-techo");
    await connect();
    for (const tab of ["tab-install", "tab-bootloader"]) {
      key(tab).click();
      expect(actions().textContent).toContain("loading");
      expect(actions().textContent).not.toContain("No release is loaded");
      expect(actions().textContent).not.toContain("No OTAFIX package");
    }
  });
});

describe("a file of one's own", () => {
  const lead = (): string =>
    need(
      actions()
        .all()
        .find((e) => e.attrs.get("class") === "lead"),
      "lead",
    ).textContent;

  it("is not called an EmberMesh release", async () => {
    await pick(TESTED);
    await connect();
    expect(lead()).toContain("Put an EmberMesh release on this node");
    key("src-local").click();
    expect(lead()).not.toContain("EmberMesh release");
  });

  it("needs no untested tick, and the board's warning stays", async () => {
    await pick(UNTESTED);
    await connect();
    key("src-local").click();
    expect(q('[data-key="untested-ack"]')).toBeNull();
    expect(key("go").attrs.has("aria-disabled")).toBe(false);
    expect(device().textContent).toContain("Untested board.");
  });

  it.each([
    ["the list cannot be fetched", () => Promise.reject(new Error("500"))],
    ["there are no releases", () => Promise.resolve([])],
  ])("can still be chosen when %s", async (_, tags) => {
    fake.loadReleaseTags.mockImplementation(tags);
    await mount();
    await pick(TESTED);
    await connect();
    key("src-local").click();
    expect(key("choose-local").textContent).toBe("Choose a firmware file");
  });
});

describe("the release picker", () => {
  const options = (): string[] =>
    byId("release")
      .all()
      .map((o) => o.textContent);
  const note = (): string => byId("release-note").textContent;

  it("loads the newest final, not a newer pre-release, and does not call that one newer", async () => {
    fake.loadReleaseTags.mockResolvedValue(["v1.0.0.2-rc.1", "v1.0.0.1", "v1.0.0.1-rc.2"]);
    await mount();
    expect(options()).toEqual([
      "v1.0.0.2-rc.1 (pre-release)",
      "v1.0.0.1 (latest)",
      "v1.0.0.1-rc.2",
    ]);
    expect(byId("release").value).toBe("v1.0.0.1");
    expect(note()).toBe("Released 2026-01-01.");

    const choose = async (tag: string): Promise<void> => {
      byId("release").value = tag;
      byId("release").dispatch("change");
      await flush();
    };
    await choose("v1.0.0.2-rc.1");
    expect(note()).toBe("Released 2026-01-01.");
    await choose("v1.0.0.1-rc.2");
    expect(note()).toBe("Released 2026-01-01. A newer release is available (v1.0.0.1).");
  });

  it("loads the newest pre-release while there is no final", async () => {
    fake.loadReleaseTags.mockResolvedValue(["v1.0.0.1-rc.2", "v1.0.0.1-rc.1"]);
    await mount();
    expect(options()).toEqual(["v1.0.0.1-rc.2 (latest)", "v1.0.0.1-rc.1"]);
    expect(byId("release").value).toBe("v1.0.0.1-rc.2");
  });
});

describe("leaving the page", () => {
  const asks = (): boolean => {
    const e = new Event("beforeunload", { cancelable: true });
    windowListeners.get("beforeunload")?.(e);
    return e.defaultPrevented;
  };

  it("asks first while a run is going on, and not before or after it", async () => {
    let end: (v: unknown) => void = () => undefined;
    fake.runAction.mockReturnValue(new Promise((done) => (end = done)));
    await pick(TESTED);
    await connect();
    expect(asks()).toBe(false);
    key("tab-backup").click();
    type("pw1", "passphrase of node A");
    type("pw2", "passphrase of node A");
    key("go").click();
    await flush();
    expect(asks()).toBe(true);
    end({ wrote: false });
    await flush();
    await flush();
    expect(asks()).toBe(false);
  });
});

describe("folded sections", () => {
  const fold = (k: string): FakeElement => key(k);

  it("stays open after visiting another tab", async () => {
    await pick(TESTED);
    await connect();
    fold("fold-checks").open = true;
    key("tab-backup").click();
    key("tab-install").click();
    expect(fold("fold-checks").open).toBe(true);
  });

  it("lets the local-file fold be closed while a file is selected", async () => {
    await pick(TESTED);
    await connect();
    fold("fold-local").open = true;
    key("src-local").click();
    fold("fold-local").open = false;
    tick("local-ack");
    expect(fold("fold-local").open).toBe(false);
    key("tab-backup").click();
    key("tab-install").click();
    expect(fold("fold-local").open).toBe(false);
  });
});
