// The skip link at the top of the page points at #main on every page; its text says which page.

/** The skip link text for the page the location hash selects. */
export function skipLabel(hash: string): string {
  return hash === "#/backup" ? "Skip to content" : "Skip to the flasher";
}
