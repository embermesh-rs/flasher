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
 * equivalent control after a re-render. Controls opt in with `data-key`.
 */
export function snapshotFocus(root: ParentNode = document): () => void {
  const active = document.activeElement;
  const key = active instanceof HTMLElement ? (active.dataset["key"] ?? null) : null;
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

/**
 * A folded section. It stays as the person left it when `host` is rebuilt: the old one is looked
 * up by `key` before it is replaced. `open` forces it open.
 */
export function fold(
  host: ParentNode,
  key: string,
  title: string,
  open: boolean,
  ...children: Child[]
): HTMLDetailsElement {
  const before = host.querySelector<HTMLDetailsElement>(`[data-key="${key}"]`);
  const details = h(
    "details",
    { class: "fold", "data-key": key },
    h("summary", { "data-key": `${key}-summary` }, title),
    ...children,
  );
  details.open = open || before?.open === true;
  return details;
}
