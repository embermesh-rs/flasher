// The list of releases the page offers: the GitHub "list releases" JSON as the same-origin
// firmware proxy serves it, and GitHub's latest final release, which that list of ten loses after
// many pre-releases. The list only decides which tags to show. It is not trusted: each
// release's manifest signature and each file's size and SHA-256 are checked (./manifest.ts) before
// a byte reaches a node.
import {
  eligibleReleases,
  isFinalTag,
  offeredTags,
  parseFirmwareConfig,
} from "../../scripts/lib/releases-list.mjs";
import firmware from "../../firmware.json";
import type { ReleasePolicy } from "./manifest";
import { CapExceededError, readBodyCapped } from "./capped";

export type ReleaseListErrorCode = "E_RELEASES_FETCH" | "E_RELEASES_FORMAT";

export class ReleaseListError extends Error {
  code: ReleaseListErrorCode;
  constructor(code: ReleaseListErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ReleaseListError";
    this.code = code;
  }
}

export const RELEASES_URL = "/firmware/releases.json";
/** GitHub's `releases/latest`: one release object, or 404 while there is no final release. */
export const LATEST_URL = "/firmware/latest.json";
/** How long the list waits for the latest final release, which it can do without. */
const LATEST_TIMEOUT_MS = 3000;
/** Ten releases of a few hundred files each: the list grows with every board and role. */
const MAX_LIST_BYTES = 16 * 1024 * 1024;

/** firmware.json: the tags never to offer and the oldest to allow. A malformed file is a build error. */
export function shippedPolicy(): ReleasePolicy {
  return parseFirmwareConfig(JSON.stringify(firmware));
}

/** Fetch and parse one of the two documents, whatever it holds. Rejects with `ReleaseListError`. */
async function fetchJson(url: string, signal: AbortSignal | undefined): Promise<unknown> {
  let body: Uint8Array;
  try {
    const res = await fetch(url, signal ? { signal } : {});
    if (!res.ok) {
      throw new ReleaseListError("E_RELEASES_FETCH", `${url} answered ${String(res.status)}`);
    }
    body = await readBodyCapped(res, MAX_LIST_BYTES);
  } catch (e) {
    if (e instanceof ReleaseListError) throw e;
    if (e instanceof CapExceededError) {
      throw new ReleaseListError("E_RELEASES_FETCH", "the release list is larger than expected", {
        cause: e,
      });
    }
    throw new ReleaseListError("E_RELEASES_FETCH", "could not fetch the release list", {
      cause: e,
    });
  }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    return parsed;
  } catch (e) {
    throw new ReleaseListError("E_RELEASES_FORMAT", "the release list is not valid JSON", {
      cause: e,
    });
  }
}

/**
 * The release tags to offer, newest first, at most ten. Rejects with `ReleaseListError`.
 * `policy` defaults to firmware.json (exclude and minimum); newest by version, not by date.
 *
 * The latest final release is an extra: it is missing while there is none, and a proxy from before
 * this page does not know its path. The list alone then has to do, also when the answer is slow.
 */
export async function loadReleaseTags(
  signal?: AbortSignal,
  policy: ReleasePolicy = shippedPolicy(),
): Promise<string[]> {
  const inTime = AbortSignal.timeout(LATEST_TIMEOUT_MS);
  const [list, latest] = await Promise.all([
    fetchJson(RELEASES_URL, signal),
    fetchJson(LATEST_URL, signal ? AbortSignal.any([signal, inTime]) : inTime).catch(() => null),
  ]);
  if (!Array.isArray(list)) {
    throw new ReleaseListError("E_RELEASES_FORMAT", "the release list is not a list");
  }
  const releases: unknown[] = [...(list as unknown[]), latest];
  return offeredTags(eligibleReleases(releases), policy.exclude, policy.minimum);
}

/**
 * The release to select at first, out of the offered tags (newest first): the newest final, or the
 * newest pre-release while there is no final.
 */
export function defaultTag(tags: readonly string[]): string | undefined {
  return tags.find(isFinalTag) ?? tags[0];
}

/** Whether release candidates can be left out: only beside a final release to use instead. */
export function canHideCandidates(tags: readonly string[]): boolean {
  return tags.some(isFinalTag) && !tags.every(isFinalTag);
}

/** The offered tags the picker lists: without the candidates unless they are asked for. */
export function listedTags(tags: readonly string[], candidates: boolean): string[] {
  return candidates || !canHideCandidates(tags) ? [...tags] : tags.filter(isFinalTag);
}

/**
 * The offered tags as the picker words them. `candidate` is true for a release candidate; the word
 * is in the label too, because not every system shows the colour of an option.
 */
export function tagLabels(
  tags: readonly string[],
): { tag: string; label: string; candidate: boolean }[] {
  const latest = defaultTag(tags);
  return tags.map((tag) => {
    const candidate = !isFinalTag(tag);
    const words = [tag === latest && "latest", candidate && "release candidate"]
      .filter(Boolean)
      .join(", ");
    return { tag, label: words === "" ? tag : `${tag} (${words})`, candidate };
  });
}
