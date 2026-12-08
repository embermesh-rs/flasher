// The Install tab's "update available" line: the connected node's reported EmberMesh version
// against the selected release.
import { updateAvailable } from "../drivers/node-version";
import type { NodeVersion } from "../drivers/types";

/** The hint, or null when there is nothing to say (no version, not EmberMesh, not older). */
export function updateHint(
  v: NodeVersion | null | undefined,
  releaseTag: string | null,
): string | null {
  if (releaseTag === null || v?.version == null || !updateAvailable(v, releaseTag)) return null;
  return `Update available: this node runs EmberMesh ${v.version}, older than ${releaseTag}.`;
}
