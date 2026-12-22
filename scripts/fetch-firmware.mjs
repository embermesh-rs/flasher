#!/usr/bin/env node
// For local development and manual verification only. The deployed site does not use it: there,
// a same-origin caching proxy serves the GitHub releases (/firmware/releases.json and
// /firmware/<tag>/<asset>), and the browser verifies what it downloads.
//
// This script verifies the offered releases the same way the browser does (manifest signature
// against the pinned keys, then the size and SHA-256 of every listed file) and, only if all of
// them pass, writes them to public/firmware/ in the layout the proxy serves, so `npm run dev`
// and `npm run preview` can run without the proxy:
//   public/firmware/releases.json              a minimal GitHub "list releases" document
//   public/firmware/<tag>/<asset>              manifest.json, manifest.json.sig, the files the
//                                              manifest lists, and embermesh-tools-<tag>.tar.gz
//                                              (the tools bundle is not unpacked)
// Usage: node scripts/fetch-firmware.mjs [--dry-run] [--fixture-dir DIR] [--allow-placeholder]
//          [--pubkey-hex HEX[,HEX] --ota-key-hex HEX (only with --allow-placeholder)]
// The override flags are for local tests; they are refused when CI is set or in a Docker build.
// Which releases: the newest ones with a manifest and signature (at most 10), minus the "exclude"
// list of firmware.json. With --fixture-dir, the tags are the DIR/<tag>/ directories.
// Env: EM_RELEASE_REPO (default embermesh-rs/embermesh), GITHUB_TOKEN.
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { resolveKeys } from "./lib/keys.mjs";
import {
  assertTag,
  dirSource,
  githubSource,
  isRecord,
  isShippedKind,
  loadVerifiedTag,
} from "./lib/release.mjs";
import {
  compareTags,
  eligibleReleases,
  listGithubReleases,
  MAX_TAGS,
  offeredTags,
  parseFirmwareConfig,
  RELEASE_TAG_RE,
} from "./lib/releases-list.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * @typedef {{ tag: string, publishedAt: string }} Listed a release to mirror, newest first
 */

/**
 * `keys` may be a function so that it is only called (and the placeholder check only applies) when
 * there is something to fetch. With no releases nothing is fetched or trusted.
 * @param {{ root: string, list: readonly Listed[],
 *   keys: { pubkeysHex: string[], otaKeyHex: string } |
 *     (() => Promise<{ pubkeysHex: string[], otaKeyHex: string }>),
 *   makeSource: (tag: string) => import("./lib/release.mjs").AssetSource,
 *   dryRun?: boolean, log?: (s: string) => void }} o
 */
export async function runFetch(o) {
  const log =
    o.log ??
    ((/** @type {string} */ s) => {
      console.log(s);
    });
  for (const r of o.list) assertTag(r.tag);
  if (new Set(o.list.map((r) => r.tag)).size !== o.list.length) throw new Error("duplicate tag");

  const keys = o.list.length === 0 ? null : typeof o.keys === "function" ? await o.keys() : o.keys;

  // Verify everything before writing anything.
  const verified = [];
  for (const r of o.list) {
    if (keys === null) break;
    const source = o.makeSource(r.tag);
    const v = await loadVerifiedTag({
      tag: r.tag,
      source,
      pubkeysHex: keys.pubkeysHex,
      otaKeyHex: keys.otaKeyHex,
      // em-web is for update-em-web.mjs, not the site (see isShippedKind).
      wantKinds: isShippedKind,
    });
    log(`${r.tag}: manifest verified, ${String(v.files.size)} files checked`);
    verified.push({ listed: r, v, prerelease: await source.isPrerelease() });
  }
  if (o.dryRun === true) {
    log("dry run: nothing written");
    return;
  }
  const outRoot = path.join(o.root, "public/firmware");
  await rm(outRoot, { recursive: true, force: true });
  await mkdir(outRoot, { recursive: true });
  const api = [];
  for (const { listed, v, prerelease } of verified) {
    const dir = path.join(outRoot, listed.tag);
    await mkdir(dir, { recursive: true });
    /** @type {Map<string, Uint8Array>} */
    const assets = new Map([
      ["manifest.json", v.manifestBytes],
      ["manifest.json.sig", v.sigBytes],
    ]);
    for (const [p, bytes] of v.files) if (!p.startsWith("tools/")) assets.set(p, bytes);
    if (v.toolsTarball !== null) {
      assets.set(`embermesh-tools-${listed.tag}.tar.gz`, v.toolsTarball);
    }
    for (const [name, bytes] of assets) await writeFile(path.join(dir, name), bytes);
    api.push({
      tag_name: listed.tag,
      name: listed.tag,
      draft: false,
      prerelease,
      published_at: listed.publishedAt,
      assets: [...assets].map(([name, bytes]) => ({ name, size: bytes.length })),
    });
  }
  await writeFile(path.join(outRoot, "releases.json"), `${JSON.stringify(api, null, 2)}\n`);
}

