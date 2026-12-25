// The two views of the flasher's page. Only the hash tells them apart, so that going from one to the
// other keeps the page, and with it the connected node.

export type ViewId = "install" | "other";

/** The view a location hash shows, or null for a hash that belongs to another page. */
export function viewOf(hash: string): ViewId | null {
  if (hash === "" || hash === "#/") return "install";
  return hash === "#/other" ? "other" : null;
}

export const VIEW_HREF: Record<ViewId, string> = { install: "#/", other: "#/other" };

export const VIEW_TITLE: Record<ViewId, string> = {
  install: "EmberMesh Flasher",
  other: "Flash other firmware - EmberMesh Flasher",
};
