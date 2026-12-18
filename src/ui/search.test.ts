import { describe, expect, it } from "vitest";
import { groupByChip, searchBoards, type Searchable } from "./search";

const BOARDS: (Searchable & { id: string })[] = [
  { id: "t1", name: "Heltec Mesh Node T1", maker: "Heltec", chip: "nRF52840" },
  { id: "s3", name: "Seeed XIAO ESP32-S3", maker: "Seeed", chip: "ESP32-S3" },
  { id: "x52", name: "Seeed XIAO nRF52840", maker: "Seeed", chip: "nRF52840" },
  { id: "x54", name: "Seeed XIAO nRF54L15", maker: "Seeed", chip: "nRF54L15" },
  { id: "rak", name: "RAK3401 + RAK13302 1 W", maker: "RAKwireless", chip: "nRF52840" },
  { id: "odd", name: "Mystery", maker: "Nobody", chip: "RP2040" },
];
const ids = (xs: { id: string }[]): string[] => xs.map((x) => x.id);

describe("searchBoards", () => {
  it("lists everything for an empty or blank query, grouped by chip, each group alphabetical", () => {
    expect(ids(searchBoards(BOARDS, ""))).toEqual(["s3", "t1", "rak", "x52", "x54", "odd"]);
    expect(searchBoards(BOARDS, "   ")).toHaveLength(BOARDS.length);
  });
  it("matches name, maker and chip, ignoring case", () => {
    expect(ids(searchBoards(BOARDS, "heltec"))).toEqual(["t1"]);
    expect(ids(searchBoards(BOARDS, "RAKWIRELESS"))).toEqual(["rak"]);
    expect(ids(searchBoards(BOARDS, "esp32"))).toEqual(["s3"]);
    expect(ids(searchBoards(BOARDS, "nrf52"))).toEqual(["t1", "rak", "x52"]);
  });
  it("needs every term to match, in any order", () => {
    expect(ids(searchBoards(BOARDS, "seeed nrf52"))).toEqual(["x52"]);
    expect(ids(searchBoards(BOARDS, "nrf52 seeed"))).toEqual(["x52"]);
    expect(searchBoards(BOARDS, "seeed heltec")).toEqual([]);
  });
  it("returns nothing when nothing matches", () => {
    expect(searchBoards(BOARDS, "zzz")).toEqual([]);
    expect(searchBoards([], "x")).toEqual([]);
  });
  it("can search an extra tag", () => {
    const tag = (b: { id: string }): string => (b.id === "x54" ? "Experimental" : "");
    expect(ids(searchBoards(BOARDS, "experimental", tag))).toEqual(["x54"]);
    expect(searchBoards(BOARDS, "experimental")).toEqual([]);
  });
  it("puts untested boards after the tested ones in each chip group, each alphabetical", () => {
    const boards: (Searchable & { id: string })[] = [
      { id: "u-a", name: "Alpha untested", maker: "M", chip: "nRF52840", status: "untested" },
      { id: "t-z", name: "Zulu", maker: "M", chip: "nRF52840", status: "ok" },
      { id: "t-b", name: "Bravo", maker: "M", chip: "nRF52840" },
      { id: "u-c", name: "Charlie untested", maker: "M", chip: "ESP32-S3", status: "untested" },
      { id: "t-d", name: "Delta", maker: "M", chip: "ESP32-S3", status: "ok" },
    ];
    expect(ids(searchBoards(boards, ""))).toEqual(["t-d", "u-c", "t-b", "t-z", "u-a"]);
  });
  it("finds untested boards by the word untested in their tag", () => {
    const boards: (Searchable & { id: string })[] = [
      { id: "a", name: "A", maker: "M", chip: "nRF52840", status: "untested" },
      { id: "b", name: "B", maker: "M", chip: "nRF52840", status: "ok" },
    ];
    const tag = (b: Searchable): string => (b.status === "untested" ? "Untested" : "");
    expect(ids(searchBoards(boards, "untested", tag))).toEqual(["a"]);
  });
  it("does not change the input", () => {
    const copy = [...BOARDS];
    searchBoards(BOARDS, "seeed");
    expect(BOARDS).toEqual(copy);
  });
});

describe("groupByChip", () => {
  it("makes one group per run of chips", () => {
    const g = groupByChip(searchBoards(BOARDS, ""));
    expect(g.map((x) => x.chip)).toEqual(["ESP32-S3", "nRF52840", "nRF54L15", "RP2040"]);
    expect(ids(g[1]?.items ?? [])).toEqual(["t1", "rak", "x52"]);
  });
  it("is empty for no hits", () => {
    expect(groupByChip([])).toEqual([]);
  });
});
