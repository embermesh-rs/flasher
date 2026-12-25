// Bootstrap: mount the UI, or the "use Chrome or Edge" state when Web Serial is missing.
// `#/backup` is the backup viewer, which needs no Web Serial. Moving between it and the flasher
// reloads, so nothing from one stays in memory in the other. The flasher's own two views
// (ui/view.ts) do not reload: the node stays connected.
import "./ui/styles.css";
import { mountBackupViewer } from "./backup-viewer/page";
import { mountApp, mountUnsupported } from "./ui/app";
import { followRoute } from "./ui/leave-guard";
import { skipLabel } from "./ui/skip";
import { viewOf } from "./ui/view";

const root = document.getElementById("app");
if (root === null) {
  throw new Error("missing #app element");
}
const skip = document.querySelector(".skip");
if (skip !== null) {
  skip.textContent = skipLabel(location.hash);
  // Following "#main" would change the route (and reload, below); move focus instead.
  skip.addEventListener("click", (ev) => {
    const main = document.getElementById("main");
    if (main === null) return;
    ev.preventDefault();
    main.setAttribute("tabindex", "-1");
    main.focus();
  });
}
/** The flasher is up and draws its views itself. */
let flasher = false;
addEventListener("hashchange", () => {
  followRoute(flasher && viewOf(location.hash) !== null);
});
if (location.hash === "#/backup") {
  mountBackupViewer(root);
} else if ("serial" in navigator) {
  mountApp(root).then(
    (up) => {
      flasher = up;
    },
    (e: unknown) => {
      console.error(e);
    },
  );
} else {
  mountUnsupported(root);
}
