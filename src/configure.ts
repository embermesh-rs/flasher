// Bootstrap for configure.html: the settings form and the serial terminal.
import "./ui/styles.css";
import { demoRole, mountConfigurePage, mountStopped } from "./configure/page";
import { h } from "./ui/dom";
import { isFramed } from "./ui/framed";

const root = document.getElementById("app");
if (root === null) {
  throw new Error("missing #app element");
}
const skip = document.querySelector(".skip");
skip?.addEventListener("click", (e) => {
  // Following "#main" would change the hash, which chooses the view; move the focus instead.
  e.preventDefault();
  document.getElementById("main")?.focus();
});

async function start(target: HTMLElement): Promise<void> {
  const params = new URLSearchParams(location.search);
  if (isFramed(window)) {
    // On a host without our headers another site could lay controls over the port chooser.
    mountStopped(
      target,
      "Open this page on its own",
      "This page does not run inside another page. ",
      h("a", { href: location.href, target: "_top", rel: "noopener" }, "Open the configure page"),
    );
  } else if (params.get("demo") === "1") {
    // The simulated node is a chunk of its own, fetched only for the demo.
    const { demoPorts } = await import("./configure/sim");
    mountConfigurePage(target, { ports: demoPorts(demoRole(params)), demo: true });
  } else if ("serial" in navigator) {
    const { serial } = navigator;
    mountConfigurePage(target, {
      ports: {
        serial,
        request: (filters) => serial.requestPort(filters.length === 0 ? {} : { filters }),
      },
      demo: false,
    });
  } else {
    mountStopped(
      target,
      "Use Chrome or Edge on desktop",
      "This page talks to a node through Web Serial, which only Chrome and Edge on a laptop or desktop computer have.",
    );
  }
}

start(root).catch((e: unknown) => {
  // Only a failure to load or build the page ends up here, never anything from a node.
  console.error(e);
});
