// The GitHub workflows, read as text.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const DIR = new URL("../.github/workflows/", import.meta.url);
const read = (name: string): string => readFileSync(new URL(name, DIR), "utf8");

describe("workflows", () => {
  it("audit the npm dependencies on pull requests and every week, and fail from high up", () => {
    const text = read("audit.yml");
    expect(text).toMatch(
      /^on:\n {2}pull_request:\n {2}schedule:\n {4}- cron: "\d+ \d+ \* \* [0-6]"$/m,
    );
    const runs = [...text.matchAll(/^ +run: (.*)$/gm)].map((m) => m[1]);
    expect(runs).toEqual(["npm audit --audit-level=high", "npm audit --audit-level=high"]);
    expect(text).not.toMatch(/continue-on-error|\|\| true/);
  });

  it("pin every action by its commit", () => {
    for (const name of readdirSync(DIR)) {
      const uses = [...read(name).matchAll(/^ *(?:- )?uses: (.*)$/gm)].map((m) => m[1] ?? "");
      for (const u of uses.filter((x) => !x.startsWith("./"))) {
        expect(u, name).toMatch(/^[\w./-]+@[0-9a-f]{40} # v\d/);
      }
    }
  });
});
