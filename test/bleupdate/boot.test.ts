// The frame-buster (security review, finding 9): the page refuses to run inside another page.
import { afterEach, describe, expect, it, vi } from "vitest";
import { boot, decideBoot, isFramed } from "../../src/bleupdate/boot";
import { SimDevice } from "../../src/bleupdate/sim";

const mounts = vi.hoisted(() => ({
  framed: vi.fn(),
  unsupported: vi.fn(),
  page: vi.fn(() => () => undefined),
}));

vi.mock("../../src/bleupdate/view", () => ({
  mountFramed: mounts.framed,
  mountUnsupported: mounts.unsupported,
  mountUpdatePage: mounts.page,
}));

afterEach(() => {
  vi.clearAllMocks();
});

const SELF = { name: "self" };
const OTHER = { name: "other" };

describe("isFramed", () => {
  it("is false at the top of a tab", () => {
    expect(isFramed({ top: SELF, self: SELF })).toBe(false);
  });
  it("is true inside another page", () => {
    expect(isFramed({ top: OTHER, self: SELF })).toBe(true);
  });
  it("is true when reading `top` throws", () => {
    const win = {
      get top(): unknown {
        throw new Error("blocked");
      },
      self: SELF,
    };
    expect(isFramed(win)).toBe(true);
  });
});

describe("decideBoot", () => {
  it("framed beats everything, even with Bluetooth", () => {
    expect(decideBoot({ top: OTHER, self: SELF }, true)).toBe("framed");
    expect(decideBoot({ top: OTHER, self: SELF }, false)).toBe("framed");
  });
  it("without Web Bluetooth it is the unsupported card", () => {
    expect(decideBoot({ top: SELF, self: SELF }, false)).toBe("unsupported");
  });
  it("otherwise it runs", () => {
    expect(decideBoot({ top: SELF, self: SELF }, true)).toBe("run");
  });
});

const requested = vi.fn(() => Promise.resolve(new SimDevice()));

function env(top: unknown, self: unknown, demo: boolean): Parameters<typeof boot>[0] {
  const transport = { availability: () => Promise.resolve(true), request: requested };
  return {
    // Only `top`, `self` and `location.href` are read by boot().
    win: {
      top,
      self,
      location: { href: "https://flasher.example/update.html" },
    } as unknown as Window,
    nav: {} as Navigator,
    root: {} as HTMLElement,
    demo: demo
      ? {
          transport,
          inspect: () => {
            throw new Error("unused");
          },
        }
      : null,
  };
}

describe("boot", () => {
  it("framed: shows the framed card, builds no page, and never touches the transport", () => {
    const e = env(OTHER, SELF, true);
    expect(boot(e)).toBe("framed");
    expect(mounts.framed).toHaveBeenCalledOnce();
    expect(mounts.page).not.toHaveBeenCalled();
    expect(requested).not.toHaveBeenCalled();
  });

  it("not framed, no Bluetooth: the unsupported card", () => {
    expect(boot(env(SELF, SELF, false))).toBe("unsupported");
    expect(mounts.unsupported).toHaveBeenCalledOnce();
    expect(mounts.page).not.toHaveBeenCalled();
  });

  it("not framed, with a transport: the page", () => {
    expect(boot(env(SELF, SELF, true))).toBe("run");
    expect(mounts.page).toHaveBeenCalledOnce();
    expect(mounts.framed).not.toHaveBeenCalled();
  });
});
