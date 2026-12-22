// `inspectOta` (phase5-design.md, I6): check an OTA package's structure, size, app prefix and
// hash, the way the device will, without verifying the signature. The vendored em-web exports it
// from v1.19.0.1-rc.5 on; this adapter checks the shape of what the wasm returns, and throws
// `E_OTA_UNAVAILABLE` for a module without it (a build vendored from an older em-web).
import type { EmError, OtaInspect } from "./types";

export type OtaInspected = OtaInspect;

/** Throws `EmError`-shaped errors with the existing `E_OTA_*` codes. */
export type InspectOta = (pkg: Uint8Array, board: string, role: string) => OtaInspected;

function emError(code: string, message: string): EmError & Error {
  return Object.assign(new Error(message), { code });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function hex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** Check the shape of what the wasm returned; the wasm boundary is the one place types are not given. */
export function normaliseInspected(v: unknown): OtaInspected {
  if (!isRecord(v)) throw emError("E_OTA_FORMAT", "inspectOta returned no result");
  const { board, role, version, bodyOffset, bodyLen, sha256, unsigned } = v;
  const digest = sha256 instanceof Uint8Array ? hex(sha256) : sha256;
  if (
    typeof board !== "string" ||
    typeof role !== "string" ||
    typeof version !== "string" ||
    bodyOffset !== 160 ||
    typeof bodyLen !== "number" ||
    typeof digest !== "string" ||
    !/^[0-9a-f]{64}$/.test(digest) ||
    typeof unsigned !== "boolean"
  ) {
    throw emError("E_OTA_FORMAT", "inspectOta returned an unexpected result");
  }
  return { board, role, version, bodyOffset, bodyLen, sha256: digest, unsigned };
}

/** Build `inspectOta` from the vendored module namespace. */
export function makeInspectOta(mod: object): InspectOta {
  const fn: unknown = "inspectOta" in mod ? mod.inspectOta : undefined;
  if (typeof fn !== "function") {
    return () => {
      throw emError(
        "E_OTA_UNAVAILABLE",
        "this build of the flasher cannot read update files yet (em-web has no inspectOta)",
      );
    };
  }
  return (pkg, board, role) => normaliseInspected(Reflect.apply(fn, mod, [pkg, board, role]));
}
