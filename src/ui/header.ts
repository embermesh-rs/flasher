// The page header shared by the flasher, the configure page (with its terminal), the Bluetooth
// update page and the backup viewer: brand,
// the links between the pages, and (on the flasher) the release picker.
import { h, svgIcon } from "./dom";
import { VIEW_HREF } from "./view";

const LOGO =
  '<defs><linearGradient id="fl" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#4C1D95"/><stop offset=".55" stop-color="#7C3AED"/><stop offset="1" stop-color="#C4B5FD"/></linearGradient></defs><path d="M32 3C39 14 52 23 52 40C52 52.2 43.1 61 32 61C20.9 61 12 52.2 12 40C12 30.5 17.2 23.6 21.6 18.4C22.4 25.6 25.6 29.6 29.2 31C27.6 21.8 28.6 11.6 32 3Z" fill="url(#fl)"/><g stroke="#F5F3FF" stroke-width="2.4" stroke-linecap="round" fill="none"><path d="M32 50L22 40L32 33L42 40Z"/><path d="M32 33L32 50"/></g><g fill="#F5F3FF"><circle cx="32" cy="50" r="3.6"/><circle cx="22" cy="40" r="3.2"/><circle cx="42" cy="40" r="3.2"/><circle cx="32" cy="33" r="3.2"/></g>';

export type PageId = "install" | "other" | "configure" | "terminal" | "update" | "backup";

const PAGES: readonly { id: PageId; href: string; label: string }[] = [
  { id: "install", href: "/", label: "Install" },
  { id: "other", href: "/#/other", label: "Other firmware" },
  { id: "configure", href: "/configure.html", label: "Configure" },
  { id: "terminal", href: "/configure.html#terminal", label: "Terminal" },
  { id: "update", href: "/update.html", label: "Update over Bluetooth" },
  { id: "backup", href: "/#/backup", label: "Open a T-Deck backup" },
];

/**
 * The links between the pages. The current one is marked with `aria-current="page"`. Install and
 * Other firmware are two views of one page, and so are Configure and Terminal: between them only
 * the hash changes, so that nothing reloads and the open port is kept.
 */
export function pageNav(current: PageId): HTMLElement {
  const hrefOf = (p: (typeof PAGES)[number]): string => {
    if (current === "install" || current === "other") {
      return p.id === "install" || p.id === "other" ? VIEW_HREF[p.id] : p.href;
    }
    const views = current === "configure" || current === "terminal";
    return views && (p.id === "configure" || p.id === "terminal") ? `#${p.id}` : p.href;
  };
  return h(
    "nav",
    { class: "pagenav", "aria-label": "Pages" },
    ...PAGES.map((p) =>
      h(
        "a",
        {
          href: hrefOf(p),
          "aria-current": p.id === current ? "page" : null,
        },
        p.label,
      ),
    ),
  );
}

/**
 * `title` is "h1" on the flasher page and "b" where the page has its own h1.
 * `rel` is the release picker on the flasher.
 */
export function header(
  rel: { readonly element: HTMLElement } | null,
  title: "h1" | "b",
  current: PageId,
): HTMLElement {
  return h(
    "header",
    { class: "band" },
    h(
      "div",
      { class: "wrap top" },
      h(
        "div",
        { class: "brand" },
        svgIcon("0 0 64 64", LOGO),
        h(
          "div",
          {},
          h(title, { class: "brand-name" }, "EmberMesh Flasher"),
          h("br"),
          h("span", {}, "flasher.embermesh.dev"),
        ),
      ),
      pageNav(current),
      rel?.element ?? null,
    ),
  );
}
