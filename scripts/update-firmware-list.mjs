#!/usr/bin/env node
// Rewrites firmware.json from the signed releases of the firmware repository, so a new release
// reaches the site without a hand edit. It only chooses WHICH tags to list; it trusts nothing about
// them. `node scripts/fetch-firmware.mjs` then verifies every listed tag against the pinned keys
// and fails on any mismatch, and the caller must not publish if it does.
//
// A release is listed when it is published (not a draft) and carries both manifest.json and
// manifest.json.sig. Pre-releases count. Newest first, at most MAX_TAGS. `tools` is the newest listed
// tag whose release has embermesh-tools-<tag>.tar.gz. A tag in the optional "exclude" array of
// firmware.json is never listed (the way to revoke a release that still exists upstream; a release
// that was deleted upstream drops out by itself).
// Usage: node scripts/update-firmware-list.mjs [--dry-run]
// Env: EM_RELEASE_REPO (default embermesh-rs/embermesh), GITHUB_TOKEN, GITHUB_OUTPUT (optional;
// receives changed=true|false; the commit message is built from firmware.json by the publishing job).
import { appendFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { assertTag, isRecord } from "./lib/release.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const MAX_TAGS = 10;
const MAX_PAGES = 5;
const PER_PAGE = 100;

/**
 * @typedef {{ tags: string[], tools: string | null, exclude: string[] }} FirmwareList
 * @typedef {{ tag: string, at: number, hasTools: boolean }} Candidate
 */

/**
 * Reduces the GitHub release objects to the releases the site may list, newest first.
 * Anything malformed is skipped, never trusted.
 * @param {unknown[]} releases
 * @returns {Candidate[]}
 */
export function eligibleReleases(releases) {
  /** @type {Candidate[]} */
  const out = [];
  const seen = new Set();
  for (const r of releases) {
    if (!isRecord(r) || typeof r["tag_name"] !== "string") continue;
    if (r["draft"] !== false) continue;
    const tag = r["tag_name"];
    try {
      assertTag(tag);
    } catch {
      continue;
    }
    if (seen.has(tag) || !Array.isArray(r["assets"])) continue;
    const names = new Set(
      /** @type {unknown[]} */ (r["assets"]).flatMap((a) =>
        isRecord(a) && typeof a["name"] === "string" ? [a["name"]] : [],
      ),
    );
    if (!names.has("manifest.json") || !names.has("manifest.json.sig")) continue;
    const when = Date.parse(typeof r["published_at"] === "string" ? r["published_at"] : "");
    seen.add(tag);
    out.push({
      tag,
      at: Number.isNaN(when) ? 0 : when,
      hasTools: names.has(`embermesh-tools-${tag}.tar.gz`),
    });
  }
  // Stable sort: equal timestamps keep the API's order (newest first).
  return out.sort((a, b) => b.at - a.at);
}

/**
 * @param {FirmwareList} current
 * @param {unknown[]} releases GitHub release objects
 * @returns {FirmwareList}
 */
export function computeList(current, releases) {
  const exclude = new Set(current.exclude);
  const listed = eligibleReleases(releases).filter((c) => !exclude.has(c.tag));
  const top = listed.slice(0, MAX_TAGS);
  const tools = top.find((c) => c.hasTools)?.tag ?? null;
  return { tags: top.map((c) => c.tag), tools, exclude: current.exclude };
}

/**
 * Serialises like `prettier --write` (printWidth 100) so the file passes `npm run lint`:
 * one line when it fits, otherwise the object expanded and a too-long array one tag per line.
 * @param {FirmwareList} list
 */
export function formatList(list) {
  const fields = [
    ["tags", list.tags],
    ["tools", list.tools],
    ...(list.exclude.length > 0 ? [["exclude", list.exclude]] : []),
  ];
  const one = `{ ${fields.map(([k, v]) => `"${String(k)}": ${JSON.stringify(v)}`.replaceAll('","', '", "')).join(", ")} }`;
  if (one.length <= 100) return `${one}\n`;
  const lines = fields.map(([k, v]) => {
    const flat = `  "${String(k)}": ${JSON.stringify(v).replaceAll('","', '", "')}`;
    if (!Array.isArray(v) || flat.length + 1 <= 100) return flat;
    return `  "${String(k)}": [\n${v.map((t) => `    ${JSON.stringify(t)}`).join(",\n")}\n  ]`;
  });
  return `{\n${lines.join(",\n")}\n}\n`;
}

/**
 * @param {string} text contents of firmware.json
 * @returns {FirmwareList}
 */
export function parseList(text) {
  /** @type {unknown} */
  const cfg = JSON.parse(text);
  if (
    !isRecord(cfg) ||
    !Array.isArray(cfg["tags"]) ||
    !cfg["tags"].every((t) => typeof t === "string") ||
    (typeof cfg["tools"] !== "string" && cfg["tools"] !== null)
  ) {
    throw new Error("firmware.json: expected {tags: string[], tools: string | null}");
  }
  const exclude = cfg["exclude"] ?? [];
  if (!Array.isArray(exclude) || !exclude.every((t) => typeof t === "string")) {
    throw new Error("firmware.json: exclude must be a string array");
  }
  return {
    tags: /** @type {string[]} */ (cfg["tags"]),
    tools: /** @type {string | null} */ (cfg["tools"]),
    exclude: /** @type {string[]} */ (exclude),
  };
}

/**
 * @param {FirmwareList} before
 * @param {FirmwareList} after
 */
export function commitMessage(before, after) {
  const added = after.tags.filter((t) => !before.tags.includes(t));
  const removed = before.tags.filter((t) => !after.tags.includes(t));
  if (added.length > 0) return `chore(firmware): mirror ${added.join(", ")}`;
  if (removed.length > 0) return `chore(firmware): drop ${removed.join(", ")}`;
  return "chore(firmware): update tools release";
}

/**
 * @param {{ root: string, listReleases: () => Promise<unknown[]>, dryRun?: boolean,
 *   log?: (s: string) => void }} o
 * @returns {Promise<{ changed: boolean, message: string }>}
 */
export async function runUpdate(o) {
  const log =
    o.log ??
    ((/** @type {string} */ s) => {
      console.log(s);
    });
  const file = path.join(o.root, "firmware.json");
  const before = parseList(await readFile(file, "utf8"));
  const after = computeList(before, await o.listReleases());
  const text = formatList(after);
  const changed =
    JSON.stringify([before.tags, before.tools]) !== JSON.stringify([after.tags, after.tools]);
  if (!changed) {
    log("firmware.json is up to date");
    return { changed: false, message: "" };
  }
  const message = commitMessage(before, after);
  log(`${message}\n${text}`);
  if (o.dryRun !== true) await writeFile(file, text);
  return { changed: true, message };
}

/**
 * Lists releases (newest first) with the GitHub API. A failure throws: the file is then left
 * alone, so an outage or rate limit can never empty the list.
 * @param {{ repo: string, token?: string, fetchFn?: typeof fetch }} o
 * @returns {Promise<unknown[]>}
 */
export async function listGithubReleases(o) {
  const fetchFn = o.fetchFn ?? fetch;
  /** @type {Record<string, string>} */
  const headers = {
    "User-Agent": "embermesh-flasher-build",
    "X-GitHub-Api-Version": "2022-11-28",
    Accept: "application/vnd.github+json",
  };
  if (o.token !== undefined && o.token !== "") headers["Authorization"] = `Bearer ${o.token}`;
  /** @type {unknown[]} */
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await fetchFn(
      `https://api.github.com/repos/${o.repo}/releases?per_page=${String(PER_PAGE)}&page=${String(page)}`,
      { headers },
    );
    if (!res.ok) throw new Error(`GitHub releases of ${o.repo}: HTTP ${String(res.status)}`);
    /** @type {unknown} */
    const body = await res.json();
    if (!Array.isArray(body)) throw new Error("unexpected GitHub releases response");
    /** @type {unknown[]} */
    const items = body;
    all.push(...items);
    if (items.length < PER_PAGE) return all;
  }
  return all;
}

async function main() {
  const { values } = parseArgs({ options: { "dry-run": { type: "boolean" } } });
  const repo = process.env["EM_RELEASE_REPO"] ?? "embermesh-rs/embermesh";
  const token = process.env["GITHUB_TOKEN"];
  const r = await runUpdate({
    root,
    dryRun: values["dry-run"] === true,
    listReleases: () => listGithubReleases({ repo, ...(token !== undefined ? { token } : {}) }),
  });
  const out = process.env["GITHUB_OUTPUT"];
  if (out !== undefined && out !== "") {
    await appendFile(out, `changed=${String(r.changed)}\n`);
  }
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((/** @type {unknown} */ e) => {
    console.error(`update-firmware-list: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
