// Pure formatting and flash-map geometry.

export const KB = 1024;
export const MB = 1024 * 1024;

export function hex(n: number): string {
  return "0x" + n.toString(16).toUpperCase();
}

export function formatSize(n: number): string {
  if (n >= MB) {
    const v = n / MB;
    return `${Number.isInteger(v) ? v.toFixed(0) : v.toFixed(1)} MB`;
  }
  const k = n / KB;
  return `${Number.isInteger(k) ? k.toFixed(0) : k.toFixed(1)} KB`;
}

/**
 * Share of the bar (0..1, summing to 1) for each region. Proportional to size, except that no
 * region gets less than `minShare`, so small regions stay visible and labelled. The space they
 * take is removed from the larger regions in proportion.
 */
export function regionShares(sizes: readonly number[], minShare = 0.09): number[] {
  const n = sizes.length;
  if (n === 0) return [];
  if (n === 1) return [1];
  if (minShare * n >= 1) return sizes.map(() => 1 / n);
  const clamped = sizes.map((s) => (Number.isFinite(s) && s > 0 ? s : 0));
  const pinned = new Array<boolean>(n).fill(false);
  const shares = new Array<number>(n).fill(0);
  for (let pass = 0; pass <= n; pass++) {
    const pinnedCount = pinned.filter(Boolean).length;
    const room = 1 - pinnedCount * minShare;
    let freeTotal = 0;
    clamped.forEach((s, i) => {
      if (!pinned[i]) freeTotal += s;
    });
    const freeCount = n - pinnedCount;
    let changed = false;
    for (let i = 0; i < n; i++) {
      if (pinned[i]) {
        shares[i] = minShare;
        continue;
      }
      const raw = freeTotal > 0 ? ((clamped[i] ?? 0) / freeTotal) * room : room / freeCount;
      shares[i] = raw;
      if (raw < minShare) {
        pinned[i] = true;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return shares;
}

/**
 * Turn shares into whole pixel widths that add up to exactly `widthPx` (rounded), using the
 * largest-remainder method so no sub-pixel gap or overflow appears.
 */
export function sharesToPx(shares: readonly number[], widthPx: number): number[] {
  const total = Math.max(0, Math.round(widthPx));
  if (shares.length === 0) return [];
  const sum = shares.reduce((a, b) => a + b, 0);
  const exact = shares.map((s) => (sum > 0 ? (s / sum) * total : total / shares.length));
  const px = exact.map((e) => Math.floor(e));
  let left = total - px.reduce((a, b) => a + b, 0);
  const order = exact
    .map((e, i) => ({ i, frac: e - Math.floor(e) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    px[i] = (px[i] ?? 0) + 1;
    left--;
  }
  return px;
}

/** Measured speed of an ESP32-S3 whole-flash read over USB-Serial/JTAG. */
export const ESP_READ_BYTES_PER_SECOND = 145 * KB;

/** Behind a USB-UART bridge at 460800 baud (Heltec V3): an estimate, the line gives 45 KiB/s. */
export const ESP_BRIDGE_READ_BYTES_PER_SECOND = 40 * KB;

/** Seconds to read `bytes` once at an ESP read speed, rounded to the nearest 5 s. */
export function espReadSeconds(bytes: number, perSecond = ESP_READ_BYTES_PER_SECOND): number {
  return Math.max(5, Math.round(bytes / perSecond / 5) * 5);
}

/** "55 s", "1 min 50 s", "2 min". */
export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${String(seconds)} s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s === 0 ? `${String(m)} min` : `${String(m)} min ${String(s)} s`;
}
