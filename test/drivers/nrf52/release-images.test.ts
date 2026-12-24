// app-proof.ts against real images: every nRF52840 app of a release must prove itself, and the
// tools must be told from an app. Run it for each new em-web (docs/maintaining.md):
//   EM_IMAGES_DIR=/path/to/release npm test -- test/drivers/nrf52/release-images.test.ts
// The folder is searched with its subfolders for DFU packages and tools bundles.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { judgeApp } from "../../../src/drivers/nrf52/app-proof";
import { readDfuZip } from "../../../src/drivers/nrf52/dfupkg";
import { boards } from "../../../src/wasm/em";
import { loadEm } from "../../load-em";
import { APP_TEXT, MAINT_TEXT, emImage } from "./images";
import { dfuZip } from "./fake-nrf";

type Kind = "app" | "maint" | "wipe";
interface Image {
  name: string;
  board: string;
  kind: Kind;
  zip: Uint8Array;
}

/** `<board>_<role>-ota.zip`, `<board>_maint-ota.zip`, `<board>_wipe-ota.zip`; null: none of them. */
function named(file: string): { board: string; kind: Kind } | null {
  const m = /^(?:.*\/)?([a-z0-9_]+)-ota\.zip$/.exec(file);
  if (m === null) return null;
  const stem = (m[1] ?? "").replaceAll("_", "-");
  const board = boards()
    .filter((b) => b.chip === "nRF52840" && stem.startsWith(`${b.name}-`))
    .sort((a, b) => b.name.length - a.name.length)[0];
  if (board === undefined) return null;
  const what = stem.slice(board.name.length + 1);
  return { board: board.name, kind: what === "maint" || what === "wipe" ? what : "app" };
}

/** The files of a tar, by name. */
function* untar(tar: Uint8Array): Generator<[string, Uint8Array]> {
  const text = (at: number, n: number): string =>
    new TextDecoder().decode(tar.subarray(at, at + n)).split("\0")[0] ?? "";
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0;) {
    const size = parseInt(text(at + 124, 12), 8);
    if (!Number.isSafeInteger(size)) throw new Error("not a tar this test can read");
    yield [text(at, 100), tar.subarray(at + 512, at + 512 + size)];
    at += 512 + Math.ceil(size / 512) * 512;
  }
}

function imagesIn(dir: string): Image[] {
  const out: Image[] = [];
  const add = (name: string, zip: Uint8Array): void => {
    const n = named(name);
    if (n !== null) out.push({ name, ...n, zip });
  };
  for (const e of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    const file = path.join(dir, e);
    if (e.endsWith("-ota.zip")) add(e, readFileSync(file));
    if (/embermesh-tools-[^/]*\.tar\.gz$/.test(e)) {
      for (const [n, b] of untar(gunzipSync(readFileSync(file)))) add(`${e}: ${n}`, b);
    }
  }
  return out;
}

/** What `judgeApp` makes of an image alone in the app area, in its bootloader. */
function judged(i: Pick<Image, "board" | "zip">): string {
  const board = boards().find((b) => b.name === i.board);
  if (board === undefined) throw new Error("no board");
  const area = new Uint8Array(board.app.len).fill(0xff);
  area.set(readDfuZip(i.zip).bin);
  const v = judgeApp(area, board.app.addr, false);
  return v.proven ? "app" : v.why;
}

loadEm();
const dir = process.env["EM_IMAGES_DIR"] ?? "";

describe("the check of a release's images", () => {
  it("knows an app, the maint tool and the wipe tool by their file names", () => {
    const base = 0x2_6000;
    const cases = [
      ["rak3401_1w_companion-ota.zip", "app", emImage(base, 90_000, 3, APP_TEXT)],
      ["tools/rak3401_1w_maint-ota.zip", "maint", emImage(base, 30_000, 5, MAINT_TEXT)],
      ["tools/rak3401_1w_wipe-ota.zip", "wipe", emImage(base, 8_000, 7)],
    ] as const;
    for (const [name, kind, bin] of cases) {
      expect(named(name)).toEqual({ board: "rak3401-1w", kind });
      expect(judged({ board: "rak3401-1w", zip: dfuZip(bin) })).toBe(kind);
    }
    expect(named("tools/rak4631_update-otafix-0.9.2.zip")).toBeNull();
    expect(named("heltec_v3_companion.ota")).toBeNull();
  });
});

describe.skipIf(dir === "")(
  `every nRF52840 image in ${dir === "" ? "EM_IMAGES_DIR (not set: no release images checked)" : dir}`,
  () => {
    const found = dir !== "" && existsSync(dir) ? imagesIn(dir) : [];

    it("finds apps, maint tools and wipe tools there", () => {
      expect(new Set(found.map((i) => i.kind))).toEqual(new Set(["app", "maint", "wipe"]));
    });

    it.each(found.map((i) => [i.name, i] as const))("%s", (_, i) => {
      expect(judged(i)).toBe(i.kind);
    });
  },
);
