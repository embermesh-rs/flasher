// Untested boards: the words the UI uses, the report link, the install acknowledgement and where
// it is remembered. The logic here is pure so it can be tested without a DOM.
import { h } from "./dom";
import type { UiBoard } from "./state";

export const UNTESTED_TITLE = "Untested: not yet proven on real hardware. Expect bugs.";
export const UNTESTED_WARN_ID = "untested-warn";

/** Where reports about an untested board go: the repository's hardware test report form. */
const REPORT_BASE = "https://github.com/embermesh-rs/embermesh/issues/new";

/**
 * The hardware test report form, prefilled with the board and the release only. It never carries
 * a serial number, MAC, key or PIN: the caller passes the board's title and the release tag.
 */
export function reportUrl(boardTitle: string, releaseTag: string | null): string {
  const q = [
    "template=hardware-test-report.yml",
    `board=${encodeURIComponent(boardTitle)}`,
    ...(releaseTag === null || releaseTag === ""
      ? []
      : [`version=${encodeURIComponent(releaseTag)}`]),
  ];
  return `${REPORT_BASE}?${q.join("&")}`;
}

/**
 * Installing a release on an untested board needs the acknowledgement, whatever the node runs
 * now: the page cannot prove which board a node is. A file of the user's own has its own,
 * stronger acknowledgement.
 */
export function needsUntestedAck(
  board: Pick<UiBoard, "status">,
  src: "release" | "local",
): boolean {
  return board.status === "untested" && src === "release";
}

/** Whether Install must stay off for want of the acknowledgement. */
export function ackBlocks(
  board: Pick<UiBoard, "status">,
  src: "release" | "local",
  acked: boolean,
): boolean {
  return needsUntestedAck(board, src) && !acked;
}

const KEY_PREFIX = "em.untestedAck.";

/** The localStorage key for a board. */
export function ackKey(boardId: string): string {
  return `${KEY_PREFIX}${boardId}`;
}

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface AckStore {
  get(boardId: string): boolean;
  set(boardId: string, on: boolean): void;
}

/** The browser's storage, or null where it is missing or refuses (private mode, blocked). */
function browserStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/**
 * Per-board acknowledgement, remembered in localStorage. Every access is guarded. Storage is
 * read on every check, so a tick cleared in another tab is honoured here too. Only when storage
 * is unavailable or throws does the answer come from memory (this page only).
 */
export function createAckStore(storage?: StorageLike | null): AckStore {
  const memory = new Map<string, boolean>();
  // Boards whose last write failed: what this page was told wins over what storage still says.
  const unsaved = new Set<string>();
  const backing = (): StorageLike | null => (storage === undefined ? browserStorage() : storage);
  return {
    get(boardId) {
      try {
        const st = backing();
        if (st !== null && !unsaved.has(boardId)) return st.getItem(ackKey(boardId)) === "1";
      } catch {
        // Fall back to what this page was told.
      }
      return memory.get(boardId) ?? false;
    },
    set(boardId, on) {
      memory.set(boardId, on);
      try {
        if (on) backing()?.setItem(ackKey(boardId), "1");
        else backing()?.removeItem(ackKey(boardId));
        unsaved.delete(boardId);
      } catch {
        // Kept in memory only.
        unsaved.add(boardId);
      }
    },
  };
}

/** A link that opens the report form in a new tab. */
export function reportLink(
  boardTitle: string,
  releaseTag: string | null,
  text: string,
): HTMLAnchorElement {
  return h(
    "a",
    {
      href: reportUrl(boardTitle, releaseTag),
      target: "_blank",
      rel: "noopener",
      "data-key": "report-link",
    },
    text,
  );
}

export const REPORT_LINK_TEXT = "Report how it worked (GitHub, opens in a new tab)";
export const REPORT_FAILURE_TEXT = "Report this failure (GitHub, opens in a new tab)";
export const ACK_WHY_TEXT = "Tick the box above to install";
/**
 * The run log holds no keys, PINs, passwords or message contents, but it does show the node's
 * identifier (MAC, USB serial or device ID) and may show its name, public key or position, so the
 * hint asks to describe the failure and to strip those from anything pasted.
 */
export const FAILURE_HINT =
  "Describe what happened. If you paste the run log, first remove your node's MAC address, serial number or device ID, its name and public key, and any GPS position.";
