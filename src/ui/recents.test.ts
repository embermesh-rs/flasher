import { describe, expect, it } from "vitest";
import { createRecents } from "./recents";

function memory(initial?: string): Pick<Storage, "getItem" | "setItem"> & { value: string | null } {
  const st = {
    value: initial ?? null,
    getItem: () => st.value,
    setItem: (_k: string, v: string) => {
      st.value = v;
    },
  };
  return st;
}

describe("recently chosen boards", () => {
  it("keeps the newest first, without repeats, up to three", () => {
    const st = memory();
    const r = createRecents(st);
    expect(r.get()).toEqual([]);
    for (const id of ["a", "b", "a", "c", "d"]) r.add(id);
    expect(r.get()).toEqual(["d", "c", "a"]);
    // A later visit reads the same.
    expect(createRecents(st).get()).toEqual(["d", "c", "a"]);
  });

  it.each([
    ["not JSON", "{"],
    ["not a list", '{"a":1}'],
    ["null", "null"],
    ["a string", '"a"'],
    ["a list of other things", "[1,null,{}]"],
  ])("reads %s as nothing, and can write over it", (_, raw) => {
    const r = createRecents(memory(raw));
    expect(r.get()).toEqual([]);
    r.add("a");
    expect(r.get()).toEqual(["a"]);
  });

  it("takes the strings out of a mixed list, three at most", () => {
    expect(createRecents(memory('["a",2,"a","b","c","d"]')).get()).toEqual(["a", "b", "c"]);
  });

  it("works for this page when storage throws or is missing", () => {
    const boom = (): never => {
      throw new Error("blocked");
    };
    for (const st of [{ getItem: boom, setItem: boom }, null]) {
      const r = createRecents(st);
      expect(r.get()).toEqual([]);
      r.add("a");
      r.add("b");
      expect(r.get()).toEqual(["b", "a"]);
    }
  });
});

describe("a storage that refuses the write", () => {
  it("still lists the newest board", () => {
    const recents = createRecents({
      getItem: () => '["heltec-t1"]',
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    });
    recents.add("lilygo-techo");
    expect(recents.get()).toEqual(["lilygo-techo", "heltec-t1"]);
  });
});
