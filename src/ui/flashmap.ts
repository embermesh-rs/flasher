// The flash-map instrument: regions drawn to scale, lit by what the chosen action does to them.
import { fill, h } from "./dom";
import { formatSize, hex, regionShares, sharesToPx } from "./format";
import { EXT_KEY } from "./rules";
import type { Op, UiBoard, UiRegion } from "./state";

export interface FlashMap {
  readonly element: HTMLElement;
  update(board: UiBoard, ops: Record<string, Op>, busy: boolean): void;
}

const OP_WORD: Record<Op, string> = { read: "read", write: "written", erase: "erased" };
/** A segment narrower than this (px) drops its size label. */
const NARROW_PX = 56;

interface Bar {
  element: HTMLElement;
  segs: HTMLElement[];
  shares: number[];
}

function buildBar(
  regions: readonly UiRegion[],
  ops: Record<string, Op>,
  ext: boolean,
  busy: boolean,
): Bar {
  const shares = regionShares(regions.map((r) => r.end - r.start));
  const segs = regions.map((r, i) => {
    const op = ops[ext ? EXT_KEY : r.name];
    const size = formatSize(r.end - r.start);
    const seg = h(
      "div",
      {
        class: [
          "seg",
          r.kind === "data" ? "data" : "",
          op ?? "",
          op !== undefined && busy ? "busy" : "",
        ]
          .filter(Boolean)
          .join(" "),
        role: "listitem",
        title: `${r.name} ${hex(r.start)}–${hex(r.end)} (${size})`,
      },
      h("b", {}, r.name),
      h("span", { class: "mono sz" }, size),
      op ? h("span", { class: "sr-only" }, `, ${OP_WORD[op]}`) : null,
    );
    // Width is the region's share of the bar, set through CSSOM.
    seg.style.flex = `${String(shares[i] ?? 0)} 1 0`;
    return seg;
  });
  const element = h(
    "div",
    {
      class: ext ? "bar x" : "bar",
      role: "list",
      "aria-label": ext ? "External flash map" : "Internal flash map",
    },
    ...segs,
  );
  return { element, segs, shares };
}

export function createFlashMap(): FlashMap {
  const range = h("span", { class: "mono" });
  const barHost = h("div");
  const extHost = h("div", { class: "ext" });
  const legend = h(
    "div",
    { class: "legend" },
    h("span", {}, h("i", { class: "sw sw-read" }), "Read"),
    h("span", {}, h("i", { class: "sw sw-write" }), "Written"),
    h("span", {}, h("i", { class: "sw sw-erase" }), "Erased"),
    h("span", {}, h("i", { class: "sw sw-data" }), "Node data: identity, keys, contacts"),
  );
  const element = h(
    "div",
    { class: "map" },
    h(
      "div",
      { class: "map-h" },
      h("span", {}, "Internal flash, to scale (small regions widened)"),
      range,
    ),
    barHost,
    extHost,
    legend,
  );

  let bars: Bar[] = [];
  const observer =
    typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(() => {
          markNarrow();
        });

  function markNarrow(): void {
    for (const b of bars) {
      const width = b.element.clientWidth;
      const px = sharesToPx(b.shares, width);
      b.segs.forEach((s, i) => {
        s.classList.toggle("narrow", (px[i] ?? 0) < NARROW_PX);
      });
    }
  }

  return {
    element,
    update(board, ops, busy) {
      const first = board.regions[0];
      const last = board.regions[board.regions.length - 1];
      range.textContent = first && last ? `${hex(first.start)} – ${hex(last.end)}` : "";
      const main = buildBar(board.regions, ops, false, busy);
      fill(barHost, main.element);
      bars = [main];
      if (board.ext) {
        const ext = buildBar(board.ext, ops, true, busy);
        fill(extHost, ext.element);
        bars.push(ext);
      } else {
        fill(extHost);
      }
      observer?.disconnect();
      for (const b of bars) observer?.observe(b.element);
      markNarrow();
    },
  };
}
