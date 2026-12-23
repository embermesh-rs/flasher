// Just enough of a DOM for ui/userport.ts, ui/dom.ts and the configure page: elements with attributes, children,
// text, click listeners, focus and <dialog>. No HTML parsing, so nothing here can run markup.
import { vi } from "vitest";

type FakeEvent = { preventDefault(): void; key?: string };
type Listener = (e: FakeEvent) => void;

export class FakeElement {
  readonly children: (FakeElement | string)[] = [];
  readonly attrs = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly listeners = new Map<string, Listener[]>();
  parent: FakeElement | null = null;
  disabled = false;
  /** Just enough of CSSStyleDeclaration and DOMTokenList for the flash map. */
  readonly style: Record<string, string> = {};
  readonly classList = { add: (): void => undefined, toggle: (): void => undefined };
  value = "";
  checked = false;
  hidden = false;
  open = false;
  #text: string | null = null;

  constructor(
    readonly tagName: string,
    private readonly doc: FakeDocument,
  ) {}

  get isConnected(): boolean {
    if (this.parent === null) return false;
    return this.parent === this.doc.body || this.parent.isConnected;
  }
  get textContent(): string {
    return (
      this.#text ?? this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("")
    );
  }
  set textContent(v: string) {
    this.#empty();
    this.#text = v;
  }
  #empty(): void {
    for (const c of this.children) if (typeof c !== "string") c.parent = null;
    this.children.length = 0;
    this.#text = null;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name.startsWith("data-")) this.dataset[name.slice(5)] = value;
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  append(...nodes: (FakeElement | string)[]): void {
    for (const n of nodes) {
      if (typeof n !== "string") n.parent = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes: (FakeElement | string)[]): void {
    this.#empty();
    this.append(...nodes);
  }
  replaceWith(node: FakeElement): void {
    const p = this.parent;
    if (p === null) return;
    p.children[p.children.indexOf(this)] = node;
    node.parent = p;
    this.parent = null;
  }
  closest(): null {
    return null;
  }
  remove(): void {
    const p = this.parent;
    if (p === null) return;
    p.children.splice(p.children.indexOf(this), 1);
    this.parent = null;
  }
  addEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  dispatch(type: string, init: { key?: string } = {}): void {
    for (const fn of this.listeners.get(type) ?? [])
      fn({ preventDefault: () => undefined, ...init });
  }
  /** A user click: nothing happens on a disabled control. */
  click(): void {
    if (!this.disabled) this.dispatch("click");
  }
  scrollIntoView(): void {
    // Nothing scrolls here.
  }
  focus(): void {
    this.doc.activeElement = this;
  }
  showModal(): void {
    this.open = true;
  }
  close(): void {
    this.open = false;
  }
  contains(e: FakeElement | null): boolean {
    return e !== null && (e === this || this.contains(e.parent));
  }
  all(): FakeElement[] {
    return this.children.flatMap((c) => (typeof c === "string" ? [] : [c, ...c.all()]));
  }
  /** Only the forms `.x`, `[data-x]` and `[data-x="y"]`, which is all the panels use. */
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    if (/^\.[a-z-]+$/.test(selector))
      return this.all().filter((e) =>
        (e.attrs.get("class") ?? "").split(" ").includes(selector.slice(1)),
      );
    const m = /^\[(data-[a-z-]+)(?:="([^"]*)")?\]$/.exec(selector);
    const name = m?.[1];
    if (name === undefined) return [];
    const want = m?.[2];
    return this.all().filter((e) =>
      want === undefined ? e.attrs.has(name) : e.attrs.get(name) === want,
    );
  }
  byText(tag: string, text: string): FakeElement | undefined {
    return this.all().find((e) => e.tagName === tag && e.textContent === text);
  }
}

export class FakeDocument {
  title = "";
  #active: FakeElement | null = null;
  #wasConnected = false;
  /**
   * As in a browser, the focus falls to the body when its element goes away. An element that was
   * never on the page keeps it: some tests look at a panel on its own.
   */
  get activeElement(): FakeElement | null {
    const a = this.#active;
    return this.#wasConnected && a?.isConnected === false ? this.body : a;
  }
  set activeElement(e: FakeElement | null) {
    this.#active = e;
    this.#wasConnected = e?.isConnected === true;
  }
  readonly body = new FakeElement("BODY", this);
  contains(e: FakeElement | null): boolean {
    return this.body.contains(e);
  }
  createElement(tag: string): FakeElement {
    return new FakeElement(tag.toUpperCase(), this);
  }
  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(tag.toUpperCase(), this);
  }
  importNode(node: FakeElement): FakeElement {
    return node;
  }
  dialogs(): FakeElement[] {
    return this.body.children.filter((c): c is FakeElement => typeof c !== "string");
  }
}

/** Install a fake `document` and the globals userport needs; returns it. Undo with vi.unstubAllGlobals. */
export function installFakeDom(navigator: object): FakeDocument {
  const doc = new FakeDocument();
  vi.stubGlobal("document", doc);
  vi.stubGlobal("HTMLElement", FakeElement);
  // svgIcon parses its markup with DOMParser; the fake has no icon children.
  vi.stubGlobal(
    "DOMParser",
    class {
      parseFromString(): { documentElement: { childNodes: never[] } } {
        return { documentElement: { childNodes: [] } };
      }
    },
  );
  vi.stubGlobal("navigator", navigator);
  return doc;
}

/** Let promise callbacks run. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}
