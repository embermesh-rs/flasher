// Leaving the page (a link, a reload, closing the tab) while a run is going on would cut a write
// off part way, so the browser asks first.

let running = (): boolean => false;

/** From now on, ask before the page is left while `isRunning()`. */
export function guardLeaving(isRunning: () => boolean): void {
  running = isRunning;
  window.addEventListener("beforeunload", (e) => {
    if (running()) e.preventDefault();
  });
}

/**
 * Follow a changed hash: the page of the new route loads with a reload. If the person is asked and
 * stays, the hash has already changed, so the address goes back to `oldURL`, the page still shown.
 * (If they leave, the reload under way already has its address and this changes nothing.)
 */
export function followRoute(oldURL: string): void {
  const asks = running();
  location.reload();
  if (!asks) return;
  setTimeout(() => {
    history.replaceState(null, "", oldURL);
  }, 0);
}
