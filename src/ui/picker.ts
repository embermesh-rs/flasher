// Searchable board picker: an ARIA combobox with a listbox popup, operable by keyboard.
import { fill, h, svgIcon } from "./dom";
import { groupByChip, searchBoards } from "./search";
import type { UiBoard } from "./state";

export interface Picker {
  readonly element: HTMLElement;
  /** Show this board's name as the committed value (or empty for none). */
  setCurrent(board: UiBoard | null): void;
  setDisabled(disabled: boolean): void;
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

const SEARCH_ICON = '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>';

export function createPicker(boards: readonly UiBoard[], onPick: (board: UiBoard) => void): Picker {
  const input = h("input", {
    type: "search",
    id: "board-q",
    class: "pick-input",
    role: "combobox",
    "aria-expanded": "false",
    "aria-controls": "board-list",
    "aria-autocomplete": "list",
    "aria-label": "Board",
    autocomplete: "off",
    spellcheck: "false",
    placeholder: `Search ${String(boards.length)} boards: name, maker or chip`,
    "data-key": "picker",
  });
  const list = h("ul", {
    class: "plist",
    id: "board-list",
    role: "listbox",
    "aria-label": "Boards",
    hidden: true,
  });
  const element = h(
    "div",
    { class: "pick" },
    svgIcon("0 0 24 24", SEARCH_ICON, { class: "pick-ic" }),
    input,
    list,
  );

  let current: UiBoard | null = null;
  let committed = "";
  let hits: UiBoard[] = [];
  let cursor = 0;
  let open = false;

  const optionId = (b: UiBoard): string => `board-opt-${b.id}`;

  function draw(): void {
    // Until the user types, show everything; the committed name in the box is not a query.
    const q = input.value === committed ? "" : input.value;
    hits = searchBoards(boards, q, boardTag);
    cursor = Math.min(cursor, Math.max(hits.length - 1, 0));
    if (hits.length === 0) {
      fill(
        list,
        h(
          "li",
          { class: "none", role: "presentation" },
          `No board matches "${q.trim()}". More boards are coming; ask on the issue tracker.`,
        ),
      );
      input.removeAttribute("aria-activedescendant");
    } else {
      fill(
        list,
        ...groupByChip(hits).flatMap((g) => [
          h("li", { class: "grp", role: "presentation" }, g.chip),
          ...g.items.map((b) => {
            const tag = boardTag(b);
            const li = h(
              "li",
              {
                role: "option",
                id: optionId(b),
                "aria-selected": String(hits[cursor] === b),
                "data-board": b.id,
              },
              h("span", {}, b.name),
              // The word sits in a bordered pill, so the status never rests on colour alone.
              h(
                "small",
                {},
                b.maker,
                tag === "" ? null : " · ",
                tag === "" ? null : h("span", { class: "pill" }, tag),
              ),
            );
            return li;
          }),
        ]),
      );
      const active = hits[cursor];
      if (active) {
        input.setAttribute("aria-activedescendant", optionId(active));
        list
          .querySelector(`#${CSS.escape(optionId(active))}`)
          ?.scrollIntoView({ block: "nearest" });
      }
    }
    list.hidden = false;
    open = true;
    input.setAttribute("aria-expanded", "true");
  }

  function close(): void {
    list.hidden = true;
    open = false;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    input.value = committed;
  }

  function choose(b: UiBoard): void {
    close();
    onPick(b);
  }

  input.addEventListener("focus", () => {
    input.select();
    hits = searchBoards(boards, "", boardTag);
    cursor = Math.max(
      hits.findIndex((b) => b === current),
      0,
    );
    draw();
  });
  input.addEventListener("input", () => {
    cursor = 0;
    draw();
  });
  input.addEventListener("keydown", (e) => {
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        if (open) cursor = Math.min(cursor + 1, hits.length - 1);
        draw();
        break;
      case "ArrowUp":
        e.preventDefault();
        cursor = Math.max(cursor - 1, 0);
        draw();
        break;
      case "Enter": {
        const b = hits[cursor];
        if (open && b) {
          e.preventDefault();
          choose(b);
        }
        break;
      }
      case "Escape":
        if (open) {
          e.preventDefault();
          close();
        }
        break;
    }
  });
  input.addEventListener("blur", close);
  // Keep focus in the input while the pointer works the list; the click then picks.
  list.addEventListener("mousedown", (e) => {
    e.preventDefault();
  });
  list.addEventListener("click", (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;
    const li = target.closest<HTMLElement>("[data-board]");
    const b = boards.find((x) => x.id === li?.dataset["board"]);
    if (b) choose(b);
  });

  return {
    element,
    setCurrent(b) {
      current = b;
      committed = b?.name ?? "";
      input.value = committed;
    },
    setDisabled(d) {
      input.disabled = d;
    },
  };
}
