// The backup passphrase is eight words joined with "-". People type or paste it with spaces,
// capitals, line breaks or typographic dashes, so it is normalised before it is used.

/** Unicode hyphens and dashes that a paste can bring instead of "-". */
const DASHES = /[‐-―−]/g;

/** Lowercase words joined with "-"; any run of whitespace or dashes is one separator. */
export function normalizePassphrase(input: string): string {
  return input
    .normalize("NFKC")
    .replace(DASHES, "-")
    .toLowerCase()
    .split(/[\s-]+/)
    .filter((w) => w !== "")
    .join("-");
}

/** How many words the passphrase has (the firmware writes eight). */
export function wordCount(normalized: string): number {
  return normalized === "" ? 0 : normalized.split("-").length;
}
