// What the Bootloader tab offers for a node, and what each control does.
import { beforeEach, describe, expect, it } from "vitest";
import { flush, installFakeDom, type FakeElement } from "../../test/ui/fake-dom";
import { fakeGdfu } from "../../test/ops/fake-gdfu";
import { loadEm } from "../../test/load-em";
import { setBoardData } from "../catalog/board-data";
import { uiGdfu } from "../catalog/boards";
import { setOtafixEnabled } from "../catalog/policy";
import type { ManifestFile } from "../catalog/types";
import type { AppVerdict } from "../drivers/nrf52/app-proof";
import { bootKindOfVersion, GDFU_RISK_TEXT } from "../drivers/nrf52/hints";
import { setOpsDeps } from "../ops/deps";
import type { JournalEntry } from "../ops/session";
import * as realEm from "../wasm/em";
import { renderActionPanel, type ActionDeps } from "./action-panel";
import { offerBootloader, type BootNode } from "./boot-offer";
import { bootAsksAfterRun, bootChoice, canStart, lightingFor } from "./rules";
import { initialState, type UiBoard, type UiState } from "./state";

setOtafixEnabled(true);

const RAK = "rak3401-1w";
const GDFU = "gdfu-2026.12.3-em1";
const BOARD_ID = "WisBlock-RAK3401-Board";

const file = (kind: string, name: string, version: string, band?: string): ManifestFile => ({
  path: `tools/${kind}-${band ?? ""}.zip`,
  size: 1,
  sha256: "0".repeat(64),
  kind,
  board: RAK,
  role: null,
  bootloader: {
    name,
    version,
    boardId: BOARD_ID,
    softdevice: "S140 6.1.1",
    upstreamUrl: "https://example.invalid/u.uf2",
    upstreamSha256: "a".repeat(64),
    ...(band === undefined ? {} : { band }),
  },
});
const OTAFIX_FILE = file("otafix-dfu", "OTAFIX", "0.9.2-OTAFIX2.3-BP1.4");
const FILES = [
  OTAFIX_FILE,
  file("gdfu-dfu", "GDFU", GDFU, "433"),
  file("gdfu-dfu", "GDFU", GDFU, "915"),
];

const BOARD: UiBoard = {
  id: RAK,
  name: "RAK3401",
  maker: "RAKwireless",
  chip: "nRF52840",
  status: "ok",
  via: "Web Serial",
  idKind: "Device ID",
  deviceId: "",
  firmware: "",
  bootloader: "",
  flash: "1 MiB",
  otafix: "na",
  regions: [],
  ext: null,
  tabs: ["bootloader"],
  roles: ["companion", "repeater"],
  defaultRole: "companion",
  images: {},
  otafixImage: OTAFIX_FILE.path,
  otafixPin: OTAFIX_FILE.bootloader ?? null,
};

const text = (version: string): string =>
  `UF2 Bootloader ${version} lib/nrfx (v2.0.0)\nModel: RAK\nBoard-ID: ${BOARD_ID}\nSoftDevice: S140 version 6.1.1\n`;

/** A drive as the driver reads it: its real text through the real em-web parser. */
function node(version: string, firmware: BootNode["firmware"] = "embermesh"): BootNode {
  const t = text(version);
  const app: AppVerdict =
    firmware === "blank" ? { proven: false, why: "blank" } : { proven: true, name: "EmberMesh" };
  return { firmware, app, drive: { info: realEm.parseBootInfo(t), text: t }, deviceId: null };
}

function offered(n: BootNode, journal: JournalEntry | null = null): UiBoard {
  const out: UiBoard = { ...BOARD, gdfu: uiGdfu(RAK, FILES) };
  offerBootloader(out, FILES, n, journal);
  return out;
}

const state = (patch: Partial<UiState> = {}): UiState => ({
  ...initialState(RAK),
  tab: "bootloader",
  enc: false,
  ...patch,
});

beforeEach(() => {
  loadEm();
  setBoardData([]);
  setOpsDeps({ em: { ...realEm, gdfu: fakeGdfu } });
});

function render(
  board: UiBoard,
  patch: Partial<UiState> = {},
): {
  host: FakeElement;
  updates: Partial<UiState>[];
} {
  installFakeDom({});
  const s = state(patch);
  const updates: Partial<UiState>[] = [];
  const deps = {
    getState: () => s,
    update: (p: Partial<UiState>) => updates.push(p),
    quiet: () => undefined,
    start: () => undefined,
    connected: () => true,
    hasBackup: () => false,
    demo: false,
    releaseLoading: () => false,
    releaseTag: () => null,
    untestedAcked: () => false,
    setUntestedAck: () => undefined,
    copy: () => Promise.resolve(true),
  } as unknown as ActionDeps;
  const host = document.createElement("section") as unknown as FakeElement;
  renderActionPanel(host as unknown as HTMLElement, board, deps);
  return { host, updates };
}

