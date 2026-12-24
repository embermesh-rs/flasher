// The Install tab's line on the connected node's EmberMesh version against the selected release: an
// update is available, or the two may differ although they have the same number.
import { maybeCandidate, updateAvailable } from "../drivers/node-version";
import type { NodeVersion } from "../drivers/types";

/** The hint, or null when there is nothing to say (no version, not EmberMesh, not older). */
export function updateHint(
  v: NodeVersion | null | undefined,
  releaseTag: string | null,
): string | null {
  if (releaseTag === null || v?.version == null) return null;
  if (updateAvailable(v, releaseTag)) {
    return `Update available: this node runs EmberMesh ${v.version}, older than ${releaseTag}.`;
  }
  // The build date is for the reader. It is not compared with the manifest's date, which is later
  // than the build date of the same release.
  if (maybeCandidate(v, releaseTag)) {
    const built = v.build === null ? "" : `, built ${v.build}`;
    return `This node runs EmberMesh ${v.version}${built}. Pre-releases up to rc.7 reported the same number as the final release. If you are not sure which one it is, installing ${releaseTag} is safe.`;
  }
  return null;
}
