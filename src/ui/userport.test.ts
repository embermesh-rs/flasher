import { describe, expect, it } from "vitest";
import { createUserPort } from "./userport";

describe("pickPort", () => {
  it("refuses an empty filter list before showing anything", async () => {
    await expect(createUserPort().pickPort({ purpose: "x", filters: [] })).rejects.toThrow(
      /at least one device filter/,
    );
  });
});
