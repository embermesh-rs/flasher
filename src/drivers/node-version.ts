// The running firmware's version as the node reports it, shared by the drivers and the UI.
//
// EmberMesh's display version is `<MeshCore base>.<EmberMesh revision>`, four numbers
// (embermesh/src/version.rs: FIRMWARE_VERSION = "EmberMesh v1.19.0.1"). The CLI's `ver` reply is
// `"<FIRMWARE_VERSION> (Build: <date>)"` (embermesh/src/cli/common.rs, `ver`); the observer's
// `get version` reply is `"<FIRMWARE_VERSION> (<date>)"` (embermesh/src/roles/observer/cli.rs).
// A release candidate says so (`1.19.0.1-rc.8`) from v1.19.0.1-rc.8 on. Those before it reported
// `1.19.0.1`, as the final does.
import type { NodeVersion } from "./types";

/** Longest text taken from a node: the reply is untrusted and only ever shown as text. */
const MAX_TEXT = 64;

/** Printable ASCII only, at most MAX_TEXT characters; anything else makes it null. */
export function cleanText(s: string): string | null {
  const t = s.trim();
  if (t === "" || t.length > MAX_TEXT || !/^[\x20-\x7e]+$/.test(t)) return null;
  return t;
}

const VERSION_TEXT =
  /^(?:(EmberMesh)\s+)?v?(\d{1,4}(?:\.\d{1,4}){2,3}(?:-[0-9A-Za-z.]{1,16})?)(?:\s*\((?:Build:\s*)?([^()]*)\))?$/;

/**
 * Parse a version text (`EmberMesh v1.19.0.1 (Build: 07 Dec 2026)`, `v1.17.4 (Build: ...)`,
 * `EmberMesh v1.19.0.1 (07 Dec 2026)`). Null when it is not a version (an error reply, say).
 */
export function parseVersionText(
  text: string,
): Pick<NodeVersion, "product" | "version" | "build"> | null {
  const t = cleanText(text);
  if (t === null) return null;
  const m = VERSION_TEXT.exec(t);
  if (m === null) return null;
  const build = m[3] === undefined ? null : cleanText(m[3]);
  return { product: m[1] ?? null, version: m[2] ?? null, build };
}

const ROLES: Readonly<Record<string, string>> = {
  repeater: "repeater",
  room_server: "room server",
  companion: "companion",
  sensor: "sensor",
  observer: "observer",
  kiss: "KISS modem",
};

/** A `get role` reply (`> repeater`, or `observer` on the observer) as a role name, or null. */
export function parseRole(reply: string): string | null {
  const t = cleanText(reply.replace(/^>\s*/, ""));
  return t !== null && Object.hasOwn(ROLES, t) ? t : null;
}

/** The role for display (`room server`, not `room_server`). */
export function roleLabel(role: string): string {
  return Object.hasOwn(ROLES, role) ? (ROLES[role] ?? role) : role;
}

/**
 * The Firmware fact: `EmberMesh 1.19.0.1 (repeater)`. `fallback` names the firmware when no
 * version was reported (`EmberMesh` from the USB ids, say).
 */
export function firmwareText(v: NodeVersion | null | undefined, fallback: string): string {
  const role = v?.role == null ? "" : ` (${roleLabel(v.role)})`;
  if (v?.version == null) return `${fallback}${role}, version not reported`;
  return `${v.product ?? "Other firmware"} ${v.version}${role}`;
}

/** The version that candidates up to rc.7 reported without saying that they were candidates. */
const UNMARKED_CANDIDATES = "1.19.0.1";

/**
 * Whether `release` is the final of the version the node reports, while the node may as well run
 * one of its candidates: up to rc.7 they reported the same number.
 */
export function maybeCandidate(v: NodeVersion | null | undefined, release: string): boolean {
  if (v?.product !== "EmberMesh" || v.version === null) return false;
  return (
    compareVersions(v.version, UNMARKED_CANDIDATES) === 0 &&
    compareVersions(release, UNMARKED_CANDIDATES) === 0
  );
}

/** The numeric parts of a version (`v1.19.0.1-rc.1` gives [1, 19, 0, 1]); null if none. */
export function versionParts(v: string): number[] | null {
  const m = /^v?(\d+(?:\.\d+)*)/.exec(v.trim());
  if (m?.[1] === undefined) return null;
  return m[1].split(".").map(Number);
}

/** The number of a release candidate (`1.19.0.1-rc.8` gives 8), or null. */
export function candidateNumber(v: string): number | null {
  const m = /^v?\d+(?:\.\d+)*-rc\.(\d+)$/.exec(v.trim());
  return m?.[1] === undefined ? null : Number(m[1]);
}

/**
 * -1, 0 or 1 by the numeric parts (a missing part counts as 0), then by release candidate: rc.8 is
 * before rc.10, and both are before the final. Null if either is not a version.
 */
export function compareVersions(a: string, b: string): number | null {
  const x = versionParts(a);
  const y = versionParts(b);
  if (x === null || y === null) return null;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  const rcA = candidateNumber(a) ?? Infinity;
  const rcB = candidateNumber(b) ?? Infinity;
  return rcA === rcB ? 0 : rcA < rcB ? -1 : 1;
}

/**
 * Whether the node runs an EmberMesh older than `release` (a tag like `v1.19.0.1-rc.1` or a
 * manifest version). Only EmberMesh's own version text counts. A candidate is an update only for a
 * node that runs a candidate, never for one on a final.
 */
export function updateAvailable(v: NodeVersion | null | undefined, release: string): boolean {
  if (v?.product !== "EmberMesh" || v.version === null) return false;
  if (candidateNumber(release) !== null && candidateNumber(v.version) === null) return false;
  return compareVersions(v.version, release) === -1;
}