/**
 * The releases the site would offer, from the GitHub API, newest first.
 * @param {{ repo: string, token?: string, exclude: readonly string[], minimum?: string }} o
 * @returns {Promise<Listed[]>}
 */
async function listFromGithub(o) {
  const releases = await listGithubReleases({
    repo: o.repo,
    ...(o.token !== undefined ? { token: o.token } : {}),
  });
  const times = new Map(
    releases.flatMap((r) =>
      isRecord(r) && typeof r["tag_name"] === "string" && typeof r["published_at"] === "string"
        ? [[r["tag_name"], r["published_at"]]]
        : [],
    ),
  );
  return offeredTags(eligibleReleases(releases), o.exclude, o.minimum).map((tag) => ({
    tag,
    publishedAt: times.get(tag) ?? new Date(0).toISOString(),
  }));
}

/**
 * The tags of a fixture directory, newest (highest) first, with dates that keep that order.
 * @param {string} dir
 * @param {readonly string[]} exclude
 * @param {string | undefined} minimum
 * @returns {Promise<Listed[]>}
 */
async function listFromFixtures(dir, exclude, minimum) {
  const names = (await readdir(dir, { withFileTypes: true }))
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter(
      (tag) => !exclude.includes(tag) && (minimum === undefined || compareTags(tag, minimum) >= 0),
    )
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  for (const tag of names) {
    if (!RELEASE_TAG_RE.test(tag)) {
      throw new Error(`fixture tag ${JSON.stringify(tag)} is not a release tag the site offers`);
    }
  }
  return names.slice(0, MAX_TAGS).map((tag, i) => ({
    tag,
    publishedAt: new Date(Date.UTC(2026, 0, 1) + (names.length - i) * 86_400_000).toISOString(),
  }));
}

async function main() {
  const { values } = parseArgs({
    options: {
      "dry-run": { type: "boolean" },
      "fixture-dir": { type: "string" },
      "allow-placeholder": { type: "boolean" },
      "pubkey-hex": { type: "string" },
      "ota-key-hex": { type: "string" },
    },
  });
  const fixture = values["fixture-dir"];
  const repo = process.env["EM_RELEASE_REPO"] ?? "embermesh-rs/embermesh";
  const token = process.env["GITHUB_TOKEN"];
  const { exclude, minimum } = parseFirmwareConfig(
    await readFile(path.join(root, "firmware.json"), "utf8"),
  );
  const list =
    fixture !== undefined
      ? await listFromFixtures(path.resolve(fixture), exclude, minimum)
      : await listFromGithub({
          repo,
          exclude,
          ...(minimum !== undefined ? { minimum } : {}),
          ...(token !== undefined ? { token } : {}),
        });
  await runFetch({
    root,
    list,
    keys: () => resolveKeys(root, values, "fetch-firmware"),
    dryRun: values["dry-run"] === true,
    makeSource: (tag) =>
      fixture !== undefined
        ? dirSource(path.resolve(fixture), tag)
        : githubSource({ repo, tag, ...(token !== undefined ? { token } : {}) }),
  });
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((/** @type {unknown} */ e) => {
    console.error(`fetch-firmware: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
