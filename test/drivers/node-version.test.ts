import { describe, expect, it } from "vitest";
import {
  compareVersions,
  firmwareText,
  parseRole,
  parseVersionText,
  updateAvailable,
  versionParts,
} from "../../src/drivers/node-version";
import type { NodeVersion } from "../../src/drivers/types";
import { updateHint } from "../../src/ui/update-hint";

const em = (version: string | null, role: string | null = null): NodeVersion => ({
  product: "EmberMesh",
  version,
  build: null,
  role,
});

describe("parseVersionText", () => {
  it("reads the `ver` and observer `get version` forms", () => {
    expect(parseVersionText("EmberMesh v1.19.0.1 (Build: 7 Dec 2026)")).toEqual({
      product: "EmberMesh",
      version: "1.19.0.1",
      build: "7 Dec 2026",
    });
    expect(parseVersionText("EmberMesh v1.19.0.1 (7 Dec 2026)")?.build).toBe("7 Dec 2026");
    expect(parseVersionText("EmberMesh v1.19.0.1")).toEqual({
      product: "EmberMesh",
      version: "1.19.0.1",
      build: null,
    });
    expect(parseVersionText("1.19.0.1")?.version).toBe("1.19.0.1");
    expect(parseVersionText("v1.20.0.2-rc.1")?.version).toBe("1.20.0.2-rc.1");
  });

  it("reads another firmware's version without naming it EmberMesh", () => {
    expect(parseVersionText("v1.17.4 (Build: 24 Nov 2026)")).toEqual({
      product: null,
      version: "1.17.4",
      build: "24 Nov 2026",
    });
  });

  it("refuses errors, control bytes, empty and oversized text", () => {
    expect(parseVersionText("Unknown command")).toBeNull();
    expect(parseVersionText("ERR unknown command (type 'help')")).toBeNull();
    expect(parseVersionText("")).toBeNull();
    expect(parseVersionText("EmberMesh v1.19.0.1\u0007")).toBeNull();
    expect(parseVersionText(`EmberMesh v1.19.0.1 (${"x".repeat(80)})`)).toBeNull();
    expect(parseVersionText("0.1")).toBeNull();
  });
});

describe("parseRole", () => {
  it("maps `get role` replies", () => {
    expect(parseRole("> repeater")).toBe("repeater");
    expect(parseRole("> room_server")).toBe("room_server");
    expect(parseRole("observer")).toBe("observer");
    expect(parseRole("Unknown command")).toBeNull();
    expect(parseRole("> toString")).toBeNull();
    expect(parseRole("")).toBeNull();
  });
});

describe("firmwareText", () => {
  it("shows version and role, or says the version was not reported", () => {
    expect(firmwareText(em("1.19.0.1", "repeater"), "EmberMesh")).toBe(
      "EmberMesh 1.19.0.1 (repeater)",
    );
    expect(firmwareText(em("1.19.0.1", "room_server"), "EmberMesh")).toBe(
      "EmberMesh 1.19.0.1 (room server)",
    );
    expect(firmwareText(em("1.19.0.1"), "EmberMesh")).toBe("EmberMesh 1.19.0.1");
    expect(firmwareText(null, "EmberMesh")).toBe("EmberMesh, version not reported");
    expect(firmwareText(em(null, "sensor"), "EmberMesh")).toBe(
      "EmberMesh (sensor), version not reported",
    );
    expect(firmwareText({ ...em("1.17.4"), product: null }, "EmberMesh")).toBe(
      "Other firmware 1.17.4",
    );
  });
});

