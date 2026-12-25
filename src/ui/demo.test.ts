import { expect, it } from "vitest";
import { runDemo } from "./demo";
import type { RunView } from "./run-log";
import { initialState, type UiBoard, type UiState } from "./state";

const BOARD: UiBoard = {
  id: "nrf",
  name: "Some nRF",
  maker: "x",
  chip: "nRF52840",
  status: "ok",
  via: "",
  idKind: "",
  deviceId: "",
  firmware: "",
  bootloader: "",
  flash: "",
  otafix: "na",
  regions: [],
  ext: null,
  tabs: [],
  roles: [],
  defaultRole: "companion",
  images: {},
  otafixImage: null,
};

/** The steps that the run shows; it is stopped before the first. */
async function steps(over: Partial<UiState>): Promise<string> {
  let shown: readonly string[] = [];
  const no = (): void => undefined;
  const view: RunView = {
    begin: (_title, labels) => {
      shown = labels;
    },
    startStep: no,
    step: no,
    endStep: no,
    closeStep: no,
    setProgress: no,
    log: no,
    finish: no,
  };
  const stop = new AbortController();
  stop.abort();
  const unused = (): Promise<never> => Promise.reject(new Error("unused"));
  await runDemo({
    board: BOARD,
    tab: "install",
    state: { ...initialState("nrf"), ...over },
    ui: {
      confirm: () => Promise.resolve(true),
      instruct: unused,
      pickPort: unused,
      pickDrive: unused,
      chooseData: unused,
    },
    view,
    signal: stop.signal,
    onBegin: no,
    release: "v1",
  });
  return shown.join("\n");
}

it("names the file of one's own only in a run that installs it", async () => {
  const local = { name: "own.uf2", bytes: new Uint8Array(1) };
  expect(await steps({ local, src: "local" })).toContain("Send own.uf2 over serial DFU");
  const release = await steps({ local, src: "release" });
  expect(release).toContain("Send companion over serial DFU");
  expect(release).not.toContain("own.uf2");
});
