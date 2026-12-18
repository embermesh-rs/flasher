// The list of releases the page offers: the GitHub "list releases" JSON as the same-origin
// firmware proxy serves it. The list only decides which tags to show. It is not trusted: each
// release's manifest signature and each file's size and SHA-256 are checked (./manifest.ts) before
// a byte reaches a node.
import {
  eligibleReleases,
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
const MAX_LIST_BYTES = 4 * 1024 * 1024;

/** firmware.json: the tags never to offer and the oldest to allow. A malformed file is a build error. */
export function shippedPolicy(): ReleasePolicy {
  return parseFirmwareConfig(JSON.stringify(firmware));
}

/**
 * The release tags to offer, newest first, at most ten. Rejects with `ReleaseListError`.
 * `policy` defaults to firmware.json (exclude and minimum); newest by version, not by date.
 */
export async function loadReleaseTags(
  signal?: AbortSignal,
  policy: ReleasePolicy = shippedPolicy(),
): Promise<string[]> {
  let body: Uint8Array;
  try {
    const res = await fetch(RELEASES_URL, signal ? { signal } : {});
    if (!res.ok) {
      throw new ReleaseListError(
        "E_RELEASES_FETCH",
        `${RELEASES_URL} answered ${String(res.status)}`,
      );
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
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch (e) {
    throw new ReleaseListError("E_RELEASES_FORMAT", "the release list is not valid JSON", {
      cause: e,
    });
  }
  if (!Array.isArray(parsed)) {
    throw new ReleaseListError("E_RELEASES_FORMAT", "the release list is not a list");
  }
  return offeredTags(eligibleReleases(parsed), policy.exclude, policy.minimum);
}
