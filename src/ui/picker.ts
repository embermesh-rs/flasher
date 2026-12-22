// The board list: every board on the page, grouped by maker, with a search box, the boards chosen
// last and a switch that hides the untested ones.
import { fill, h } from "./dom";
import type { Recents } from "./recents";
import { bestHit, flatten, groupByMaker, searchBoards, shortName } from "./search";
import type { UiBoard } from "./state";

export interface BoardList {
  readonly element: HTMLElement;
  /**
   * Show the list afresh, with an empty search, and put focus on `from` (the board just left) or,
   * when it is not listed, on the heading.
   */
  show(from: string | null): void;
}

export function boardTag(b: Pick<UiBoard, "status">): string {
  switch (b.status) {
    case "untested":
      return "Untested";
    case "soon":
      return "Not yet";
    case "experimental":
      return "Experimental";
    case "ok":
      return "";
  }
}

/** The status as a word in a bordered pill, so it never rests on colour alone. */
export function boardPill(b: Pick<UiBoard, "status">): HTMLElement | null {
  const tag = boardTag(b);
  return tag === "" ? null : h("span", { class: "pill" }, tag);
}

const NO_MATCH = "No board matches. Check the spelling, or clear the search to see every board.";
const ONLY_HIDDEN =
  "Only untested boards match, and they are hidden. Untick “Hide untested boards” to see them.";

export function createBoardList(
  boards: readonly UiBoard[],
  recents: Recents,
  onPick: (board: UiBoard) => void,
): BoardList {
  const heading = h("h2", { id: "pick-h", tabindex: "-1" }, "Which board do you have?");
  const input = h("input", {
    type: "search",
    id: "board-q",
    autocomplete: "off",
    spellcheck: "false",
    placeholder: "Name, maker or chip",
    "data-key": "board-q",
  });
  const hide = h("input", { type: "checkbox", id: "hide-untested", "data-key": "hide-untested" });
  const count = h("p", { class: "count", role: "status" });
  const recentHost = h("div", { class: "recent" });
  const groupHost = h("div", { class: "boards" });
  const none = h("p", { class: "none", hidden: true });
  // Said only when Enter picks another board than the first listed.
  const enterHint = h("p", { class: "enter-hint", role: "status" });
  const element = h(
    "section",
    { class: "picking", "aria-labelledby": "pick-h" },
    h(
      "div",
      { class: "pick-head" },
      h("div", {}, heading, h("p", {}, "Pick it first, then plug it in over USB.")),
      h("div", { class: "search" }, h("label", { for: "board-q" }, "Search"), input),
    ),
    h(
      "div",
      { class: "pick-bar" },
      recentHost,
      h("label", { class: "hide-untested" }, hide, "Hide untested boards"),
      count,
      enterHint,
    ),
    groupHost,
    none,
  );

  /** The hit Enter picks, once something was typed (see bestHit). */
  let top: UiBoard | null = null;

  const shown = (b: UiBoard): boolean => !hide.checked || b.status !== "untested";

  function row(b: UiBoard): HTMLElement {
    const name = shortName(b);
    const button = h(
      "button",
      { type: "button", class: b === top ? "board top" : "board", "data-board": b.id },
      h(
        "span",
        { class: "board-name" },
        // The maker is in the group's heading; a screen reader still hears the full name.
        name === b.name ? null : h("span", { class: "sr-only" }, `${b.maker} `),
        name,
      ),
      boardPill(b),
      h("span", { class: "board-chip" }, b.chip),
    );
    button.addEventListener("click", () => {
      onPick(b);
    });
    return h("li", {}, button);
  }

  function drawRecent(searching: boolean): void {
    const found = searching
      ? []
      : recents.get().flatMap((id) => boards.filter((b) => b.id === id && shown(b)));
    recentHost.hidden = found.length === 0;
    fill(
      recentHost,
      h("span", { id: "recent-l" }, "Used last"),
      h(
        "ul",
        { "aria-labelledby": "recent-l" },
        ...found.map((b) => {
          const button = h(
            "button",
            { type: "button", class: "btn small", "data-recent": b.id },
            b.name,
            boardTag(b) === "" ? null : " ",
            boardPill(b),
          );
          button.addEventListener("click", () => {
            onPick(b);
          });
          return h("li", {}, button);
        }),
      ),
    );
  }

  function draw(): void {
    const query = input.value;
    // Punctuation alone is no search.
    const searching = flatten(query) !== "";
    const found = searchBoards(boards, query, boardTag);
    const hits = found.filter(shown);
    top = searching ? bestHit(hits, query) : null;
    enterHint.textContent = top !== null && top !== hits[0] ? `Enter picks ${top.name}.` : "";
    drawRecent(searching);
    fill(
      groupHost,
      ...groupByMaker(hits).map((g, i) =>
        h(
          "section",
          { class: "maker", "aria-labelledby": `maker-${String(i)}` },
          h("h3", { id: `maker-${String(i)}` }, g.maker),
          h("ul", {}, ...g.items.map(row)),
        ),
      ),
    );
    none.hidden = hits.length > 0;
    none.textContent = hits.length > 0 ? "" : found.length > 0 ? ONLY_HIDDEN : NO_MATCH;
    const total = `${String(boards.length)} ${boards.length === 1 ? "board" : "boards"}`;
    count.textContent =
      hits.length === boards.length ? total : `${String(hits.length)} of ${total}`;
  }

  input.addEventListener("input", draw);
  input.addEventListener("keydown", (e) => {
    // Enter that only commits an input method's text picks nothing.
    if (e.key !== "Enter" || e.isComposing || top === null) return;
    e.preventDefault();
    onPick(top);
  });
  hide.addEventListener("change", draw);
  draw();

  return {
    element,
    show(from) {
      input.value = "";
      draw();
      const back = Array.from(groupHost.querySelectorAll<HTMLElement>("[data-board]")).find(
        (e) => e.dataset["board"] === from,
      );
      (back ?? heading).focus();
    },
  };
}
