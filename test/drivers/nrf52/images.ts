// nRF52840 app images shaped like the real ones, as far as app-proof.ts reads them: the vector
// table at the app base, the startup constants that give the image's end, and the texts that name
// it. Everything else is a byte pattern without a run of erased bytes.

const patterns = new Map<string, Uint8Array>();
function pattern(n: number, seed: number): Uint8Array {
  const key = `${String(n)} ${String(seed)}`;
  const known =
    patterns.get(key) ?? Uint8Array.from({ length: n }, (_, i) => ((i * seed + 11) & 0xff) % 0xfe);
  patterns.set(key, known);
  return known.slice();
}

/** An image linked at `base` whose layout says nothing of its end (Zephyr, Arduino core). */
export function foreignImage(base: number, size: number, seed: number, text = ""): Uint8Array {
  const out = pattern(size, seed);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x2000_2940, true);
  v.setUint32(4, base + 0xf6d, true);
  out.set(new TextEncoder().encode(text), size - 600);
  return out;
}

/** An image as EmberMesh's nRF52840 builds are linked. `text` sits near its end, as it does there. */
export function emImage(base: number, size: number, seed: number, text = ""): Uint8Array {
  const out = foreignImage(base, size, seed, text);
  const v = new DataView(out.buffer);
  const data = 0x18;
  v.setUint32(0, 0x2004_0000, true);
  v.setUint32(4, base + 0x101, true);
  [
    0xe000_ed08,
    base,
    0x2000_02a0,
    0x2000_f2b4,
    0x2003_a000,
    0x2000_0008,
    0x2000_0008 + data,
    base + size - data,
  ].forEach((w, i) => {
    v.setUint32(0x160 + 4 * i, w, true);
  });
  return out;
}

export const APP_TEXT = "EmberMesh v1.19.0.1-rc.7";
export const MAINT_TEXT = "EmberMesh Maint";
/** Texts the apps of the MeshCore family hold (their sources; no binary was at hand). */
export const MESHCORE_TEXT = "meshcore.io /contacts3 MeshCore-";
export const ZEPHCORE_TEXT = "=== ZephCore 1.19.1-zephcore flood.advert.interval";
/** What ZephCore's real flash formatter holds. */
export const FORMATTER_TEXT = "=== ZephCore Flash Formatter ===";

/** Send `img` as a DFU does: the pages it touches are erased, the rest stays. `upTo`: cut off there. */
export function putImage(area: Uint8Array, img: Uint8Array, upTo = img.length): void {
  area.fill(0xff, 0, Math.min(area.length, Math.ceil(img.length / 4096) * 4096));
  area.set(img.subarray(0, upTo));
}
