// The boards chosen last on this browser, newest first, for the shortcuts above the board list.

const KEY = "em.recentBoards";
/** How many are kept. */
export const RECENT_MAX = 3;

type StorageLike = Pick<Storage, "getItem" | "setItem">;

export interface Recents {
  /** Board ids, newest first. An id may name a board that no longer exists. */
  get(): string[];
  add(boardId: string): void;
}

/** The browser's storage, or null where it is missing or refuses (private mode, blocked). */
function browserStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The ids in a stored value; anything that is not a list of strings counts as nothing. */
function parse(raw: string): string[] {
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value)) return [];
  const ids = value.filter((v): v is string => typeof v === "string");
  return [...new Set(ids)].slice(0, RECENT_MAX);
}

/**
 * Remembered in localStorage. Every access is guarded: where storage is missing or throws, the
 * list is kept for this page only.
 */
export function createRecents(storage?: StorageLike | null): Recents {
  let memory: string[] = [];
  // The last write failed: storage still holds the older list, so this page's list wins.
  let unsaved = false;
  const backing = (): StorageLike | null => (storage === undefined ? browserStorage() : storage);
  const get = (): string[] => {
    if (unsaved) return [...memory];
    try {
      const raw = backing()?.getItem(KEY);
      if (raw !== null && raw !== undefined) return parse(raw);
    } catch {
      // Unreadable or malformed: fall back to what this page was told.
    }
    return [...memory];
  };
  return {
    get,
    add(boardId) {
      memory = [boardId, ...get().filter((id) => id !== boardId)].slice(0, RECENT_MAX);
      try {
        backing()?.setItem(KEY, JSON.stringify(memory));
        unsaved = false;
      } catch {
        // Kept in memory only.
        unsaved = true;
      }
    },
  };
}
