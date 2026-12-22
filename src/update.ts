// Bootstrap for update.html: "Update a T-Deck over Bluetooth".
import "./ui/styles.css";
import { boot } from "./bleupdate/boot";

const root = document.getElementById("app");
if (root === null) {
  throw new Error("missing #app element");
}

/** `?demo=1`: a simulated T-Deck (src/bleupdate/sim.ts). Never touches Bluetooth. */
async function demoEnv(search: string) {
  const params = new URLSearchParams(search);
  if (params.get("demo") !== "1") return null;
  const sim = await import("./bleupdate/sim");
  const scenario = params.get("scenario") ?? "ok";
  const info: Partial<import("./bleupdate/sim").SimInfo> = {};
  if (scenario === "pin_default")
    Object.assign(info, { flags: sim.F.pinDefault | sim.F.accepting, refuse: 13, flags2: 0 });
  if (scenario === "locked")
    Object.assign(info, { flags: sim.F.bonded | sim.F.bleLocked, refuse: 14 });
  if (scenario === "not_trusted")
    Object.assign(info, { flags: sim.F.accepting, refuse: 19, flags2: 1 });
  if (scenario === "other_board") Object.assign(info, { board: "xiao-esp32s3" });
  const device = new sim.SimDevice({
    name: scenario === "no_service" ? "Some <b>other</b> thing" : "T-Deck 4F2A",
    noService: scenario === "no_service",
    info,
    auto: true,
    ending:
      params.get("ending") === "install"
        ? "install"
        : params.get("ending") === "decline"
          ? "decline"
          : "confirm",
    stepMs: Number(params.get("step") ?? "150"),
  });
  // The simulated T-Deck is reachable from the console so a person or a browser test can drop the link.
  Object.assign(window, { __emSim: device });
  return { transport: sim.simTransport(device), inspect: sim.demoInspect };
}

demoEnv(location.search)
  .then((demo) => {
    boot({ win: window, nav: navigator, root, demo });
  })
  .catch((e: unknown) => {
    console.error(e);
  });
