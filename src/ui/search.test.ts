import { describe, expect, it } from "vitest";
import { loadEm } from "../../test/load-em";
import { catalogBoards } from "../catalog/boards";
import { bestHit, flatten, groupByMaker, searchBoards, shortName, type Searchable } from "./search";

type Board = Searchable & { id: string };
const BOARDS: Board[] = [
  { id: "x52", name: "Seeed XIAO nRF52840", maker: "Seeed", chip: "nRF52840" },
  { id: "t114", name: "Heltec Mesh Node T114", maker: "Heltec", chip: "nRF52840" },
  { id: "t96", name: "Heltec Mesh Node T96", maker: "Heltec", chip: "nRF52840" },
  {
    id: "v4",
    name: "Heltec WiFi LoRa 32 V4",
    maker: "Heltec",
    chip: "ESP32-S3",
    aliases: "hv4 v4.2",
  },
  { id: "deck", name: "LilyGo T-Deck", maker: "LilyGo", chip: "ESP32-S3" },
  { id: "g2", name: "B&Q Station G2", maker: "B&Q Consulting", chip: "ESP32-S3" },
];
const ids = (xs: { id: string }[]): string[] => xs.map((x) => x.id);
const find = (q: string): string[] => ids(searchBoards(BOARDS, q));

describe("searchBoards", () => {
  it("lists everything for an empty query, by maker and then name, numbers in number order", () => {
    const all = ["g2", "t96", "t114", "v4", "deck", "x52"];
    expect(find("")).toEqual(all);
    expect(find("   ")).toEqual(all);
    // Punctuation alone is no query either.
    expect(find("-")).toEqual(all);
  });
  it("ignores case, spaces and punctuation", () => {
    for (const q of ["tdeck", "T-DECK", "t deck", " t.deck "]) expect(find(q), q).toEqual(["deck"]);
    expect(find("esp32s3")).toEqual(["g2", "v4", "deck"]);
  });
  it("matches name, maker, chip and aliases", () => {
    expect(find("station")).toEqual(["g2"]);
    expect(find("lilygo")).toEqual(["deck"]);
    expect(find("nrf52")).toEqual(["t96", "t114", "x52"]);
    expect(find("hv4")).toEqual(["v4"]);
    expect(find("v4")).toEqual(["v4"]);
  });
  it("needs every word to match, in any order", () => {
    expect(find("seeed nrf52")).toEqual(["x52"]);
    expect(find("nrf52 seeed")).toEqual(["x52"]);
    expect(find("seeed heltec")).toEqual([]);
  });
  it("reads spaced letters as one word when that matches something", () => {
    expect(find("t 11")).toEqual(find("t11"));
    expect(find("t 96")).toEqual(["t96"]);
  });
  it("gives the listed boards the same for '1 w' as '1w', and 't 1' as 't1'", () => {
    loadEm();
    const real = (q: string): string[] => ids(searchBoards(catalogBoards(), q));
    expect(real("1 w")).toEqual(real("1w"));
    expect(real("t 1")).toEqual(real("t1"));
    expect(bestHit(searchBoards(catalogBoards(), "rak4631"), "rak4631")?.id).toBe("rak4631");
  });
  it("does not match across two fields", () => {
    // The end of the name followed by the start of the maker.
    expect(find("t114heltec")).toEqual([]);
  });
  it("returns nothing when nothing matches", () => {
    expect(find("zzz")).toEqual([]);
    expect(searchBoards([], "x")).toEqual([]);
  });
  it("can search an extra tag", () => {
    const tag = (b: Board): string => (b.id === "x52" ? "Experimental" : "");
    expect(ids(searchBoards(BOARDS, "experimental", tag))).toEqual(["x52"]);
    expect(find("experimental")).toEqual([]);
  });
  it("does not change the input", () => {
    const copy = [...BOARDS];
    searchBoards(BOARDS, "seeed");
    expect(BOARDS).toEqual(copy);
  });
});

describe("flatten", () => {
  it("keeps letters and digits only", () => {
    expect(flatten("RAK3401 + RAK13302 1 W")).toBe("rak3401rak133021w");
    expect(flatten("")).toBe("");
  });
});

describe("groupByMaker", () => {
  it("makes one group per maker", () => {
    const g = groupByMaker(searchBoards(BOARDS, ""));
    expect(g.map((x) => x.maker)).toEqual(["B&Q Consulting", "Heltec", "LilyGo", "Seeed"]);
    expect(ids(g[1]?.items ?? [])).toEqual(["t96", "t114", "v4"]);
  });
  it("makes one group of a maker spelled with other capitals", () => {
    const hits = searchBoards(
      [
        { name: "LilyGo B", maker: "LilyGo", chip: "x" },
        { name: "lilygo A", maker: "lilygo", chip: "x" },
        { name: "lilygo C", maker: "lilygo", chip: "x" },
      ],
      "",
    );
    const groups = groupByMaker(hits);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.items.map((b) => shortName(b))).toEqual(["A", "B", "C"]);
  });
  it("is empty for no hits", () => {
    expect(groupByMaker([])).toEqual([]);
  });
});

describe("shortName", () => {
  it("drops the maker in front of the name", () => {
    expect(shortName({ name: "Heltec Mesh Node T1", maker: "Heltec" })).toBe("Mesh Node T1");
  });
  it("keeps a name that does not start with the maker as a word", () => {
    expect(shortName({ name: "RAK4631 (WisBlock)", maker: "RAKwireless" })).toBe(
      "RAK4631 (WisBlock)",
    );
    expect(shortName({ name: "Seeeduino", maker: "Seeed" })).toBe("Seeeduino");
    expect(shortName({ name: "Seeed", maker: "Seeed" })).toBe("Seeed");
  });
});

describe("bestHit", () => {
  const other = { name: "Acme One", maker: "Acme", chip: "x", aliases: "zed9" };
  const own = { name: "Beta Zed9", maker: "Beta", chip: "x" };

  it("takes a board's own name before an earlier board's alias", () => {
    expect(bestHit(searchBoards([own, other], "zed9"), "zed9")).toBe(own);
    expect(bestHit(searchBoards([own, other], "zed 9"), "zed 9")).toBe(own);
  });
  it("picks the same board however the query is spaced", () => {
    const partial = { ...other, name: "Acme Zed19" };
    for (const q of ["zed9", "zed 9"])
      expect(bestHit(searchBoards([own, partial], q), q)).toBe(own);
  });
  it("takes the first hit when no name matches, and nothing from no hits", () => {
    expect(bestHit([other], "zed9")).toBe(other);
    expect(bestHit([], "zed9")).toBeNull();
  });
});
