// Which releases the site may offer, decided from the GitHub "list releases" JSON. Shared by the
// browser (src/catalog/releases.ts reads the same-origin proxy of that JSON) and the node scripts.
// Browser-safe: no node: imports. It only chooses WHICH tags to show; it trusts nothing about
// them. The browser still verifies each manifest's signature and every file's size and SHA-256.
//
// A release is offered when it is published (not a draft), carries both manifest.json and
// manifest.json.sig, and its tag has the form vA.B.C.D or vA.B.C.D-rc.N. Pre-releases count.
// Newest first BY VERSION (not by publication time), at most MAX_TAGS, always with the newest final
// release among them. Tags in firmware.json's
// "exclude" and tags below its "minimum" are never offered. The same rule (releaseRefusal) is
// applied by the browser to the tag inside the signed manifest, because the list is not trusted.

export const RELEASE_TAG_RE = /^v[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}(-rc\.[0-9]{1,4})?$/;
export const MAX_TAGS = 10;
const MAX_PAGES = 5;
const PER_PAGE = 100;

/**
 * @typedef {{ tag: string, at: number, hasTools: boolean }} Candidate
 * @typedef {{ exclude: string[], minimum?: string }} FirmwareConfig
 */

/**
 * The version of a release tag: four numbers and an optional release candidate number.
 * @param {string} tag
 * @returns {{ parts: number[], rc: number | null } | null} null when the tag is not a release tag
 */
export function parseTagVersion(tag) {
  if (!RELEASE_TAG_RE.test(tag)) return null;
  const [core = "", rc] = tag.slice(1).split("-rc.");
  return { parts: core.split(".").map(Number), rc: rc === undefined ? null : Number(rc) };
}

/**
 * Orders tags by version, oldest first: by the four numbers, then a final release above its
 * release candidates. A tag that is not a release tag sorts below every release tag.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareTags(a, b) {
  const va = parseTagVersion(a);
  const vb = parseTagVersion(b);
  if (va === null || vb === null) return va === vb ? 0 : va === null ? -1 : 1;
  for (let i = 0; i < 4; i++) {
    const d = (va.parts[i] ?? 0) - (vb.parts[i] ?? 0);
    if (d !== 0) return d;
  }
  return (va.rc ?? Infinity) === (vb.rc ?? Infinity)
    ? 0
    : (va.rc ?? Infinity) < (vb.rc ?? Infinity)
      ? -1
      : 1;
}

/**
 * Whether the tag is a final release: vA.B.C.D, without -rc.N. GitHub's pre-release flag has no say.
 * @param {string} tag
 */
export function isFinalTag(tag) {
  const v = parseTagVersion(tag);
  return v !== null && v.rc === null;
}

/**
 * Why a release must not be used, or null. A tag that is not a release tag is refused too.
 * @param {string} tag
 * @param {{ exclude: readonly string[], minimum?: string | undefined }} cfg
 * @returns {"excluded" | "too-old" | "bad-tag" | null}
 */
export function releaseRefusal(tag, cfg) {
  if (parseTagVersion(tag) === null) return "bad-tag";
  if (cfg.exclude.includes(tag)) return "excluded";
  if (cfg.minimum !== undefined && compareTags(tag, cfg.minimum) < 0) return "too-old";
  return null;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reduces the GitHub release objects to the releases the site may list, newest first.
 * Anything malformed is skipped, never trusted.
 * @param {unknown} releases
 * @returns {Candidate[]}
 */
export function eligibleReleases(releases) {
  if (!Array.isArray(releases)) return [];
  /** @type {Candidate[]} */
  const out = [];
  const seen = new Set();
  for (const r of /** @type {unknown[]} */ (releases)) {
    if (!isRecord(r) || typeof r["tag_name"] !== "string") continue;
    if (r["draft"] !== false) continue;
    const tag = r["tag_name"];
    if (!RELEASE_TAG_RE.test(tag)) continue;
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
  // Newest version first. A release with no usable publication time goes after all the others.
  return out.sort((a, b) => Number(a.at === 0) - Number(b.at === 0) || compareTags(b.tag, a.tag));
}

/**
 * The tags to offer: the candidates (newest first) minus the excluded ones and those below the
 * minimum, at most MAX_TAGS. When that many pre-releases are newer than the newest final release,
 * the final takes the last place: it is the one most people want.
 * @param {readonly Candidate[]} candidates
 * @param {readonly string[]} exclude
 * @param {string | undefined} [minimum]
 * @returns {string[]}
 */
export function offeredTags(candidates, exclude, minimum) {
  const all = candidates
    .filter((c) => releaseRefusal(c.tag, { exclude, minimum }) === null)
    .map((c) => c.tag);
  const out = all.slice(0, MAX_TAGS);
  const final = all.find(isFinalTag);
  if (final !== undefined && !out.includes(final)) out[MAX_TAGS - 1] = final;
  return out;
}

/**
 * @param {string} text contents of firmware.json: {"exclude": string[], "minimum"?: tag}
 * @returns {FirmwareConfig}
 */
export function parseFirmwareConfig(text) {
  /** @type {unknown} */
  let cfg;
  try {
    cfg = JSON.parse(text);
  } catch (e) {
    throw new Error("firmware.json: not valid JSON", { cause: e });
  }
  const keys = isRecord(cfg) ? Object.keys(cfg) : [];
  if (
    !isRecord(cfg) ||
    !keys.every((k) => k === "exclude" || k === "minimum") ||
    !Array.isArray(cfg["exclude"]) ||
    !cfg["exclude"].every((t) => typeof t === "string")
  ) {
    throw new Error('firmware.json: expected {"exclude": string[], "minimum"?: string}');
  }
  const minimum = cfg["minimum"];
  if (minimum === undefined) return { exclude: /** @type {string[]} */ (cfg["exclude"]) };
  if (typeof minimum !== "string" || !RELEASE_TAG_RE.test(minimum)) {
    throw new Error('firmware.json: "minimum" must be a release tag such as v1.19.0.1-rc.5');
  }
  return { exclude: /** @type {string[]} */ (cfg["exclude"]), minimum };
}

/**
 * Lists releases (newest first) with the GitHub API, for node scripts. A failure throws.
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
