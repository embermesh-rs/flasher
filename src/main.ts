// Bootstrap: mount the UI, or the "use Chrome or Edge" state when Web Serial is missing.
// `#/backup` is the backup viewer, which needs no Web Serial. Moving between the two pages
// reloads, so nothing from one stays in memory in the other.
import "./ui/styles.css";
import { mountBackupViewer } from "./backup-viewer/page";
import { mountApp, mountUnsupported } from "./ui/app";

const root = document.getElementById("app");
if (root === null) {
  throw new Error("missing #app element");
}
addEventListener("hashchange", () => {
  location.reload();
});
if (location.hash === "#/backup") {
  mountBackupViewer(root);
} else if ("serial" in navigator) {
  mountApp(root).catch((e: unknown) => {
    console.error(e);
  });
} else {
  mountUnsupported(root);
}