describe("version compare", () => {
  it("compares numerically, not as strings", () => {
    expect(versionParts("v1.19.0.1-rc.1")).toEqual([1, 19, 0, 1]);
    expect(versionParts("latest")).toBeNull();
    expect(compareVersions("1.9.0.1", "1.19.0.1")).toBe(-1);
    expect(compareVersions("1.19.0.2", "1.19.0.1")).toBe(1);
    expect(compareVersions("1.19.0", "1.19.0.1")).toBe(-1);
    expect(compareVersions("x", "1.0")).toBeNull();
  });

  it("orders candidates by number, and all of them before the final", () => {
    expect(compareVersions("1.19.0.1-rc.8", "v1.19.0.1-rc.10")).toBe(-1);
    expect(compareVersions("1.19.0.1-rc.10", "v1.19.0.1-rc.8")).toBe(1);
    expect(compareVersions("1.19.0.1-rc.10", "v1.19.0.1")).toBe(-1);
    expect(compareVersions("1.19.0.1", "v1.19.0.1-rc.10")).toBe(1);
    expect(compareVersions("1.19.0.1-rc.8", "v1.19.0.1-rc.8")).toBe(0);
    expect(compareVersions("1.19.0.2-rc.1", "v1.19.0.1")).toBe(1);
    // Not a candidate: only the numbers count.
    expect(compareVersions("1.19.0.1-dev", "v1.19.0.1")).toBe(0);
  });

  it("offers a candidate's node the next candidate and the final, but no candidate to a final", () => {
    expect(updateAvailable(em("1.19.0.1-rc.8"), "v1.19.0.1-rc.10")).toBe(true);
    expect(updateAvailable(em("1.19.0.1-rc.8"), "v1.19.0.1")).toBe(true);
    expect(updateAvailable(em("1.19.0.1-rc.8"), "v1.19.0.1-rc.8")).toBe(false);
    expect(updateAvailable(em("1.19.0.1"), "v1.19.0.2-rc.1")).toBe(false);
    expect(updateHint(em("1.19.0.1"), "v1.19.0.2-rc.1")).toBeNull();
  });

  it("offers an update only for an older EmberMesh", () => {
    expect(updateAvailable(em("1.18.0.1"), "v1.19.0.1")).toBe(true);
    expect(updateAvailable(em("1.19.0.1"), "v1.19.0.1")).toBe(false);
    expect(updateAvailable(em("1.20.0.1"), "v1.19.0.1")).toBe(false);
    expect(updateAvailable(em(null), "v1.19.0.1")).toBe(false);
    expect(updateAvailable({ ...em("1.0.0"), product: null }, "v1.19.0.1")).toBe(false);
    expect(updateAvailable(null, "v1.19.0.1")).toBe(false);
    expect(updateAvailable(em("1.18.0.1"), "not-a-version")).toBe(false);
  });

  it("words the Install tab hint", () => {
    expect(updateHint(em("1.18.0.1", "repeater"), "v1.19.0.1")).toBe(
      "Update available: this node runs EmberMesh 1.18.0.1, older than v1.19.0.1.",
    );
    expect(updateHint(em("1.19.0.2"), "v1.19.0.2")).toBeNull();
    expect(updateHint(em("1.18.0.1"), null)).toBeNull();
    expect(updateHint(undefined, "v1.19.0.1")).toBeNull();
  });

  it("says that a node with the final's number may run a candidate up to rc.7", () => {
    const node = { ...em("1.19.0.1", "repeater"), build: "22 Dec 2026" };
    const hint = updateHint(node, "v1.19.0.1");
    expect(hint).toBe(
      "This node runs EmberMesh 1.19.0.1, built 22 Dec 2026. Pre-releases up to rc.7 reported the same number as the final release. If you are not sure which one it is, installing v1.19.0.1 is safe.",
    );
    expect(hint).not.toMatch(/update/i);
    expect(updateHint({ ...node, build: null }, "v1.19.0.1")).toContain("EmberMesh 1.19.0.1. Pre");
    // It says it is a candidate, the release is one, or no candidate of that version was unmarked.
    expect(updateHint({ ...node, version: "1.19.0.1-rc.8" }, "v1.19.0.1")).toMatch(/^Update/);
    expect(updateHint(node, "v1.19.0.1-rc.7")).toBeNull();
    expect(updateHint({ ...node, version: "1.19.0.2" }, "v1.19.0.2")).toBeNull();
    expect(updateHint({ ...node, product: null }, "v1.19.0.1")).toBeNull();
  });
});