const byKey = (host: FakeElement, key: string): FakeElement | undefined =>
  host.all().find((e) => e.attrs.get("data-key") === key);

describe("which bootloader is offered", () => {
  it("recognises GDFU in what em-web parses from a real INFO_UF2.TXT", () => {
    const info = realEm.parseBootInfo(
      "UF2 Bootloader gdfu-2026.12.3-em1 lib/nrfx (v2.0.0) lib/tinyusb (0.10.1)\r\n" +
        "Model: WisBlock RAK3401\r\nBoard-ID: WisBlock-RAK3401-Board\r\n" +
        "SoftDevice: S140 version 6.1.1\r\nDate: Dec  3 2026\r\n",
    );
    expect(info.version).toBe("UF2 Bootloader gdfu-2026.12.3-em1");
    expect(bootKindOfVersion(info.version)).toBe("gdfu");
    expect(bootKindOfVersion("UF2 Bootloader 0.9.2-OTAFIX2.3-BP1.4")).toBe("otafix");
    expect(bootKindOfVersion("UF2 Bootloader 0.6.1")).toBe("otafix");
  });

  it("never lets the preselection replace an installed GDFU", () => {
    // With GDFU packages, GDFU is preselected. Without them, OTAFIX is shown but not chosen.
    const b: UiBoard = { ...BOARD, gdfu: null };
    offerBootloader(b, [OTAFIX_FILE], node(GDFU), null);
    b.otafixBlock = null;
    expect(b.runsGdfu).toBe(true);
    expect(canStart(b, state())).toBe(false);
    expect(canStart(b, state({ bootChoice: "otafix" }))).toBe(true);
    const { host } = render(b);
    expect(byKey(host, "boot-otafix")?.attrs.has("checked")).toBe(false);
    expect(byKey(host, "go")?.disabled).toBe(true);
    expect(host.textContent).toContain("Choose OTAFIX above to replace GDFU.");
    expect(host.textContent).toContain("LoRa radio updates stop working");
  });

  it("drops the run's choices after it, keeping only a GDFU choice", () => {
    const s = state({ bootChoice: "otafix", blBand: "915", blAck: true, blReinstall: true });
    const cleared = { bootChoice: null, blBand: null, blAck: false, blReinstall: false };
    expect(bootAsksAfterRun(s)).toEqual(cleared);
    expect(bootAsksAfterRun({ ...s, bootChoice: "gdfu" })).toEqual({
      ...cleared,
      bootChoice: "gdfu",
    });
  });

  it("preselects OTAFIX, or GDFU on a node that runs it", () => {
    expect(bootChoice(offered(node("0.6.1")), state())).toBe("otafix");
    expect(bootChoice(offered(node("gdfu-2026.1.0")), state())).toBe("gdfu");
    expect(bootChoice(offered(node("0.6.1")), state({ bootChoice: "gdfu" }))).toBe("gdfu");
  });

  it("says what GDFU's check found", () => {
    const states = (v: string): unknown => offered(node(v)).gdfu?.packages["915"]?.offer;
    expect(states("0.6.1")).toEqual({ state: "ok" });
    expect(states(GDFU)).toEqual({ state: "same" });
    expect(states("gdfu-2027.1.0")).toMatchObject({ state: "newer" });
    expect(states("gdfu-x")).toMatchObject({ state: "refused" });
  });

  it("has no GDFU with an em-web without its rules, and OTAFIX is as before", () => {
    setOpsDeps({ em: { ...realEm, gdfu: null } });
    const b: UiBoard = { ...BOARD, gdfu: null };
    offerBootloader(b, FILES, node("0.6.1"), null);
    expect(b.gdfu ?? null).toBeNull();
    expect(b.otafix).toBe("stock");
    const { host } = render(b);
    expect(byKey(host, "boot-gdfu")).toBeUndefined();
    expect(byKey(host, "band-915")).toBeUndefined();
  });

  it("locks the choice to the bootloader a stopped run was installing", () => {
    const stopped: JournalEntry = { op: "otafix", board: RAK, step: "wipe", boot: "gdfu" };
    const g = offered(node(GDFU, "blank"), stopped);
    expect(g.lockedBoot).toBe("gdfu");
    expect(g.otafixFinish ?? false).toBe(false);
    expect(bootChoice(g, state({ bootChoice: "otafix" }))).toBe("gdfu");
    expect(byKey(render(g).host, "boot-otafix")).toBeUndefined();

    const old: JournalEntry = { op: "otafix", board: RAK, step: "wipe" };
    const o = offered(node("0.9.2-OTAFIX2.3-BP1.4", "blank"), old);
    expect(o.lockedBoot).toBe("otafix");
    expect(o.gdfu?.finish).toBe(false);
  });

  it("finishes a run found without a drive as the journalled bootloader", () => {
    const n: BootNode = { firmware: "unknown", app: null, drive: null, deviceId: null };
    const g = offered(n, { op: "otafix", board: RAK, step: "wipe", boot: "gdfu" });
    expect(g.gdfu?.finish).toBe(true);
    expect(g.lockedBoot).toBe("gdfu");
    expect(canStart(g, state())).toBe(true);
  });
});

