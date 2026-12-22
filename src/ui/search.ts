// Board picker search: matches name, maker, chip and aliases (and an optional status tag such as "Experimental"), as in the prototype.

export interface Searchable {
  name: string;
  maker: string;
  chip: string;
  /** "untested" boards list after the others within their chip group. */
  status?: string;
  /** Other words people know the board by. */
  aliases?: string;
}

/** Chips in the order the picker groups them. Unknown chips sort last. */
export const CHIP_ORDER: readonly string[] = ["ESP32-S3", "nRF52840", "nRF54L15"];

function chipRank(chip: string): number {
  const i = CHIP_ORDER.indexOf(chip);
  return i === -1 ? CHIP_ORDER.length : i;
}

function untestedRank(b: Searchable): number {
  return b.status === "untested" ? 1 : 0;
}

/**
 * Every whitespace-separated term of `query` must appear (case-insensitive) in the board's name,
 * maker, chip, aliases or tag. An empty query lists all boards. Results are grouped by chip; inside a group
 * the tested boards come first, then the untested, each in alphabetical order by name.
 */
export function searchBoards<T extends Searchable>(
  boards: readonly T[],
  query: string,
  tagOf: (board: T) => string = () => "",
): T[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = boards.filter((b) => {
    const hay = `${b.name} ${b.maker} ${b.chip} ${b.aliases ?? ""} ${tagOf(b)}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
  return hits
    .map((b, i) => ({ b, i }))
    .sort(
      (x, y) =>
        chipRank(x.b.chip) - chipRank(y.b.chip) ||
        untestedRank(x.b) - untestedRank(y.b) ||
        x.b.name.localeCompare(y.b.name, "en") ||
        x.i - y.i,
    )
    .map((e) => e.b);
}

/** Split an already-ordered hit list into consecutive chip groups. */
export function groupByChip<T extends Searchable>(
  hits: readonly T[],
): { chip: string; items: T[] }[] {
  const groups: { chip: string; items: T[] }[] = [];
  for (const b of hits) {
    const last = groups[groups.length - 1];
    if (last?.chip === b.chip) last.items.push(b);
    else groups.push({ chip: b.chip, items: [b] });
  }
  return groups;
}
