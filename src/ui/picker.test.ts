import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeDom, type FakeDocument, type FakeElement } from "../../test/ui/fake-dom";
import { createBoardList, type BoardList } from "./picker";
import { createRecents, type Recents } from "./recents";
import type { UiBoard } from "./state";

const board = (
  id: string,
  maker: string,
  name: string,
  status: UiBoard["status"] = "ok",
): UiBoard => ({ id, maker, name, status, chip: "nRF52840" }) as unknown as UiBoard;

const BOARDS = [
  board("t1", "Heltec", "Heltec Mesh Node T1"),
  board("deck", "LilyGo", "LilyGo T-Deck", "untested"),
  board("echo", "LilyGo", "LilyGo T-Echo"),
  board("soon", "Acme", "Acme Widget", "soon"),
];

let doc: FakeDocument;
let recents: Recents;
let picked: string[];
let list: BoardList;
let root: FakeElement;

beforeEach(() => {
  doc = installFakeDom({});
  recents = createRecents(null);
  picked = [];
  mount();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function mount(): void {
  list = createBoardList(BOARDS, recents, (b) => picked.push(b.id));
  root = list.element as unknown as FakeElement;
}
const byKey = (key: string): FakeElement => {
  const el = root.querySelector(`[data-key="${key}"]`);
  if (el === null) throw new Error(`no ${key}`);
  return el;
};
function need(el: FakeElement | null | undefined, what: string): FakeElement {
  if (el === null || el === undefined) throw new Error(`no ${what}`);
  return el;
}
const rows = (): string[] =>
  root.querySelectorAll("[data-board]").map((e) => e.dataset["board"] ?? "");
const row = (id: string): FakeElement => need(root.querySelector(`[data-board="${id}"]`), id);
const find = (cls: string): FakeElement =>
  need(
    root.all().find((e) => e.attrs.get("class") === cls),
    cls,
  );
const count = (): string => find("count").textContent;
const none = (): FakeElement => find("none");
const type = (q: string): void => {
  byKey("board-q").value = q;
  byKey("board-q").dispatch("input");
};
const hideUntested = (on: boolean): void => {
  byKey("hide-untested").checked = on;
  byKey("hide-untested").dispatch("change");
};
const enter = (): void => {
  byKey("board-q").dispatch("keydown", { key: "Enter" });
};

describe("board list", () => {
  it("shows every board under its maker, with the maker dropped from the shown name", () => {
    expect(rows()).toEqual(["soon", "t1", "deck", "echo"]);
    expect(
      root
        .all()
        .filter((e) => e.tagName === "H3")
        .map((e) => e.textContent),
    ).toEqual(["Acme", "Heltec", "LilyGo"]);
    // The full name stays for a screen reader; the maker part is not shown.
    const hidden = row("t1")
      .all()
      .find((e) => e.attrs.get("class") === "sr-only");
    expect(hidden?.textContent).toBe("Heltec ");
    expect(row("t1").textContent).toContain("Heltec Mesh Node T1");
    expect(row("t1").textContent).toContain("nRF52840");
    expect(count()).toBe("4 boards");
  });

  it("marks untested boards and other statuses with a word", () => {
    expect(row("deck").textContent).toContain("Untested");
    expect(row("soon").textContent).toContain("Not yet");
    expect(row("echo").textContent).not.toContain("Untested");
  });

  it("searches as you type, counts, and says when nothing matches", () => {
    type("tdeck");
    expect(rows()).toEqual(["deck"]);
    expect(count()).toBe("1 of 4 boards");
    type("zzz");
    expect(rows()).toEqual([]);
    expect(count()).toBe("0 of 4 boards");
    expect(none().hidden).toBe(false);
    expect(none().textContent).toContain("No board matches.");
    type("");
    expect(none().hidden).toBe(true);
  });

  it("picks the first hit on Enter, and nothing for an empty or failed search", () => {
    enter();
    type("zzz");
    enter();
    expect(picked).toEqual([]);
    type("lilygo");
    byKey("board-q").dispatch("keydown", { key: "a" });
    enter();
    expect(picked).toEqual(["deck"]);
  });

  it("treats punctuation alone as no search", () => {
    recents.add("echo");
    mount();
    type(" - + ");
    expect(rows()).toHaveLength(4);
    expect(root.all().filter((e) => e.attrs.get("class") === "board top")).toEqual([]);
    expect(find("recent").hidden).toBe(false);
    enter();
    expect(picked).toEqual([]);
  });

  it("marks and names the board Enter picks when it is not the first listed", () => {
    const list_ = createBoardList(
      [
        { ...board("alias", "Acme", "Acme One"), aliases: "zed9" },
        board("named", "Beta", "Beta Zed9"),
      ],
      recents,
      (b) => picked.push(b.id),
    );
    root = list_.element as unknown as FakeElement;
    type("zed9");
    expect(rows()).toEqual(["alias", "named"]);
    expect(row("named").attrs.get("class")).toBe("board top");
    expect(find("enter-hint").textContent).toBe("Enter picks Beta Zed9.");
    enter();
    expect(picked).toEqual(["named"]);
  });

  it("picks a board by its row", () => {
    row("echo").click();
    expect(picked).toEqual(["echo"]);
  });

  it("hides untested boards when asked, off by default", () => {
    expect(byKey("hide-untested").checked).toBe(false);
    hideUntested(true);
    expect(rows()).toEqual(["soon", "t1", "echo"]);
    expect(count()).toBe("3 of 4 boards");
    // Enter does not pick a hidden board.
    type("lilygo");
    enter();
    expect(picked).toEqual(["echo"]);
    hideUntested(false);
    expect(rows()).toEqual(["deck", "echo"]);
  });

  it("says so when only hidden untested boards match", () => {
    hideUntested(true);
    type("tdeck");
    expect(rows()).toEqual([]);
    expect(none().textContent).toContain("Only untested boards match");
    enter();
    expect(picked).toEqual([]);
  });

  describe("Used last", () => {
    const recent = (): FakeElement => find("recent");
    const names = (): string[] =>
      root.querySelectorAll("[data-recent]").map((e) => e.dataset["recent"] ?? "");

    it("is hidden with nothing to show", () => {
      expect(recent().hidden).toBe(true);
    });

    it("lists the chosen boards, newest first, and leaves out ones that are gone", () => {
      recents.add("echo");
      recents.add("removed-board");
      recents.add("deck");
      mount();
      expect(recent().hidden).toBe(false);
      expect(names()).toEqual(["deck", "echo"]);
      expect(recent().textContent).toContain("Untested");
      need(root.querySelector('[data-recent="echo"]'), "echo").click();
      expect(picked).toEqual(["echo"]);
    });

    it("is hidden while searching, and follows the untested switch", () => {
      recents.add("deck");
      mount();
      type("echo");
      expect(recent().hidden).toBe(true);
      type("");
      hideUntested(true);
      expect(recent().hidden).toBe(true);
    });
  });

  it("comes back with an empty search and focus on the board just left", () => {
    type("tdeck");
    list.show("echo");
    expect(byKey("board-q").value).toBe("");
    expect(rows()).toHaveLength(4);
    expect(doc.activeElement).toBe(row("echo"));
  });

  it("puts focus on the heading when the board left is not listed", () => {
    hideUntested(true);
    list.show("deck");
    expect(doc.activeElement?.tagName).toBe("H2");
  });
});