describe("the GDFU controls", () => {
  const picked = (patch: Partial<UiState> = {}): Partial<UiState> => ({
    bootChoice: "gdfu",
    blBand: "915",
    blAck: true,
    ...patch,
  });

  it("keeps Go off until a band is picked and the untested box ticked", () => {
    const b = offered(node("0.6.1"));
    expect(canStart(b, state(picked()))).toBe(true);
    expect(canStart(b, state(picked({ blBand: null })))).toBe(false);
    expect(canStart(b, state(picked({ blAck: false })))).toBe(false);

    const { host } = render(b, picked({ blBand: null }));
    const go = byKey(host, "go");
    expect(go?.disabled).toBe(true);
    expect(go?.attrs.get("aria-describedby")).toContain("bl-why");
    expect(host.textContent).toContain("Choose a radio band.");
    expect(byKey(host, "band-915")?.attrs.has("checked")).toBe(false);
    expect(byKey(host, "band-433")?.attrs.has("checked")).toBe(false);
    // The release has no 868 package.
    expect(byKey(host, "band-868")).toBeUndefined();
  });

  it("labels its controls and says what each choice is for", () => {
    const { host, updates } = render(
      offered(node("0.6.1")),
      picked({ blBand: null, blAck: false }),
    );
    const groups = host.all().filter((e) => e.attrs.get("role") === "radiogroup");
    expect(groups.map((g) => g.attrs.get("aria-labelledby"))).toEqual(
      expect.arrayContaining(["boot-l", "band-l"]),
    );
    for (const key of ["boot-otafix", "boot-gdfu", "band-915", "bl-ack"]) {
      expect(byKey(host, key)?.parent?.tagName).toBe("LABEL");
    }
    expect(host.textContent).toContain("Updates over Bluetooth from a phone nearby.");
    expect(host.textContent).toContain("so for repeaters and not for companions");
    expect(host.textContent).toContain("what is legal where you are");
    expect(host.textContent).toContain("Not tested on this board");
    expect(host.textContent).toContain("needs an SWD probe to recover");
    expect(host.textContent).toContain("waits for an update over the LoRa radio");
    expect(host.textContent).not.toContain("Bluetooth update mode");
    expect(host.textContent).toContain(GDFU_RISK_TEXT);
    const band = byKey(host, "band-915");
    band?.dispatch("change");
    expect(updates).toContainEqual({ blBand: "915" });
  });

  it("asks no acknowledgement on a tested board", () => {
    const b = offered(node("0.6.1"));
    if (b.gdfu) b.gdfu.tested = true;
    expect(byKey(render(b, picked()).host, "bl-ack")).toBeUndefined();
    expect(canStart(b, state(picked({ blAck: false })))).toBe(true);
  });

  it("offers a reinstall for the same version, and nothing for a newer one", async () => {
    const same = offered(node(GDFU));
    expect(canStart(same, state(picked()))).toBe(false);
    expect(canStart(same, state(picked({ blReinstall: true })))).toBe(true);
    const before = render(same, picked()).host;
    expect(before.textContent).toContain("Reinstall to change the radio band");
    expect(before.textContent).not.toContain("This wipes the node");
    expect(lightingFor(same, "bootloader", state(picked()))).toEqual({});
    expect(render(same, picked({ blReinstall: true })).host.textContent).toContain(
      "This wipes the node",
    );
    await flush();

    const newer = offered(node("gdfu-2027.1.0"));
    expect(canStart(newer, state(picked({ blReinstall: true })))).toBe(false);
    const host = render(newer, picked()).host;
    expect(host.textContent).toContain("Nothing to do.");
    expect(byKey(host, "bl-reinstall")).toBeUndefined();
  });

  it("shows the check's refusal", () => {
    const b = offered(node("gdfu-x"));
    expect(render(b, picked()).host.textContent).toContain("Unreadable gdfu version.");
    expect(canStart(b, state(picked()))).toBe(false);
  });
});
