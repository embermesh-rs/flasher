import { afterEach, describe, expect, it, vi } from "vitest";
import { G2, TBEAM1W, V3, V4 } from "../../test/esp-boards";
import { FakeDocument } from "../../test/ui/fake-dom";
import { toUiBoard } from "../catalog/boards";
import { modeFact, renderDevicePanel, type DevicePanelDeps } from "./device-panel";

describe("modeFact", () => {
  it("says where the board is while an action has it out of its app", () => {
    expect(modeFact("bootloader", "backup")).toEqual({
      label: "State",
      value: "In its bootloader (backup running)",
    });
    expect(modeFact("maint", "restore")?.value).toBe("In the maint tool (restore running)");
  });

  it("names no action once the run is over, and says nothing while the app runs", () => {
    expect(modeFact("bootloader", null)?.value).toBe("In its bootloader");
    expect(modeFact("app", "backup")).toBeNull();
    expect(modeFact("unknown", null)).toBeNull();
    expect(modeFact(undefined, "backup")).toBeNull();
  });
});

describe("what to know before connecting", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  function text(info: typeof V3, status: "disconnected" | "connected"): string {
    const doc = new FakeDocument();
    vi.stubGlobal("document", doc);
    const el = (): HTMLElement => doc.createElement("div") as unknown as HTMLElement;
    const host = el();
    const deps: DevicePanelDeps = {
      connection: {
        status,
        error: null,
        note: null,
        facts: [],
        stale: false,
        simulated: false,
      },
      releaseTag: null,
      locked: false,
      noFirmware: null,
      firmware: null,
      wipe: null,
      onConnect: () => undefined,
      onDisconnect: () => undefined,
      onChange: () => undefined,
    };
    const board = toUiBoard(info);
    if (board === null) throw new Error(`no page for ${info.name}`);
    renderDevicePanel(host, board, deps);
    return host.textContent;
  }
  it("shows a board's look-alikes, antenna and port notes until it is connected", () => {
    expect(text(V3, "disconnected")).toContain("CP2102 USB to UART Bridge");
    expect(text(V4, "disconnected")).toMatch(/not the V4-R8.*Attach an antenna/s);
    expect(text(V4, "connected")).not.toContain("Before you connect");
  });
  it("names only real look-alikes: same flash size and embedded PSRAM", () => {
    for (const b of [TBEAM1W, G2]) {
      expect(text(b, "disconnected"), b.name).toMatch(/V4-R8.*T-Deck.*RAK3112/);
      expect(text(b, "disconnected"), b.name).not.toContain("Supreme");
    }
  });
});
