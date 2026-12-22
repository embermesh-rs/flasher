// Just enough of a DOM for ui/userport.ts and ui/dom.ts: elements with attributes, children,
// text, click listeners, focus and <dialog>. No HTML parsing, so nothing here can run markup.
import { vi } from "vitest";

type Listener = (e: { preventDefault(): void }) => void;

export class FakeElement {
  readonly children: (FakeElement | string)[] = [];
  readonly attrs = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly listeners = new Map<string, Listener[]>();
  parent: FakeElement | null = null;
  disabled = false;
  /** Just enough of CSSStyleDeclaration for the role tiles. */
  readonly style = { setProperty: (): void => undefined };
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
    this.#text = v;
    this.children.length = 0;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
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
  replaceChildren(): void {
    this.children.length = 0;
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
  dispatch(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn({ preventDefault: () => undefined });
  }
  /** A user click: nothing happens on a disabled control. */
  click(): void {
    if (!this.disabled) this.dispatch("click");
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
  all(): FakeElement[] {
    return this.children.flatMap((c) => (typeof c === "string" ? [] : [c, ...c.all()]));
  }
  /** Only the form `[data-key="x"]`, which is all the panels use. */
  querySelector(selector: string): FakeElement | null {
    const key = /^\[data-key="([^"]+)"\]$/.exec(selector)?.[1];
    return key === undefined
      ? null
      : (this.all().find((e) => e.attrs.get("data-key") === key) ?? null);
  }
  querySelectorAll(): FakeElement[] {
    return [];
  }
  byText(tag: string, text: string): FakeElement | undefined {
    return this.all().find((e) => e.tagName === tag && e.textContent === text);
  }
}

export class FakeDocument {
  activeElement: FakeElement | null = null;
  readonly body = new FakeElement("BODY", this);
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
