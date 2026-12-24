// One tab at a time works on an nRF52840: a second one would read its drive, or send to its ports,
// in the middle of the first one's run. A Web Lock is held while a node is connected; the browser
// lets go of it when the tab closes or crashes.

const NAME = "embermesh.nrf52840";

export const OTHER_TAB_TEXT =
  "This page is open in another tab with a node connected. Close it first.";

type Locks = Pick<LockManager, "request">;

function browserLocks(): Locks | undefined {
  return typeof navigator !== "undefined" && "locks" in navigator ? navigator.locks : undefined;
}

/**
 * Take the lock. Resolves with what gives it back, or null when another tab has it. A browser
 * without Web Locks, or one that refuses them here, goes on without.
 */
export function holdNode(locks = browserLocks()): Promise<(() => void) | null> {
  const none = (): void => undefined;
  if (locks === undefined) return Promise.resolve(none);
  return new Promise((resolve) => {
    locks
      .request(NAME, { ifAvailable: true }, (lock) => {
        if (lock === null) {
          resolve(null);
          return undefined;
        }
        return new Promise<void>((release) => {
          resolve(release);
        });
      })
      .catch(() => {
        resolve(none);
      });
  });
}
