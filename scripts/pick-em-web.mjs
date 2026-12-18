#!/usr/bin/env node
// Chooses which release to vendor em-web from, for the em-web-update workflow. It only chooses:
// scripts/update-em-web.mjs then re-verifies that tag and writes the files.
//
// The newest listed release whose signed manifest has an `em-web` entry wins. Each candidate's
// manifest signature is checked against the pinned keys before its content is believed, so a bad
// signature on any release looked at fails the run. Releases older than the winner are not read.
// `changed` is false when vendor/em-web/VENDOR.md already records that tag and archive hash.
// Candidates are the releases fetch-firmware could mirror (published, signed, with a tools
// tarball); firmware.json's "exclude" applies, so a revoked release is never vendored.
// Usage: node scripts/pick-em-web.mjs [--tag TAG]    (--tag: that release only, e.g. a re-run)
// Env: EM_RELEASE_REPO (default embermesh-rs/embermesh), GITHUB_TOKEN, GITHUB_OUTPUT (optional;
// receives tag=<tag> and changed=true|false; neither line is written when nothing has em-web).
import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { resolveKeys } from "./lib/keys.mjs";
import { assertTag, githubSource, loadVerifiedTag } from "./lib/release.mjs";
import {
  eligibleReleases,
  listGithubReleases,
  parseFirmwareConfig,
  releaseRefusal,
} from "./lib/releases-list.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * What vendor/em-web/VENDOR.md records, or nulls (a hand-copied directory records no tag).
 * @param {string} text
 * @returns {{ tag: string | null, archiveSha256: string | null }}
 */
export function parseVendorMd(text) {
  const tag = /^Release tag: (\S+)$/m.exec(text)?.[1] ?? null;
  const sha = /^Archive \S+ sha256: ([0-9a-f]{64})$/m.exec(text)?.[1] ?? null;
  return { tag, archiveSha256: sha };
}

/**
 * @param {{ root: string, candidates: string[],
 *   keys: { pubkeysHex: string[], otaKeyHex: string },
 *   makeSource: (tag: string) => import("./lib/release.mjs").AssetSource,
 *   log?: (s: string) => void }} o candidates newest first
 * @returns {Promise<{ tag: string, changed: boolean } | null>} null when no candidate has em-web
 */
export async function pickEmWeb(o) {
  const log =
    o.log ??
    ((/** @type {string} */ s) => {
      console.log(s);
    });
  for (const tag of o.candidates) {
    assertTag(tag);
    const v = await loadVerifiedTag({
      tag,
      source: o.makeSource(tag),
      pubkeysHex: o.keys.pubkeysHex,
      otaKeyHex: o.keys.otaKeyHex,
      wantKinds: () => false, // manifest only; update-em-web.mjs fetches the archive
    });
    const entries = v.manifest.files.filter((e) => e.kind === "em-web");
    if (entries.length === 0) {
      log(`${tag}: manifest verified, no em-web entry`);
      continue;
    }
    if (entries.length !== 1 || entries[0] === undefined) {
      throw new Error(`${tag}: manifest must list exactly one em-web entry`);
    }
    const vendored = parseVendorMd(
      await readFile(path.join(o.root, "vendor/em-web/VENDOR.md"), "utf8").catch(() => ""),
    );
    const changed = vendored.tag !== tag || vendored.archiveSha256 !== entries[0].sha256;
    log(
      `${tag}: em-web ${entries[0].sha256}; ${changed ? "differs from" : "matches"} vendor/em-web`,
    );
    return { tag, changed };
  }
  return null;
}

async function main() {
  const { values } = parseArgs({ options: { tag: { type: "string" } } });
  const repo = process.env["EM_RELEASE_REPO"] ?? "embermesh-rs/embermesh";
  const token = process.env["GITHUB_TOKEN"];
  const tokenOpt = token !== undefined ? { token } : {};
  const requested = values.tag;
  /** @type {string[]} */
  let candidates;
  if (requested !== undefined && requested !== "") {
    candidates = [requested];
  } else {
    const list = parseFirmwareConfig(await readFile(path.join(root, "firmware.json"), "utf8"));
    const releases = await listGithubReleases({ repo, ...tokenOpt });
    candidates = eligibleReleases(releases)
      .filter((c) => c.hasTools && releaseRefusal(c.tag, list) === null)
      .map((c) => c.tag);
  }
  const keys = await resolveKeys(root, {}, "pick-em-web");
  const r = await pickEmWeb({
    root,
    candidates,
    keys,
    makeSource: (tag) => githubSource({ repo, tag, ...tokenOpt }),
  });
  if (r === null) {
    console.log("pick-em-web: no listed release ships em-web yet; nothing to do");
    return;
  }
  const out = process.env["GITHUB_OUTPUT"];
  if (out !== undefined && out !== "") {
    await appendFile(out, `tag=${r.tag}\nchanged=${String(r.changed)}\n`);
  }
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((/** @type {unknown} */ e) => {
    console.error(`pick-em-web: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
