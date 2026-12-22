import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDocument, flush, installFakeDom, type FakeElement } from "../../test/ui/fake-dom";
import { loadEm } from "../../test/load-em";
import { catalogBoards } from "../catalog/boards";
import { mountApp } from "./app";

const fake = vi.hoisted(() => ({
  close: vi.fn(() => Promise.resolve()),
  identify: vi.fn(),
}));

vi.mock("../drivers", () => ({
  createDriver: (board: unknown) =>
    Promise.resolve({
      board,
      connect: () =>
        Promise.resolve({ firmware: "foreign", deviceId: "AA:BB:CC:DD:EE:FF", facts: [] }),
      identify: fake.identify,
      close: fake.close,
    }),
}));
vi.mock("../catalog/releases", () => ({
  loadReleaseTags: () => Promise.resolve(["v1.0.0.1"]),
  shippedPolicy: () => ({}),
}));
/** A release with a companion image for every listed board. */
vi.mock("../catalog/manifest", async (original) => ({
  ...(await original<typeof import("../catalog/manifest")>()),
  loadRelease: (tag: string) =>
    Promise.resolve({
      tag,
      manifest: {
        created: "2026-01-01T00:00:00Z",
        files: catalogBoards().map((b) => ({
          path: `${b.id}.bin`,
          board: b.id,
          role: "companion",
          kind: b.chip === "ESP32-S3" ? "esp-ota" : b.chip === "nRF52840" ? "nrf-dfu" : "nrf54-hex",
        })),
      },
    }),
}));

let doc: FakeDocument;
let root: FakeElement;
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
  vi.stubGlobal("window", { addEventListener: () => undefined });
  vi.stubGlobal("location", { search: "" });
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => stored.set(k, v),
    removeItem: (k: string) => stored.delete(k),
  });
  vi.clearAllMocks();
  await mountApp(root as unknown as HTMLElement);
  await flush();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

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
    const again = doc.createElement("div");
    doc.body.replaceChildren(again);
    root = again;
    await mountApp(root as unknown as HTMLElement);
    await flush();
    key("journal-finish").click();
    expect(device().textContent).toContain("LilyGo T-Echo");
    expect(actions().hidden).toBe(true);
    await connect();
    expect(key("tab-bootloader").attrs.get("aria-selected")).toBe("true");
  });
});
