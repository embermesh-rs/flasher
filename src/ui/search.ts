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
 * query appears in the board's name, maker, chip, aliases or tag. Only when no board matches that
 * way, a board matches when every word of the query appears, so "1 w" gives what "1w" gives. Case,
 * spaces and punctuation do not count. A query without letters or digits matches every board.
 */
export function searchBoards<T extends Searchable>(
  boards: readonly T[],
  query: string,
  tagOf: (board: T) => string = () => "",
): T[] {
  const whole = flatten(query);
  const words = query.split(/\s+/).map(flatten).filter(Boolean);
  // Each field on its own, joined by a character no query keeps, so none matches across two.
  const hay = (b: T): string =>
    [b.name, b.maker, b.chip, b.aliases ?? "", tagOf(b)].map(flatten).join("|");
  let hits = boards.filter((b) => hay(b).includes(whole));
  if (hits.length === 0) {
    hits = boards.filter((b) => {
      const text = hay(b);
      return words.every((w) => text.includes(w));
    });
  }
  return hits.sort(
    (x, y) => collator.compare(x.maker, y.maker) || collator.compare(x.name, y.name),
  );
}

/**
 * The hit Enter picks: the first whose own name matches, else the first. So a board is not passed
 * over for one that is listed earlier and only has the query as an alias.
 */
export function bestHit<T extends Searchable>(hits: readonly T[], query: string): T | null {
  const whole = flatten(query);
  const words = query.split(/\s+/).map(flatten).filter(Boolean);
  // The whole query first, so spaces in it do not change which board is picked.
  const named =
    hits.find((b) => flatten(b.name).includes(whole)) ??
    hits.find((b) => {
      const name = flatten(b.name);
      return words.every((w) => name.includes(w));
    });
  return named ?? hits[0] ?? null;
}

/** Split hits that are ordered by maker into one group per maker, whatever its capitals. */
export function groupByMaker<T extends Searchable>(
  hits: readonly T[],
): { maker: string; items: T[] }[] {
  const groups: { maker: string; items: T[] }[] = [];
  for (const b of hits) {
    const last = groups[groups.length - 1];
    if (last !== undefined && collator.compare(last.maker, b.maker) === 0) last.items.push(b);
    else groups.push({ maker: b.maker, items: [b] });
  }
  return groups;
}

/** The name under its maker's heading: without the maker in front, when it starts with it. */
export function shortName(board: Pick<Searchable, "name" | "maker">): string {
  const prefix = `${board.maker} `;
  return board.name.toLowerCase().startsWith(prefix.toLowerCase())
    ? board.name.slice(prefix.length)
    : board.name;
}
