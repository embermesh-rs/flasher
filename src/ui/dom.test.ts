import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeDom, type FakeDocument, type FakeElement } from "../../test/ui/fake-dom";
import { h, snapshotFocus } from "./dom";

function panels(doc: FakeDocument): { mine: FakeElement; other: FakeElement } {
  const mine = h("div", {}) as unknown as FakeElement;
  const other = h("div", {}) as unknown as FakeElement;
  doc.body.append(mine, other);
  return { mine, other };
}
const link = (): FakeElement =>
  h("button", { "data-key": "report-link" }, "Report") as unknown as FakeElement;

/** The fake has no text fields, so nothing is an instance of this. */
class NoField {
  selectionStart = null;
}

describe("snapshotFocus", () => {
  beforeEach(() => {
    vi.stubGlobal("HTMLInputElement", NoField);
    vi.stubGlobal("HTMLTextAreaElement", NoField);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("puts focus back on the redrawn control", () => {
    const doc = installFakeDom({});
    const { mine } = panels(doc);
    mine.append(link());
    mine.querySelector("[data-key]")?.focus();
    const restore = snapshotFocus(mine as unknown as HTMLElement);
    const again = link();
    mine.replaceChildren(again);
    restore();
    expect(doc.activeElement).toBe(again);
  });

  it("leaves focus alone when it is on a control of the same key elsewhere", () => {
    const doc = installFakeDom({});
    const { mine, other } = panels(doc);
    const focused = link();
    other.append(focused);
    focused.focus();
    const restore = snapshotFocus(mine as unknown as HTMLElement);
    mine.replaceChildren(link());
    restore();
    expect(doc.activeElement).toBe(focused);
  });
});
