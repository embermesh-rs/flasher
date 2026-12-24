// scripts/open-em-web-pr.sh with a stand-in for `gh`: which earlier pull requests stop it. Nothing
// here reaches GitHub, and the script ends before it would push: vendor/em-web already matches.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../scripts/open-em-web-pr.sh", import.meta.url));
const TAG = "v1.19.0.2";
interface Pr {
  state: "OPEN" | "CLOSED" | "MERGED";
  isCrossRepository: boolean;
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "em-web-pr-"));
  const vendor = `# em-web\n\nRelease tag: ${TAG}\n`;
  for (const d of ["bin", "files", "repo/vendor/em-web"]) {
    mkdirSync(path.join(dir, d), { recursive: true });
  }
  writeFileSync(path.join(dir, "files/VENDOR.md"), vendor);
  writeFileSync(path.join(dir, "repo/vendor/em-web/VENDOR.md"), vendor);
  // Like the real one: only the fields asked for with --json.
  writeFileSync(
    path.join(dir, "bin/gh"),
    `#!/usr/bin/env node
const fields = process.argv[process.argv.indexOf("--json") + 1].split(",");
const prs = JSON.parse(require("node:fs").readFileSync(process.env.PRS, "utf8"));
console.log(JSON.stringify(prs.map((p) => Object.fromEntries(fields.map((f) => [f, p[f]])))));
`,
    { mode: 0o755 },
  );
  // The setup in the README names no jq, so neither the script nor this stand-in may need it.
  writeFileSync(path.join(dir, "bin/jq"), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
  const git = (...args: string[]): void => {
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
      cwd: path.join(dir, "repo"),
      stdio: "ignore",
    });
  };
  git("init", "--quiet");
  git("add", ".");
  git("commit", "--quiet", "--no-gpg-sign", "--message", "x");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function run(prs: Pr[]): string {
  const list = path.join(dir, "prs.json");
  writeFileSync(list, JSON.stringify(prs));
  return execFileSync("bash", [SCRIPT], {
    cwd: path.join(dir, "repo"),
    encoding: "utf8",
    env: {
      PATH: `${path.join(dir, "bin")}:${process.env["PATH"] ?? ""}`,
      HOME: dir,
      TAG,
      FILES_DIR: path.join(dir, "files"),
      GH_TOKEN: "none",
      GITHUB_REPOSITORY: "owner/name",
      PRS: list,
    },
  });
}

describe("open-em-web-pr.sh", () => {
  const ALONE = /leaving it alone/;
  const WENT_ON = /already matches/;

  it("respects a pull request of this repository that was closed", () => {
    expect(run([{ state: "CLOSED", isCrossRepository: false }])).toMatch(ALONE);
  });
  it("is not stopped by a closed one with the same branch name from a fork", () => {
    expect(run([{ state: "CLOSED", isCrossRepository: true }])).toMatch(WENT_ON);
    expect(run([])).toMatch(WENT_ON);
  });
  it("still sees its own among those from forks", () => {
    const fork: Pr = { state: "OPEN", isCrossRepository: true };
    expect(run([fork, { state: "MERGED", isCrossRepository: false }])).toMatch(ALONE);
  });
});
