// Leaving the page (a link, a reload, closing the tab) while a run is going on would cut a write
// off part way, so the browser asks first.

let running = (): boolean => false;
/** The history entry of the page shown (Navigation API), and whether we are going back to it. */
let shown: string | undefined;
let returning = false;

/** From now on, ask before the page is left while `isRunning()`. */
export function guardLeaving(isRunning: () => boolean): void {
  running = isRunning;
  returning = false;
  shown = "navigation" in window ? window.navigation.currentEntry?.key : undefined;
  window.addEventListener("beforeunload", (e) => {
    if (running()) e.preventDefault();
  });
}

/**
 * Follow a changed hash: the page of the new route loads with a reload. If the person is asked and
 * stays, the history has already moved, so it goes back to the entry of the page still shown: the
 * one behind after a link or Forward. Only the Navigation API tells that
 * they stayed; going back without knowing would cancel the reload of someone who left.
 * `samePage`: the new route is another view of the page shown, which draws it itself.
 */
export function followRoute(samePage = false): void {
  if (returning) {
    returning = false;
    return;
  }
  if (samePage) {
    shown = "navigation" in window ? window.navigation.currentEntry?.key : undefined;
    return;
  }
  const key = shown;
  if (running() && key !== undefined) {
    window.navigation.addEventListener(
      "navigateerror",
      () => {
        returning = true;
        const { committed, finished } = window.navigation.traverseTo(key);
        Promise.all([committed, finished]).catch((e: unknown) => {
          returning = false;
          console.error(e);
        });
      },
      { once: true },
    );
  }
  location.reload();
}
