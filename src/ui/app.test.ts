import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_TEXT, MAINT_TEXT, emImage, foreignImage } from "../../test/drivers/nrf52/images";
import { FakeDocument, flush, installFakeDom, type FakeElement } from "../../test/ui/fake-dom";
import { fakeLocks } from "../../test/ui/fake-locks";
import { loadEm } from "../../test/load-em";
import { catalogBoards } from "../catalog/boards";
import { DeviceError } from "../drivers/types";
import { OpError } from "../ops/common";
import { JOURNAL_KEY, sha256Hex } from "../ops/session";
import type { SessionBackup } from "../ops/types";
import { FsaError } from "../transport/fsa";
import { parseBootInfo } from "../wasm/em";
import type { runAction as runActionType } from "./actions";
import { mountApp } from "./app";
import type { UiBoard } from "./state";
import { holdNode } from "./tab-lock";
import { UserCancelledError } from "./userport";

const fake = vi.hoisted(() => ({
  close: vi.fn<() => Promise<void>>(),
  identify: vi.fn(),
  createDriver: vi.fn(),
  loadReleaseTags: vi.fn<() => Promise<string[]>>(),
  /** When set, the next manifest waits for it. */
  manifestGate: null as Promise<void> | null,
  /** Files of the release besides the usual ones. */
  moreFiles: [] as object[],
  failFetch: [] as ((e: Error) => void)[],
  passFetch: [] as ((img: { bytes: Uint8Array }) => void)[],
  downloadBytes: vi.fn<(name: string, bytes: Uint8Array) => void>(),
  runAction: vi.fn(),
  pickLocalFirmware: vi.fn(),
  openBackupFile: vi.fn(),
  parseBackup: vi.fn(),
  saveFile:
    vi.fn<(name: string, bytes: Uint8Array, arrived?: () => Promise<boolean>) => Promise<string>>(),
  inspectFile: vi.fn(),
}));

vi.mock("../drivers", async (original) => ({
  ...(await original<typeof import("../drivers")>()),
  createDriver: fake.createDriver,
}));
/** The real boards, but the two of these tests have a fixed status: a release may change theirs. */
vi.mock("../catalog/boards", async (original) => {
  const real = await original<typeof import("../catalog/boards")>();
  const status: Record<string, UiBoard["status"]> = {
    "lilygo-tdeck": "untested",
    "xiao-esp32s3": "ok",
  };
  return {
    ...real,
    catalogBoards: () =>
      real.catalogBoards().map((b) => ({ ...b, status: status[b.id] ?? b.status })),
  };
});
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
        files: catalogBoards()
          .flatMap((b): object[] => [
            { path: `${b.id}.uf2`, board: b.id, role: null, kind: "wipe-uf2" },
            {
              path: `${b.id}.bin`,
              board: b.id,
              role: "companion",
              kind:
                b.chip === "ESP32-S3" ? "esp-ota" : b.chip === "nRF52840" ? "nrf-dfu" : "nrf54-hex",
            },
          ])
          .concat(fake.moreFiles),
      },
      fetchVerified: () =>
        new Promise((resolve, reject) => {
          fake.passFetch.push(resolve);
          fake.failFetch.push(reject);
        }),
    };
  },
}));
vi.mock("./download", () => ({ downloadBytes: fake.downloadBytes }));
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
  saveFile: fake.saveFile,
}));
vi.mock("./inspect-file", () => ({ inspectFile: fake.inspectFile }));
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
  fake.moreFiles = [];
  fake.close.mockImplementation(() => Promise.resolve());
  fake.saveFile.mockImplementation((name) => Promise.resolve(name));
  fake.inspectFile.mockResolvedValue({ ok: true, kind: "full", namesBoard: false, text: "Fits." });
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
function nrfDriver(board: unknown): object {
  const no = (): Promise<never> => Promise.reject(new Error("unused"));
  return {
    board,
    connect: () => Promise.resolve({ firmware: "foreign", deviceId: null, facts: [] }),
    close: fake.close,
    identity: null,
    mode: "app",
    deviceId: null,
    bootInfo: null,
    bootInfoText: null,
    dataUnfinished: false,
    expectDevice: () => undefined,
    learnDeviceId: no,
    packageApp: no,
    regionSha256: no,
    waitBootloader: no,
  };
}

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

describe("Finish bootloader update, after two runs in one connection", () => {
  const RAK = "rak3401-1w";
  const PIN = {
    name: "OTAFIX",
    version: "0.9.2-OTAFIX2.3-BP1.4",
    boardId: "WisBlock-RAK3401-Board",
    softdevice: "S140 6.1.1",
    upstreamUrl: "https://example.invalid/u.uf2",
    upstreamSha256: "a".repeat(64),
  };
  /** What the driver holds once a run has read the drive. */
  const drive = (version: string): object => {
    const bootInfoText = `UF2 Bootloader ${version} lib/nrfx (v2.0.0)\nModel: RAK\nBoard-ID: ${PIN.boardId}\nSoftDevice: S140 version 6.1.1\n`;
    return { bootInfoText, bootInfo: parseBootInfo(bootInfoText) };
  };
  async function update(): Promise<void> {
    type("pw1", "passphrase of node A");
    type("pw2", "passphrase of node A");
    key("go").click();
    await flush();
    await flush();
  }

  it("is offered when the first was cancelled and the second cut off after the wipe", async () => {
    fake.moreFiles = [
      { path: `${RAK}-otafix.zip`, board: RAK, role: null, kind: "otafix-dfu", bootloader: PIN },
    ];
    const journal = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => journal.get(k) ?? null,
      setItem: (k: string, v: string) => journal.set(k, v),
      removeItem: (k: string) => journal.delete(k),
    });
    let d: object = {};
    fake.createDriver.mockImplementation((board: unknown) => {
      d = nrfDriver(board);
      return Promise.resolve(d);
    });
    await mount();
    await pick(RAK);
    await connect();
    key("tab-bootloader").click();

    // Cancelled once the drive was read: the node has a complete app.
    fake.runAction.mockImplementationOnce(() => {
      const app = { proven: true, name: "EmberMesh 1.19.0.1" };
      const identity = { firmware: "embermesh", deviceId: null, facts: [], app };
      Object.assign(d, { identity, mode: "bootloader" }, drive("0.6.1"));
      return Promise.reject(new OpError("E_CANCELLED", "Cancelled."));
    });
    await update();
    expect(fake.runAction).toHaveBeenCalledTimes(1);
    expect(key("go").textContent).not.toContain("Finish");

    // Cut off after the wipe: the new bootloader is on, and nothing has read the app area since.
    fake.runAction.mockImplementationOnce(() => {
      Object.assign(d, { identity: null }, drive(PIN.version));
      const entry = { op: "otafix", board: RAK, step: "check blank", device: "0123456789ABCDEF" };
      journal.set(JOURNAL_KEY, JSON.stringify(entry));
      return Promise.reject(new DeviceError("SERIAL_LOST", "in-bootloader", "The port is gone."));
    });
    await update();
    expect(fake.runAction).toHaveBeenCalledTimes(2);
    expect(key("go").textContent).toContain("Finish bootloader update");
  });
});

