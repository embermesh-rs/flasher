import { describe, expect, it } from "vitest";
import { modeFact } from "./device-panel";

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
