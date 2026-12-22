import { afterEach, describe, expect, it, vi } from "vitest";
import { installFakeDom, type FakeElement } from "../../test/ui/fake-dom";
import { downloadBytes } from "./download";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("downloadBytes", () => {
  it("clicks a download link on a Blob URL, then removes it and revokes the URL", () => {
    vi.useFakeTimers();
    const doc = installFakeDom({});
    const made: Blob[] = [];
    const revoked: string[] = [];
    vi.stubGlobal("URL", {
      createObjectURL: (b: Blob) => {
        made.push(b);
        return "blob:fake-1";
      },
      revokeObjectURL: (u: string) => revoked.push(u),
    });
    let clicked: FakeElement | null = null;
    const original = doc.createElement.bind(doc);
    doc.createElement = (tag: string): FakeElement => {
      const el = original(tag);
      el.addEventListener("click", () => {
        clicked = el;
      });
      return el;
    };

    downloadBytes("wipe.uf2", new Uint8Array([1, 2, 3]));

    expect(clicked).not.toBeNull();
    const a = clicked as unknown as FakeElement;
    expect(a.tagName).toBe("A");
    expect(a.attrs.get("href")).toBe("blob:fake-1");
    expect(a.attrs.get("download")).toBe("wipe.uf2");
    expect(a.isConnected).toBe(false);
    expect(made[0]?.size).toBe(3);
    expect(revoked).toEqual([]);
    vi.runAllTimers();
    expect(revoked).toEqual(["blob:fake-1"]);
  });
});
