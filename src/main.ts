// Bootstrap: mount the UI, or the "use Chrome or Edge" state when Web Serial is missing.
import "./ui/styles.css";
import { mountApp, mountUnsupported } from "./ui/app";

const root = document.getElementById("app");
if (root === null) {
  throw new Error("missing #app element");
}
if ("serial" in navigator) {
  mountApp(root).catch((e: unknown) => {
    console.error(e);
  });
} else {
  mountUnsupported(root);
}
