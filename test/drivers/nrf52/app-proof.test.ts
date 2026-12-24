import { describe, expect, it } from "vitest";
import { judgeApp, noProofText, type NoProof } from "../../../src/drivers/nrf52/app-proof";
import {
  APP_TEXT,
  FORMATTER_TEXT,
  MAINT_TEXT,
  MESHCORE_TEXT,
  ZEPHCORE_TEXT,
  emImage,
  foreignImage,
  putImage,
} from "./images";

const AREA = 0x3_0000;
/** The app bases of the nRF52840 boards (SoftDevice 6 and 7). */
const BASES = [0x2_6000, 0x2_7000];
const PAGE = 4096;

/** The app area with `img` in it, over what `under` left there. */
function area(img: Uint8Array, under?: Uint8Array, upTo?: number): Uint8Array {
  const a = new Uint8Array(AREA).fill(0xff);
  if (under !== undefined) a.set(under);
  putImage(a, img, upTo);
  return a;
}

describe.each(BASES)("judgeApp at 0x%s", (base) => {
  const app = emImage(base, 90_000, 13, APP_TEXT);
  const why = (a: Uint8Array, ran = false): NoProof | null => {
    const v = judgeApp(a, base, ran);
    return v.proven ? null : v.why;
  };

  it("proves a complete EmberMesh app by its bytes, running or not, over any older image", () => {
    const name = "EmberMesh 1.19.0.1-rc.7";
    for (const under of [undefined, emImage(base, 150_000, 3, "EmberMesh v1.18.0.1")]) {
      for (const ran of [false, true]) {
        expect(judgeApp(area(app, under), base, ran)).toEqual({ proven: true, name });
      }
    }
  });

  it("tells the tools of any size from an app, whatever is behind them", () => {
    for (const size of [5_248, 7_552, 24_520, 24_576]) {
      const tool = emImage(base, size, 5, MAINT_TEXT);
      expect(why(area(tool))).toBe("maint");
      expect(why(area(tool, app))).toBe("maint");
      const wipe = emImage(base, size, 5);
      const small = size < 16_384 ? "wipe" : "unknown";
      expect(why(area(wipe))).toBe(small);
      expect(why(area(wipe, app))).toBe(small);
    }
  });

  it("sees a write that was cut off at any point, on erased flash or over an older app", () => {
    const older = emImage(base, 150_000, 3, APP_TEXT);
    const images = [app, emImage(base, 24_520, 5, MAINT_TEXT), emImage(base, 7_552, 5)];
    for (const img of images) {
      for (const n of [512, 1024, PAGE, 5_120, img.length - 700, img.length - 20]) {
        expect(why(area(img, undefined, n))).toBe("cut-off");
        expect(why(area(img, older, n))).toBe("cut-off");
      }
      expect(why(area(img, undefined, 0))).toBe("blank");
      expect(why(area(img, older, 0))).toBe("cut-off");
    }
  });

  it("does not take the image's own last erased bytes for a gap", () => {
    const img = app.slice();
    img.fill(0xff, img.length - 15);
    expect(why(area(img))).toBeNull();
  });

  it("counts MeshCore and ZephCore only when they were seen running", () => {
    for (const [text, name] of [
      [MESHCORE_TEXT, "MeshCore"],
      ["flood.advert.interval", "MeshCore"],
      [ZEPHCORE_TEXT, "ZephCore"],
    ] as const) {
      const a = area(foreignImage(base, 70_000, 9, text), app);
      expect(judgeApp(a, base, true)).toEqual({ proven: true, name });
      expect(judgeApp(a, base, false)).toEqual({ proven: false, why: "not-seen-running", name });
    }
  });

  it("does not take the name behind another tool for the tool's own", () => {
    for (const under of [app, foreignImage(base, 90_000, 9, MESHCORE_TEXT)]) {
      expect(why(area(foreignImage(base, 47_000, 21), under), true)).toBe("unknown");
      // One that fills its last page leaves no gap; ZephCore's say what they are.
      const full = foreignImage(base, 12 * PAGE, 21, FORMATTER_TEXT);
      expect(why(area(full, under), true)).toBe("unknown");
    }
  });

  it("does not trust startup constants that make no sense", () => {
    for (const [at, value] of [
      [4, base + 0x201],
      [0x160, 0],
      [0x164, base + PAGE],
      [0x174, 0x1000],
      [0x178, 0x2000_0000],
      [0x17c, 0xffff_fff0],
    ] as const) {
      const img = app.slice();
      new DataView(img.buffer).setUint32(at, value, true);
      expect(why(area(img))).toBe("not-seen-running");
    }
  });

  it("judges short and odd input", () => {
    expect(why(new Uint8Array(0))).toBe("blank");
    expect(why(new Uint8Array(4))).toBe("unknown");
    expect(why(new Uint8Array(AREA), true)).toBe("unknown");
  });
});

it("says each reason in one short line", () => {
  const all: NoProof[] = ["blank", "maint", "wipe", "cut-off", "not-seen-running", "unknown"];
  const lines = all.map((why) => noProofText({ proven: false, why }));
  expect(new Set(lines).size).toBe(all.length);
  for (const l of lines) expect(l).toMatch(/^The [^\n]+\.$/);
  expect(noProofText({ proven: false, why: "not-seen-running", name: "MeshCore" })).toContain(
    "whether its MeshCore app is complete",
  );
});
