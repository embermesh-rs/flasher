// Board list search and grouping. Pure, so it can be tested without a DOM.

export interface Searchable {
  name: string;
  maker: string;
  chip: string;
  /** "untested" boards can be hidden from the list. */
  status?: string;
  /** Other words people know the board by. */
  aliases?: string;
}

/** Letters and digits only, lower case, so "tdeck", "t deck" and "T-Deck" are the same. */
export function flatten(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/**
 * The boards that match `query`, ordered by maker and then by name. A board matches when the whole
 * query, or else every one of its words, appears in the board's name, maker, chip, aliases or tag;
 * case, spaces and punctuation do not count. An empty query matches every board.
 */
export function searchBoards<T extends Searchable>(
  boards: readonly T[],
  query: string,
  tagOf: (board: T) => string = () => "",
): T[] {
  const whole = flatten(query);
  const words = query.split(/\s+/).map(flatten).filter(Boolean);
  return boards
    .filter((b) => {
      // Each field on its own, joined by a character no query keeps, so none matches across two.
      const hay = [b.name, b.maker, b.chip, b.aliases ?? "", tagOf(b)].map(flatten).join("|");
      return whole === "" || hay.includes(whole) || words.every((w) => hay.includes(w));
    })
    .sort((x, y) => collator.compare(x.maker, y.maker) || collator.compare(x.name, y.name));
}

/** Split hits that are ordered by maker into one group per maker. */
export function groupByMaker<T extends Searchable>(
  hits: readonly T[],
): { maker: string; items: T[] }[] {
  const groups: { maker: string; items: T[] }[] = [];
  for (const b of hits) {
    const last = groups[groups.length - 1];
    if (last?.maker === b.maker) last.items.push(b);
    else groups.push({ maker: b.maker, items: [b] });
  }
  return groups;
}

/** The name under its maker's heading: without the maker in front, when it starts with it. */
export function shortName(board: Pick<Searchable, "name" | "maker">): string {
  const prefix = `${board.maker} `;
  return board.name.startsWith(prefix) ? board.name.slice(prefix.length) : board.name;
}
