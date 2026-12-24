// Small DOM helpers. All text goes in as text nodes or attributes, never as HTML.

export type Child = Node | string | null | false | undefined;
export type Attrs = Record<string, string | number | boolean | null | undefined>;

function applyAttrs(el: Element, attrs: Attrs): void {
  for (const [name, value] of Object.entries(attrs)) {
    if (value === false || value === null || value === undefined) continue;
    el.setAttribute(name, value === true ? "" : String(value));
  }
}

function append(el: Element, children: Child[]): void {
  for (const c of children) {
    if (c === null || c === false || c === undefined) continue;
    el.append(c);
  }
}

/** Create an HTML element. `attrs` are set as attributes (true = present, false/null = absent). */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  applyAttrs(el, attrs);
  append(el, children);
  return el;
}

const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * Build an `<svg>` from trusted, static inner markup (icon constants in this repo).
 * It is parsed as XML into a detached document and imported node by node; no HTML parser, no
 * `innerHTML`. Never pass user or device data here.
 */
export function svgIcon(viewBox: string, inner: string, attrs: Attrs = {}): SVGSVGElement {
  const doc = new DOMParser().parseFromString(
    `<svg xmlns="${SVG_NS}" viewBox="${viewBox}">${inner}</svg>`,
    "image/svg+xml",
  );
  const parsed = doc.documentElement;
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("aria-hidden", "true");
  applyAttrs(svg, attrs);
  for (const node of Array.from(parsed.childNodes)) {
    svg.append(document.importNode(node, true));
  }
  return svg;
}

/** Remove every child and add the new ones. */
export function fill(el: Element, ...children: Child[]): void {
  el.replaceChildren();
  append(el, children);
}

/**
 * Remember which keyed control has focus, and give a function that puts focus back on the
 * equivalent control after a re-render. Controls opt in with `data-key`. Focus outside `root` is
 * left alone, also when a control there has the same key.
 */
export function snapshotFocus(root: ParentNode = document): () => void {
  const active = document.activeElement;
  const key =
    active instanceof HTMLElement && root.contains(active) ? (active.dataset["key"] ?? null) : null;
  if (key === null) return () => undefined;
  const sel =
    active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
      ? { start: active.selectionStart, end: active.selectionEnd }
      : null;
  return () => {
    const next = Array.from(root.querySelectorAll<HTMLElement>("[data-key]")).find(
      (e) => e.dataset["key"] === key,
    );
    if (next === undefined) return;
    next.focus({ preventScroll: true });
    if (
      sel !== null &&
      next instanceof HTMLInputElement &&
      sel.start !== null &&
      sel.end !== null
    ) {
      try {
        next.setSelectionRange(sel.start, sel.end);
      } catch {
        // Input types without a selection (checkbox, radio) throw; nothing to restore.
      }
    }
  };
}

/** How each host's folded sections were last seen, also while a tab does not show one. */
const folds = new WeakMap<ParentNode, Map<string, boolean>>();

/** Let the folded sections of `host` start afresh. */
export function forgetFolds(host: ParentNode): void {
  folds.delete(host);
}

/**
 * A folded section. It stays as the person left it when `host` is rebuilt, also after a rebuild
 * without it: the ones in `host` are noted by `key` before they are replaced. `open` is how it
 * starts when the person has not seen it yet.
 */
export function fold(
  host: ParentNode,
  key: string,
  title: string,
  open: boolean,
  ...children: Child[]
): HTMLDetailsElement {
  const seen = folds.get(host) ?? new Map<string, boolean>();
  folds.set(host, seen);
  for (const old of host.querySelectorAll<HTMLDetailsElement>("[data-fold]")) {
    const oldKey = old.dataset["fold"];
    if (oldKey !== undefined) seen.set(oldKey, old.open);
  }
  const details = h(
    "details",
    { class: "fold", "data-key": key, "data-fold": key },
    h("summary", { "data-key": `${key}-summary` }, title),
    ...children,
  );
  details.open = seen.get(key) ?? open;
  return details;
}

/**
 * A passphrase field: type="text" masked by CSS (class "secret"), because Chrome's password
 * manager offers to save anything of type="password" and autocomplete="off" does not stop it.
 */
export function secretAttrs(): Record<string, string> {
  return {
    type: "text",
    class: "secret",
    autocomplete: "off",
    autocapitalize: "off",
    spellcheck: "false",
  };
}