describe("what Connect said the node is doing", () => {
  const WAITS = "Waiting for you";
  /** Connect to a node that waits, and run an action (which one does not matter here). */
  async function act(outcome: () => Promise<unknown>): Promise<void> {
    fake.createDriver.mockImplementation((board: unknown) =>
      Promise.resolve({
        board,
        connect: () =>
          Promise.resolve({
            firmware: "foreign",
            deviceId: "AA:BB:CC:DD:EE:FF",
            facts: [{ label: "Now", value: WAITS }],
          }),
        close: fake.close,
      }),
    );
    await pick(TESTED);
    await connect();
    expect(device().textContent).toContain(WAITS);
    key("tab-backup").click();
    type("pw1", "passphrase of node A");
    type("pw2", "passphrase of node A");
    fake.runAction.mockImplementationOnce(outcome);
    key("go").click();
    await flush();
    await flush();
    expect(fake.runAction).toHaveBeenCalledTimes(1);
  }

  it("goes after a write, finished or cut short", async () => {
    await act(() => Promise.resolve({ wrote: true, backup: null }));
    expect(device().textContent).not.toContain(WAITS);
    fake.runAction.mockClear();
    await mount();
    await act(() => Promise.reject(new DeviceError("SERIAL_LOST", "interrupted", "Gone.")));
    expect(device().textContent).not.toContain(WAITS);
  });

  it("stays after an action that wrote nothing", async () => {
    await act(() => Promise.reject(new OpError("E_CANCELLED", "Cancelled.")));
    expect(device().textContent).toContain(WAITS);
  });

  it("says to press RST after a failure, as Disconnect may have no link to start the node with", async () => {
    await act(() => Promise.reject(new DeviceError("ESP_TIMEOUT", "untouched", "No answer.")));
    expect(device().textContent).not.toContain(WAITS);
    expect(device().textContent).toContain("press RST");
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
  const TECHO_APP = 0x26000;
  it.each([
    ["maint tool", emImage(TECHO_APP, 30_000, 5, MAINT_TEXT), false],
    ["app", emImage(TECHO_APP, 50_000, 13, APP_TEXT), true],
    ["an app of others", foreignImage(TECHO_APP, 50_000, 13), true],
  ])("offers Everything only with an app in it: %s", async (_, app, everything) => {
    fake.createDriver.mockImplementation((board: unknown) => Promise.resolve(nrfDriver(board)));
    fake.openBackupFile.mockResolvedValue({ name: "a.tar", bytes: new Uint8Array(4) });
    fake.parseBackup.mockResolvedValue({
      meta: { device: "0123456789ABCDEF" },
      files: new Map([
        ["app.bin", app],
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

describe("a second tab", () => {
  it("does not connect an nRF52840 while the first one has a node; other chips it does", async () => {
    let free = false;
    const request = vi.fn((_n: string, _o: LockOptions, run: (lock: object | null) => unknown) =>
      Promise.resolve(run(free ? {} : null)),
    );
    vi.stubGlobal("navigator", { locks: { request } });
    fake.createDriver.mockImplementation((board: unknown) => Promise.resolve(nrfDriver(board)));
    await pick("lilygo-techo");
    await connect();
    expect(device().textContent).toContain(
      "This page is open in another tab with a node connected. Close it first.",
    );
    expect(fake.createDriver).not.toHaveBeenCalled();
    free = true;
    await connect();
    expect(device().textContent).toContain("Connected. nRF52840");
    free = false;
    await changeTo(TESTED);
    await connect();
    expect(device().textContent).toContain("Connected. ESP32-S3");
    expect(request).toHaveBeenCalledTimes(2);
  });

  describe("with a lock that is really held and given back", () => {
    const NOTE = "This page is open in another tab with a node connected.";
    let locks: LockManager;
    /** Whether another tab could connect now. It gives the lock back at once. */
    const free = async (): Promise<boolean> => {
      const release = await holdNode(locks);
      release?.();
      await flush();
      return release !== null;
    };
    beforeEach(async () => {
      locks = fakeLocks();
      vi.stubGlobal("navigator", { locks });
      fake.createDriver.mockImplementation((board: unknown) => Promise.resolve(nrfDriver(board)));
      await pick("lilygo-techo");
    });

    it("connect, disconnect, connect: this tab does not shut itself out", async () => {
      await connect();
      expect(device().textContent).toContain("Connected. nRF52840");
      expect(await free()).toBe(false);
      key("disconnect").click();
      await flush();
      expect(await free()).toBe(true);
      await connect();
      expect(device().textContent).toContain("Connected. nRF52840");
      expect(device().textContent).not.toContain(NOTE);
      expect(await free()).toBe(false);
    });

    it("connect again before the last port has closed: it waits for the lock too", async () => {
      let closed = (): void => undefined;
      fake.close.mockImplementationOnce(() => new Promise((done) => (closed = done)));
      await connect();
      key("disconnect").click();
      await connect();
      expect(await free()).toBe(false);
      closed();
      await flush();
      await flush();
      expect(device().textContent).toContain("Connected. nRF52840");
      expect(device().textContent).not.toContain(NOTE);
    });

    it.each([
      ["cancelled", new DOMException("No port selected by the user.", "NotFoundError")],
      ["failed", new Error("boom")],
    ])("a %s connect gives it back, and the next one goes on", async (_, why) => {
      fake.createDriver.mockImplementationOnce((board: unknown) =>
        Promise.resolve({ ...nrfDriver(board), connect: () => Promise.reject(why) }),
      );
      await connect();
      expect(device().textContent).toContain("Not connected.");
      expect(await free()).toBe(true);
      await connect();
      expect(device().textContent).toContain("Connected. nRF52840");
      expect(device().textContent).not.toContain(NOTE);
    });
  });
});

describe("a backup opened while the release does not arrive", () => {
  it("is shown at once, and a tool in it is still told from an app", async () => {
    await holdManifest();
    fake.createDriver.mockImplementation((board: unknown) => Promise.resolve(nrfDriver(board)));
    fake.openBackupFile.mockResolvedValue({ name: "a.tar", bytes: new Uint8Array(4) });
    fake.parseBackup.mockResolvedValue({
      meta: { device: "0123456789ABCDEF" },
      files: new Map([
        ["app.bin", emImage(0x26000, 30_000, 5, MAINT_TEXT)],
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
    expect(actions().textContent).not.toContain("Not read yet");
    expect(actions().textContent).toContain("This backup holds no app");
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
    await changeTo("heltec-t1");
    expect(device().textContent).not.toContain("Not saved");
  });
});

describe("downloading firmware without a node", () => {
  const sensor = {
    path: `${TESTED}_sensor-merged.bin`,
    board: TESTED,
    role: "sensor",
    kind: "esp-merged",
  };
  const button = `dl-${sensor.path}`;
  const failLast = async (): Promise<void> => {
    const fail = fake.failFetch.at(-1);
    if (fail === undefined) throw new Error("no pending download");
    fail(new Error("boom"));
    await flush();
  };
  const passLast = async (): Promise<void> => {
    const pass = fake.passFetch.at(-1);
    if (pass === undefined) throw new Error("no pending download");
    pass({ bytes: new Uint8Array(1) });
    await flush();
  };
  const reload = async (): Promise<void> => {
    byId("release").dispatch("change");
    await flush();
  };

  beforeEach(async () => {
    fake.moreFiles = [sensor];
    fake.failFetch.length = 0;
    fake.passFetch.length = 0;
    await reload();
  });

  it("offers this board's files only, before connecting", async () => {
    await pick(TESTED);
    expect(key(button).attrs.get("aria-label")).toBe(
      `Full image, erases (.bin) for Sensor: ${sensor.path}`,
    );
    expect(key(button).attrs.get("aria-describedby")).toBe("dl-erase");
    expect(key(`dl-${TESTED}.bin`).attrs.has("aria-describedby")).toBe(false);
    expect(byId("dl-erase").textContent).toContain("erases the node.");
    expect(q(`[data-key="dl-${TESTED}.bin"]`)).not.toBeNull();
    expect(q(`[data-key="dl-${UNTESTED}.bin"]`)).toBeNull();
    // The wipe file is not firmware of a role.
    expect(q(`[data-key="dl-${TESTED}.uf2"]`)).toBeNull();
  });

  it("keeps a failure across a rebuild, and each file has its own", async () => {
    await pick(TESTED);
    key(button).click();
    expect(device().textContent).toContain(`Checking ${sensor.path} against the signed release`);
    // A second click while the file is checked starts nothing.
    key(button).click();
    expect(fake.failFetch).toHaveLength(1);
    await failLast();
    key(`dl-${TESTED}.bin`).click();
    windowListeners.get("storage")?.({ key: null } as unknown as Event);
    expect(device().textContent).toContain(`Not saved (${sensor.path}):`);
    expect(device().textContent).toContain(`Checking ${TESTED}.bin against the signed release`);
    expect(key(`dl-${TESTED}.bin`).attrs.get("aria-disabled")).toBe("true");
    // The answer lands on the rebuilt button.
    await failLast();
    expect(device().textContent).toContain(`Not saved (${TESTED}.bin):`);
    expect(key(`dl-${TESTED}.bin`).attrs.has("aria-disabled")).toBe(false);
  });

  it("saves a checked file and says so", async () => {
    await pick(TESTED);
    key(button).click();
    await passLast();
    expect(fake.downloadBytes).toHaveBeenCalledWith(sensor.path, new Uint8Array(1));
    expect(device().textContent).toContain(`Checked ${sensor.path}.`);
  });

  it("never shows a late failure after a change of board", async () => {
    await pick(TESTED);
    key(button).click();
    await changeTo(UNTESTED);
    await failLast();
    expect(device().textContent).not.toContain("Not saved");
    await changeTo(TESTED);
    expect(device().textContent).not.toContain("Not saved");
    expect(key(button).attrs.has("aria-disabled")).toBe(false);
  });

  it("drops a file that arrives after a change of board", async () => {
    await pick(TESTED);
    key(button).click();
    await changeTo(UNTESTED);
    await passLast();
    expect(fake.downloadBytes).not.toHaveBeenCalled();
  });

  it("clears the notes on a release change, and drops a late file", async () => {
    await pick(TESTED);
    key(button).click();
    await failLast();
    key(`dl-${TESTED}.bin`).click();
    await reload();
    expect(device().textContent).not.toContain("Not saved");
    expect(device().textContent).not.toContain("Checking");
    await passLast();
    expect(fake.downloadBytes).not.toHaveBeenCalled();
    expect(device().textContent).not.toContain("Checked ");
  });

  it("is not offered while no release is loaded", async () => {
    fake.manifestGate = new Promise(() => undefined);
    await reload();
    await pick(TESTED);
    expect(q('[data-fold="fold-download"]')).toBeNull();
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
      // An ESP32-S3's close() can take 3 s.
      await vi.advanceTimersByTimeAsync(3000);
      expect(fake.createDriver).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(500);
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
  const FINAL = "v1.0.0.1";
  const RC = "v1.0.0.2-rc.1";
  const OLD_RC = "v1.0.0.1-rc.2";
  const options = (): string[] =>
    byId("release")
      .all()
      .map((o) => o.textContent);
  const note = (): string => byId("release-note").textContent;
  const box = (): FakeElement => byId("release-rcs");
  const row = (): FakeElement => need(q(".rel-rcs"), "candidates row");
  const badge = (): FakeElement =>
    need(
      root.all().find((e) => e.tagName === "SPAN" && e.textContent === "Release candidate"),
      "candidate badge",
    );
  const choose = async (tag: string): Promise<void> => {
    byId("release").value = tag;
    byId("release").dispatch("change");
    await flush();
  };
  const show = async (on: boolean): Promise<void> => {
    box().checked = on;
    box().dispatch("change");
    await flush();
    await flush();
  };
  async function listing(tags: string[]): Promise<void> {
    fake.loadReleaseTags.mockResolvedValue(tags);
    await mount();
  }

  it("lists only finals at first, with an unticked box to show the candidates", async () => {
    await listing([RC, FINAL, OLD_RC]);
    expect(options()).toEqual(["v1.0.0.1 (latest)"]);
    expect(byId("release").value).toBe(FINAL);
    expect(row().hidden).toBe(false);
    expect(row().textContent).toBe("Show release candidates");
    expect(row().attrs.get("for")).toBe("release-rcs");
    expect(box().checked).toBe(false);
    expect(box().disabled).toBe(false);
    expect(badge().hidden).toBe(true);
    expect(note()).toBe("Released 2026-01-01.");
  });

  it("lists every offered tag when ticked, without changing the selection", async () => {
    await listing([RC, FINAL, OLD_RC]);
    await show(true);
    expect(options()).toEqual([
      "v1.0.0.2-rc.1 (release candidate)",
      "v1.0.0.1 (latest)",
      "v1.0.0.1-rc.2 (release candidate)",
    ]);
    expect(
      byId("release")
        .all()
        .map((o) => o.attrs.get("class") ?? null),
    ).toEqual(["rc", null, "rc"]);
    expect(byId("release").value).toBe(FINAL);
  });

  it("does not load a manifest again for a tick that keeps the selection", async () => {
    await listing([RC, FINAL, OLD_RC]);
    const status = (): string => need(q(".rel"), "release controls").textContent;
    await show(true);
    expect(status()).toContain("Manifest signed");
    fake.manifestGate = new Promise<void>(() => undefined);
    await show(false);
    await show(true);
    expect(status()).toContain("Manifest signed");
    expect(status()).not.toContain("Checking manifest");
  });

  it("labels a selected candidate, and points only an older one at the latest final", async () => {
    await listing([RC, FINAL, OLD_RC]);
    await show(true);
    await choose(RC);
    expect(badge().hidden).toBe(false);
    expect(note()).toBe("Released 2026-01-01.");
    await choose(OLD_RC);
    expect(badge().hidden).toBe(false);
    expect(note()).toBe("Released 2026-01-01. A newer release is available (v1.0.0.1).");
    await choose(FINAL);
    expect(badge().hidden).toBe(true);
  });

  it("goes back to the latest final and loads it when unticked on a candidate", async () => {
    await listing([RC, FINAL, OLD_RC]);
    await show(true);
    await choose(OLD_RC);
    box().focus();
    await show(false);
    expect(options()).toEqual(["v1.0.0.1 (latest)"]);
    expect(byId("release").value).toBe(FINAL);
    expect(badge().hidden).toBe(true);
    // The note is the one of the final's manifest: it was loaded.
    expect(note()).toBe("Released 2026-01-01.");
    expect(doc.activeElement).toBe(box());
  });

  it("only shortens the list when unticked on a final, also an older one", async () => {
    await listing(["v1.0.0.3-rc.1", "v1.0.0.2", FINAL]);
    await show(true);
    await choose(FINAL);
    await show(false);
    expect(options()).toEqual(["v1.0.0.2 (latest)", FINAL]);
    expect(byId("release").value).toBe(FINAL);
  });

  it("has no box while there is no final, and labels the selected candidate", async () => {
    await listing(["v1.0.0.1-rc.2", "v1.0.0.1-rc.1"]);
    expect(options()).toEqual([
      "v1.0.0.1-rc.2 (latest, release candidate)",
      "v1.0.0.1-rc.1 (release candidate)",
    ]);
    expect(byId("release").value).toBe("v1.0.0.1-rc.2");
    expect(row().hidden).toBe(true);
    expect(badge().hidden).toBe(false);
  });

  it("has no box without candidates", async () => {
    await listing(["v1.0.0.2", FINAL]);
    expect(row().hidden).toBe(true);
    expect(badge().hidden).toBe(true);
  });

  it("is off and hidden while the list loads, and keeps its tick over a Retry", async () => {
    let arrive: (tags: string[]) => void = () => undefined;
    fake.loadReleaseTags
      .mockRejectedValueOnce(new Error("offline"))
      .mockReturnValueOnce(new Promise((done) => (arrive = done)));
    await mount();
    expect(row().hidden).toBe(true);
    expect(badge().hidden).toBe(true);
    box().checked = true;
    key("release-retry").click();
    expect(box().disabled).toBe(true);
    expect(row().hidden).toBe(true);
    arrive([RC, FINAL]);
    await flush();
    await flush();
    expect(box().disabled).toBe(false);
    expect(box().checked).toBe(true);
    expect(options()).toEqual(["v1.0.0.2-rc.1 (release candidate)", "v1.0.0.1 (latest)"]);
    expect(byId("release").value).toBe(FINAL);
  });

  it("is off during a run", async () => {
    await listing([RC, FINAL]);
    let end: (v: unknown) => void = () => undefined;
    fake.runAction.mockReturnValue(new Promise((done) => (end = done)));
    await pick(TESTED);
    await connect();
    key("tab-backup").click();
    type("pw1", "passphrase of node A");
    type("pw2", "passphrase of node A");
    key("go").click();
    await flush();
    expect(box().disabled).toBe(true);
    expect(byId("release").disabled).toBe(true);
    end({ wrote: false });
    await flush();
    await flush();
    expect(box().disabled).toBe(false);
  });

  it("starts unticked again after a reload", async () => {
    await listing([RC, FINAL]);
    await show(true);
    await mount();
    expect(box().checked).toBe(false);
    expect(options()).toEqual(["v1.0.0.1 (latest)"]);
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

describe("Flash other firmware", () => {
  const PASS = "passphrase of node A";
  const place = { search: "", hash: "" };
  type Input = Parameters<typeof runActionType>[1];
  const lastRun = (): [string, Input] => {
    const call = fake.runAction.mock.lastCall as [string, Input] | undefined;
    if (call === undefined) throw new Error("no run");
    return call;
  };
  function go(hash: string): void {
    place.hash = hash;
    windowListeners.get("hashchange")?.(new Event("hashchange"));
  }
  async function settle(): Promise<void> {
    for (let i = 0; i < 4; i++) await flush();
  }
  async function open(id = TESTED): Promise<void> {
    go("#/other");
    key("other-board").value = id;
    key("other-board").dispatch("change");
    await connect();
  }
  async function chooseFile(): Promise<void> {
    fake.pickLocalFirmware.mockResolvedValue({ name: "own.bin", bytes: new Uint8Array(4) });
    key("other-file").click();
    await settle();
  }
  /** A run that saves `bytes` as its backup, then ends as `end` says. */
  function savesThen(byte: number, end: () => Promise<unknown>): void {
    fake.runAction.mockImplementationOnce(async (_tab: string, i: Input) => {
      const saving = i.save(`backup-${String(byte)}.embackup`, new Uint8Array(3).fill(byte));
      await flush();
      need(doc.body.byText("BUTTON", "Save file\u2026"), "save button").click();
      await saving;
      return end();
    });
  }
  async function flashIt(): Promise<void> {
    type("pw1", PASS);
    type("pw2", PASS);
    key("other-go").click();
    await settle();
    await settle();
  }
  const wrote = (): Promise<unknown> => Promise.resolve({ wrote: true, backup: null });
  const stopped = (): Promise<unknown> =>
    Promise.reject(new DeviceError("SERIAL_LOST", "interrupted", "Gone."));

  beforeEach(async () => {
    place.hash = "";
    vi.stubGlobal("location", place);
    await mount();
  });

  it("keeps the connection between the views, with its own title, nav and focus", async () => {
    await pick(TESTED);
    await connect();
    go("#/other");
    expect(doc.title).toBe("Flash other firmware - EmberMesh Flasher");
    expect(doc.activeElement).toBe(byId("other-h"));
    expect(byId("other").textContent).toContain("Runs other firmware now.");
    expect(device().hidden).toBe(true);
    expect(actions().hidden).toBe(true);
    const current = root.all().find((e) => e.attrs.get("aria-current") === "page");
    expect(current?.textContent).toBe("Other firmware");
    go("#/");
    expect(doc.title).toBe("EmberMesh Flasher");
    expect(doc.activeElement).toBe(byId("device-h"));
    expect(byId("other").hidden).toBe(true);
    expect(key("tab-install").attrs.get("aria-selected")).toBe("true");
    expect(fake.createDriver).toHaveBeenCalledTimes(1);
    expect(fake.close).not.toHaveBeenCalled();
  });

  it("opens on this view from the address, and ignores other routes", async () => {
    place.hash = "#/other";
    await mount();
    expect(listShown()).toBe(false);
    expect(byId("other").hidden).toBe(false);
    go("#/backup");
    expect(byId("other").hidden).toBe(false);
  });

  it("flashes the chosen file, says it is done, and puts the first backup back", async () => {
    await open();
    await chooseFile();
    expect(byId("other").textContent).toContain("Fits.");
    savesThen(1, wrote);
    await flashIt();
    expect(lastRun()[0]).toBe("install");
    expect(lastRun()[1].state).toMatchObject({ src: "local", keep: false, backupFirst: true });
    expect(doc.activeElement).toBe(byId("other-done-h"));
    expect(byId("other").textContent).toContain("backup-1.embackup, saved");

    fake.runAction.mockImplementationOnce(wrote);
    key("other-back").click();
    await settle();
    const [tab, i] = lastRun();
    expect(tab).toBe("restore");
    expect(i.state).toMatchObject({ clone: false, rpass: PASS });
    expect(i.state.bk?.bytes).toEqual(new Uint8Array(3).fill(1));
    expect(byId("other-done-h").textContent).toBe("The old firmware is back");
  });

  it("keeps the first backup when a stopped write is run again, and the file and passphrase", async () => {
    await open();
    await chooseFile();
    savesThen(1, stopped);
    await flashIt();
    expect(byId("other").textContent).toContain("own.bin");
    expect(byId("other").textContent).toContain("Keep backup-1.embackup");
    expect(key("pw1").attrs.get("value")).toBe(PASS);
    savesThen(2, wrote);
    key("other-go").click();
    await settle();
    await settle();
    fake.runAction.mockImplementationOnce(stopped);
    key("other-back").click();
    await settle();
    expect(lastRun()[1].state.bk?.bytes).toEqual(new Uint8Array(3).fill(1));
    // Cut short: still there to try again.
    expect(byId("other-done-h").textContent).toBe("The old firmware is not back yet");
    expect(q('[data-key="other-back"]')).not.toBeNull();
  });

  it("forgets the backup, its passphrase and the file on Disconnect", async () => {
    await open();
    await chooseFile();
    savesThen(1, stopped);
    await flashIt();
    key("disconnect").click();
    expect(doc.activeElement).toBe(byId("other-h"));
    await connect();
    expect(byId("other").textContent).not.toContain("backup-1.embackup");
    expect(byId("other").textContent).not.toContain("own.bin");
    expect(key("pw1").attrs.get("value") ?? "").toBe("");
  });

  it("drops the copy once a run of the Install view has changed the node", async () => {
    await open();
    await chooseFile();
    savesThen(1, stopped);
    await flashIt();
    go("#/");
    fake.runAction.mockImplementationOnce(wrote);
    key("go").click();
    await settle();
    go("#/other");
    expect(byId("other").textContent).not.toContain("backup-1.embackup");
  });

  type Read = { name: string; bytes: Uint8Array };
  /** Choose a file that is still being read; the returned functions end the read. */
  function slowFile(): {
    read: (name: string) => Promise<void>;
    fail: (e: Error) => Promise<void>;
  } {
    let resolve: (f: Read) => void = () => undefined;
    let reject: (e: Error) => void = () => undefined;
    fake.pickLocalFirmware.mockReturnValueOnce(
      new Promise<Read>((yes, no) => {
        resolve = yes;
        reject = no;
      }),
    );
    key("other-file").click();
    return {
      read: async (name) => {
        resolve({ name, bytes: new Uint8Array(4) });
        await settle();
      },
      fail: async (e) => {
        reject(e);
        await settle();
      },
    };
  }

  it("keeps the file chosen last when an earlier one is read, or fails, after it", async () => {
    await open();
    const [first, second, third] = [slowFile(), slowFile(), slowFile()];
    await third.read("third.bin");
    expect(byId("other").textContent).toContain("third.bin");
    await first.read("first.bin");
    await second.fail(new Error("unreadable"));
    expect(byId("other").textContent).toContain("third.bin");
    expect(byId("other").textContent).not.toContain("first.bin");
    expect(fake.inspectFile).toHaveBeenCalledTimes(1);
  });

  it("keeps the failure of the file chosen last, and a cancelled choice changes nothing", async () => {
    await open();
    const [first, second] = [slowFile(), slowFile()];
    await second.fail(new Error("unreadable"));
    await first.read("first.bin");
    expect(byId("other").textContent).toContain("unreadable");
    expect(byId("other").textContent).not.toContain("first.bin");
    const [third, closed] = [slowFile(), slowFile()];
    await closed.fail(new FsaError("E_CANCELLED", "Selection cancelled."));
    await third.read("third.bin");
    expect(byId("other").textContent).toContain("third.bin");
  });

  it("puts the old firmware back from the form after a run that stopped part way", async () => {
    await open();
    await chooseFile();
    savesThen(1, stopped);
    await flashIt();
    // Cut short: the form stays, with both ways to go on.
    fake.runAction.mockImplementationOnce(stopped);
    key("other-back").click();
    await settle();
    expect(lastRun()[0]).toBe("restore");
    expect(key("other-go").textContent).toBe("Back up and flash");
    fake.runAction.mockImplementationOnce(wrote);
    key("other-back").click();
    await vi.waitFor(() => {
      expect(byId("other-done-h").textContent).toBe("The old firmware is back");
    });
    expect(lastRun()[1].state).toMatchObject({ clone: false, rpass: PASS });
    expect(lastRun()[1].state.bk?.bytes).toEqual(new Uint8Array(3).fill(1));
    expect(q('[data-key="other-back"]')).toBeNull();
  });

  it("asks for a release on an nRF52840, and shows the picker for it", async () => {
    fake.loadReleaseTags.mockResolvedValue([]);
    await mount();
    fake.createDriver.mockImplementation((board: unknown) => Promise.resolve(nrfDriver(board)));
    const rel = (): FakeElement => need(q(".rel"), "release picker");
    await open("lilygo-techo");
    expect(byId("other-plan").textContent).toContain("needs a tool from an EmberMesh release");
    expect(rel().hidden).toBe(false);
    go("#/other");
    key("disconnect").click();
    await open(TESTED);
    expect(byId("other-plan").textContent).toBe("Choose a firmware file.");
    expect(rel().hidden).toBe(true);
  });

  const RAK = "rak3401-1w";
  /** A page with a RAK3401 that has the old bootloader, and what makes a run pause past it. */
  async function oldBootloader(): Promise<() => Promise<unknown>> {
    const bootloader = {
      name: "OTAFIX",
      version: "0.9.2-OTAFIX2.3-BP1.4",
      boardId: "B",
      softdevice: "S140 6.1.1",
      upstreamUrl: "",
      upstreamSha256: "",
    };
    fake.moreFiles = [{ path: "o.zip", board: RAK, role: null, kind: "otafix-dfu", bootloader }];
    const journal = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => journal.get(k) ?? null,
      setItem: (k: string, v: string) => journal.set(k, v),
      removeItem: (k: string) => journal.delete(k),
    });
    fake.createDriver.mockImplementation((board: unknown) => {
      // The drive as read before the update: the old bootloader.
      const bootInfoText = "UF2 Bootloader 0.6.1\nModel: R\nBoard-ID: B\n";
      return Promise.resolve({
        ...nrfDriver(board),
        bootInfoText,
        bootInfo: parseBootInfo(bootInfoText),
      });
    });
    await mount();
    return () => {
      journal.set(
        JOURNAL_KEY,
        JSON.stringify({ op: "otafix", board: RAK, step: "double-press reset" }),
      );
      return Promise.reject(new OpError("E_OTAFIX_PAUSED", "Paused."));
    };
  }

  it("offers to finish a bootloader update that paused, without connecting again", async () => {
    const pause = await oldBootloader();
    await open(RAK);
    await chooseFile();
    key("other-boot-otafix").dispatch("change");
    savesThen(1, pause);
    await flashIt();
    expect(lastRun()[0]).toBe("bootloader");
    expect(lastRun()[1].state).toMatchObject({ bootChoice: "otafix", blFw: "local" });
    expect(byId("other").textContent).toContain("2. Finish the bootloader update");
    expect(key("other-go").attrs.has("aria-disabled")).toBe(false);
    // Finish comes first.
    expect(q('[data-key="other-back"]')).toBeNull();
  });

  it("names the backup that finishing an update of the Bootloader tab went by", async () => {
    const pause = await oldBootloader();
    await pick(RAK);
    await connect();
    key("tab-bootloader").click();
    type("pw1", PASS);
    type("pw2", PASS);
    fake.runAction.mockImplementationOnce(pause);
    key("go").click();
    await settle();
    go("#/other");
    await chooseFile();
    fake.runAction.mockResolvedValueOnce({ wrote: true, backup: null, earlier: "boot.embackup" });
    await flashIt();
    await vi.waitFor(() => {
      expect(byId("other-done-h").textContent).toBe("The new firmware is on the node");
    });
    expect(byId("other").textContent).toContain("boot.embackup, saved before this run");
    expect(byId("other").textContent).not.toContain("there was no data on the node");
  });

  it("offers it on the Bootloader tab too, without connecting again", async () => {
    const pause = await oldBootloader();
    await pick(RAK);
    await connect();
    key("tab-bootloader").click();
    expect(key("go").textContent).not.toContain("Finish");
    type("pw1", PASS);
    type("pw2", PASS);
    fake.runAction.mockImplementationOnce(pause);
    key("go").click();
    await settle();
    expect(lastRun()[0]).toBe("bootloader");
    expect(key("go").textContent).toContain("Finish bootloader update");
    expect(fake.createDriver).toHaveBeenCalledTimes(1);
  });

  /** As the operation: the backup that is saved next is in the session, read from `deviceId`. */
  function held(i: Input, over: Partial<SessionBackup>, app = 0x20): void {
    const files = new Map([["app.bin", new Uint8Array(8).fill(app)]] as const);
    const b = { board: i.board.id, deviceId: "N1", files, savedSha256: "00", ...over };
    i.session.backups.push(b);
  }
  /** Connect to an nRF52840 and choose a file; the driver, to change what it says. */
  async function openNrf(): Promise<{ deviceId: string | null; mode: string }> {
    let d = { deviceId: null as string | null, mode: "app" };
    fake.createDriver.mockImplementation((board: unknown) => {
      d = Object.assign(nrfDriver(board), d);
      return Promise.resolve(d);
    });
    await open("lilygo-techo");
    await chooseFile();
    return d;
  }
  /** Save a backup of `deviceId`, then begin to write (or not) and end as `end` says. */
  function runs(
    byte: number,
    over: Partial<SessionBackup>,
    writes: boolean,
    end: () => Promise<unknown>,
    app?: number,
  ): void {
    fake.runAction.mockImplementationOnce(async (_tab: string, i: Input) => {
      held(i, over, app);
      const saving = i.save(`backup-${String(byte)}.embackup`, new Uint8Array(3).fill(byte));
      await flush();
      need(doc.body.byText("BUTTON", "Save file\u2026"), "save button").click();
      await saving;
      if (writes) i.ctx.wrote?.();
      return end();
    });
  }
  const declined = (): Promise<unknown> => Promise.reject(new OpError("E_CANCELLED", "Cancelled."));
  async function again(): Promise<void> {
    key("other-go").click();
    await settle();
    await settle();
  }
  const shown = (): string => byId("other").textContent;
  const logged = (): string[] =>
    run()
      .all()
      .map((e) => e.textContent);

  it("keeps the newer backup when the run of the first one wrote nothing", async () => {
    await openNrf();
    runs(1, {}, false, declined);
    await flashIt();
    runs(2, {}, true, wrote);
    await again();
    expect(shown()).toContain("backup-2.embackup brings back the old firmware");
  });

  it("does not let an unverified backup take the place of a verified one", async () => {
    await openNrf();
    runs(1, {}, false, declined);
    await flashIt();
    runs(2, { unverified: "maint" }, true, wrote);
    await again();
    expect(shown()).toContain("backup-1.embackup brings back the old firmware");
  });

  it("keeps the backup of the node that is there after a swap, not the first one", async () => {
    const d = await openNrf();
    d.deviceId = "N1";
    runs(1, {}, true, stopped);
    await flashIt();
    d.deviceId = "N2";
    runs(2, { deviceId: "N2" }, true, wrote);
    await again();
    expect(shown()).toContain("backup-2.embackup brings back the old firmware");
    fake.runAction.mockImplementationOnce(wrote);
    key("other-back").click();
    await settle();
    expect(lastRun()[1].state.bk?.bytes).toEqual(new Uint8Array(3).fill(2));
  });

  /** A run saves B1 and stops before writing; the Backup tab may then save another. */
  async function flashWithTabBackup(savedAgain: boolean): Promise<void> {
    const sha1 = await sha256Hex(new Uint8Array(3).fill(1));
    await open();
    await chooseFile();
    runs(1, { deviceId: "AA:BB:CC:DD:EE:FF", savedSha256: sha1 }, false, declined);
    await flashIt();
    if (savedAgain) {
      go("#/");
      fake.runAction.mockImplementationOnce((_tab: string, i: Input) => {
        held(i, { deviceId: "AA:BB:CC:DD:EE:FF", savedSha256: "another" });
        return Promise.resolve({ wrote: false, backup: null });
      });
      key("tab-backup").click();
      type("pw1", PASS);
      type("pw2", PASS);
      key("go").click();
      await settle();
      go("#/other");
    }
    key("other-tab-backup").click();
    fake.runAction.mockImplementationOnce(wrote);
    key("other-go").click();
    await vi.waitFor(() => {
      expect(byId("other-done-h")).toBeDefined();
    });
    expect(lastRun()[1].state.backupFirst).toBe(false);
  }

  it("drops the kept copy when the run relies on a backup saved after it", async () => {
    await flashWithTabBackup(true);
    expect(shown()).not.toContain("backup-1.embackup");
    expect(shown()).toContain("Restore on the Install page brings back the old firmware");
    expect(q('[data-key="other-back"]')).toBeNull();
  });

  it("keeps the copy when the run relies on that very backup", async () => {
    await flashWithTabBackup(false);
    expect(shown()).toContain("backup-1.embackup brings back the old firmware");
    expect(q('[data-key="other-back"]')).not.toBeNull();
  });

  it.each([
    ["the first run wrote", {}, true],
    ["the newer one is unverified", { unverified: "unknown" }, false],
  ] as const)(
    "keeps the first copy when the run relies on a newer backup, but %s",
    async (_why, over, firstWrote) => {
      await openNrf();
      runs(1, {}, firstWrote, firstWrote ? stopped : declined);
      await flashIt();
      runs(2, { ...over, savedSha256: "another" }, false, declined);
      await again();
      key("other-tab-backup").click();
      fake.runAction.mockImplementationOnce(wrote);
      await again();
      expect(lastRun()[1].state.backupFirst).toBe(false);
      expect(shown()).toContain("backup-1.embackup brings back the old firmware");
      expect(q('[data-key="other-back"]')).not.toBeNull();
    },
  );

  it("drops the kept copy when the run relies on another node's backup, whatever it holds", async () => {
    await openNrf();
    runs(1, {}, false, declined);
    await flashIt();
    go("#/");
    fake.runAction.mockImplementationOnce((_tab: string, i: Input) => {
      held(i, { deviceId: "N2", unverified: "unknown", savedSha256: "another" });
      return Promise.resolve({ wrote: false, backup: null });
    });
    key("tab-backup").click();
    type("pw1", PASS);
    type("pw2", PASS);
    key("go").click();
    await settle();
    go("#/other");
    key("other-tab-backup").click();
    fake.runAction.mockImplementationOnce(wrote);
    key("other-go").click();
    // The page hashes the kept copy first, which takes real time.
    await vi.waitFor(() => {
      expect(byId("other-done-h")).toBeDefined();
    });
    expect(lastRun()[1].state.backupFirst).toBe(false);
    expect(shown()).not.toContain("backup-1.embackup");
    expect(q('[data-key="other-back"]')).toBeNull();
  });

  const MAC = "AA:BB:CC:DD:EE:FF";
  const offer = (): FakeElement | null => q('[data-key="other-tab-backup"]');

  it.each([
    ["a full image", "full", "app", false],
    ["firmware alone", "app", "full", true],
  ] as const)(
    "after %s that stopped, the backup in the tab counts by that, not by the next file",
    async (_what, first, next, offered) => {
      const kind = (k: string): void => {
        fake.inspectFile.mockResolvedValue({ ok: true, kind: k, namesBoard: false, text: "Fits." });
      };
      await open();
      kind(first);
      await chooseFile();
      runs(1, { deviceId: MAC }, true, stopped);
      await flashIt();
      kind(next);
      await chooseFile();
      expect(offer() !== null).toBe(offered);
    },
  );

  it("still knows after Disconnect that the table may be another one, until a new Back up", async () => {
    await open();
    await chooseFile();
    runs(1, { deviceId: MAC }, true, stopped);
    await flashIt();
    expect(offer()).toBeNull();
    key("disconnect").click();
    await settle();
    await open();
    await chooseFile();
    expect(offer()).toBeNull();
    vi.stubGlobal("showSaveFilePicker", () => undefined);
    go("#/");
    fake.runAction.mockImplementationOnce((_tab: string, i: Input) => {
      held(i, { deviceId: MAC });
      return Promise.resolve({ wrote: false, backup: null });
    });
    key("tab-backup").click();
    type("pw1", PASS);
    type("pw2", PASS);
    key("go").click();
    await vi.waitFor(() => {
      expect(logged()).toContain("Finished.");
    });
    go("#/other");
    expect(offer()).not.toBeNull();
  });

  it("offers the backup in the tab only when the newest one was saved, and holds the run to it", async () => {
    await openNrf();
    runs(1, {}, false, declined);
    await flashIt();
    expect(offer()).not.toBeNull();
    fake.runAction.mockImplementationOnce((_tab: string, i: Input) => {
      held(i, { unverified: "unknown", savedSha256: null });
      return declined();
    });
    await again();
    expect(offer()).toBeNull();
    const accepts = lastRun()[1].accepts;
    const b = { board: "b", deviceId: "N1", files: new Map() };
    expect(accepts?.({ ...b, savedSha256: "00" })).toBe(true);
    expect(accepts?.({ ...b, savedSha256: null })).toBe(false);
  });

  it.each([
    ["a download, which the page can't follow", false],
    ["the save dialog", true],
  ])("a backup of the Backup tab saved with %s", async (_how, dialog) => {
    if (dialog) vi.stubGlobal("showSaveFilePicker", () => undefined);
    await open();
    go("#/");
    fake.runAction.mockImplementationOnce(async (_tab: string, i: Input) => {
      const bytes = new Uint8Array(3).fill(7);
      const saving = i.save("tab.embackup", bytes);
      await flush();
      need(doc.body.byText("BUTTON", "Save file\u2026"), "save button").click();
      await saving;
      held(i, { deviceId: MAC, savedSha256: await sha256Hex(bytes) });
      return { wrote: false, backup: null };
    });
    key("tab-backup").click();
    type("pw1", PASS);
    type("pw2", PASS);
    key("go").click();
    await vi.waitFor(() => {
      expect(logged()).toContain("Finished.");
    });
    // The Install tab goes by it either way.
    expect(lastRun()[1].accepts).toBeUndefined();
    go("#/other");
    expect(offer() !== null).toBe(dialog);
  });

  it("keeps the copy with the app when the next backup of the node has none", async () => {
    await openNrf();
    runs(1, { unverified: "unknown" }, false, declined);
    await flashIt();
    runs(2, { unverified: "unknown" }, true, wrote, 0xff);
    await again();
    expect(shown()).toContain("backup-1.embackup puts back the firmware and data");
    fake.runAction.mockImplementationOnce(wrote);
    key("other-back").click();
    await settle();
    expect(lastRun()[1].state.bk?.bytes).toEqual(new Uint8Array(3).fill(1));
  });

  it("does not offer the old firmware when the backup holds none", async () => {
    await openNrf();
    runs(1, { unverified: "blank" }, true, wrote, 0xff);
    await flashIt();
    expect(byId("other-done-h").textContent).toBe("The new firmware is on the node");
    expect(shown()).toContain("backup-1.embackup holds the data that was on the node");
    expect(q('[data-key="other-back"]')).toBeNull();
  });

  it("says what an unverified backup can bring back, also once it has", async () => {
    await openNrf();
    runs(1, { unverified: "unknown" }, true, wrote);
    await flashIt();
    expect(shown()).toContain("a part may be missing");
    fake.runAction.mockImplementationOnce(wrote);
    key("other-back").click();
    await settle();
    expect(byId("other-done-h").textContent).toBe("The backup is back on the node");
    expect(shown()).toContain("couldn't tell whether they were complete");
  });

  it("a way back that is cancelled is harmless only before it has written", async () => {
    await openNrf();
    runs(1, {}, true, wrote);
    await flashIt();
    const advice = "Install: Cancelled. Reconnect it and restore your backup.";
    const closes =
      (writes: boolean) =>
      (_tab: string, i: Input): Promise<never> => {
        if (writes) i.ctx.wrote?.();
        const cause = new UserCancelledError();
        return Promise.reject(new DeviceError("X", "in-bootloader", advice, { cause }));
      };
    fake.runAction.mockImplementationOnce(closes(false));
    key("other-back").click();
    await settle();
    expect(byId("other-done-h").textContent).toBe("The new firmware is on the node");
    fake.runAction.mockImplementationOnce(closes(true));
    key("other-back").click();
    await settle();
    expect(byId("other-done-h").textContent).toBe("The old firmware is not back yet");
    expect(logged()).toContain(advice);
    expect(q('[data-key="other-back"]')).not.toBeNull();
  });

  it("checks the file again without the node's table once a run may have changed it", async () => {
    const espTable = new Uint8Array(4);
    fake.createDriver.mockImplementation((board: unknown) =>
      Promise.resolve({
        board,
        connect: () =>
          Promise.resolve({ firmware: "foreign", deviceId: "AA", facts: [], espTable }),
        close: fake.close,
      }),
    );
    await mount();
    await open();
    await chooseFile();
    expect(fake.inspectFile.mock.lastCall?.slice(2)).toEqual([espTable, true]);
    savesThen(1, declined);
    await flashIt();
    expect(fake.inspectFile).toHaveBeenCalledTimes(1);
    fake.inspectFile.mockResolvedValue({ ok: false, code: "E", text: "Not on this node." });
    runs(2, { deviceId: "AA" }, true, stopped);
    await again();
    expect(fake.inspectFile).toHaveBeenCalledTimes(2);
    expect(fake.inspectFile.mock.lastCall?.slice(2)).toEqual([undefined, true]);
    expect(shown()).toContain("Not on this node.");
    expect(key("other-go").attrs.get("aria-disabled")).toBe("true");
  });

  it.each([
    ["Yes, it is there", true],
    ["No", false],
  ])("a backup that was only downloaded needs the user's word: %s", async (label, goesOn) => {
    fake.saveFile.mockImplementationOnce(async (name, _bytes, arrived) => {
      if ((await arrived?.()) !== true) throw new FsaError("E_NOT_SAVED", "It was not saved.");
      return name;
    });
    await open();
    await chooseFile();
    let saved = false;
    savesThen(1, () => {
      saved = true;
      return wrote();
    });
    await flashIt();
    expect(saved).toBe(false);
    expect(doc.body.textContent).toContain("Look for it in your downloads folder now.");
    need(doc.body.byText("BUTTON", label), label).click();
    await settle();
    await settle();
    expect(saved).toBe(goesOn);
    if (goesOn) expect(byId("other-done-h").textContent).toBe("The new firmware is on the node");
    else expect(logged()).toContain("It was not saved.");
  });

  it("asks that for the Bootloader tab, and not for Back up", async () => {
    for (const [tab, asks] of [
      ["bootloader", true],
      ["backup", false],
    ] as const) {
      await oldBootloader();
      await pick(RAK);
      await connect();
      key(`tab-${tab}`).click();
      type("pw1", PASS);
      type("pw2", PASS);
      savesThen(1, declined);
      key("go").click();
      await vi.waitFor(() => {
        expect(logged()).toContain("Cancelled.");
      });
      expect(typeof fake.saveFile.mock.lastCall?.[2]).toBe(asks ? "function" : "undefined");
    }
  });

  it("does not let a file dropped beside the box open in the browser", () => {
    const drag = (types: string[]): Event & { dataTransfer: { dropEffect: string } } =>
      Object.assign(new Event("dragover", { cancelable: true }), {
        dataTransfer: { types, dropEffect: "copy" },
      });
    for (const [type, types, prevented] of [
      ["dragover", ["Files"], true],
      ["drop", ["Files"], true],
      ["dragover", ["text/plain"], false],
    ] as const) {
      const e = drag([...types]);
      windowListeners.get(type)?.(e);
      expect(e.defaultPrevented).toBe(prevented);
    }
  });
});
