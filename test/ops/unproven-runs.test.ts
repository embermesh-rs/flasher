// The rule "the node decides whether its data is proven" (docs/using.md, "Unverified data"), over
// runs cut off at every point, gone on with in the same tab, a new one and another browser.
import { describe, expect, it, vi } from "vitest";
import { useFastClock } from "../fast-clock";
import { DeviceError, type DataChoice } from "../../src/drivers/types";
import { backup } from "../../src/ops/backup";
import { erase } from "../../src/ops/erase";
import { flash } from "../../src/ops/flash";
import { otafixFinish, otafixUpdate } from "../../src/ops/otafix";
import { restore } from "../../src/ops/restore";
import { putImage } from "../drivers/nrf52/images";
import { STOCK_ID, infoText, NrfRig } from "./nrf-rig";
import { useOps } from "./setup";
import {
  type Regions,
  type Driver,
  HAND,
  file,
  failure,
  rig,
  saving,
  req,
  restoreReq,
  fail,
  goodFile,
  halfData,
  toDrive,
  asksOnce,
} from "./unproven-kit";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

useOps();
useFastClock();

/** Where a run is cut off, as a driver that stops there. */
const CUTS: [string, (r: NrfRig) => Driver][] = [
  [
    "before the wipe",
    (r) => {
      const d = r.driver();
      const install = d.install.bind(d);
      d.install = (img, ctx, o) =>
        img.kind === "nrf-dfu" && img.label === "wipe"
          ? Promise.reject(new DeviceError("SERIAL_LOST", "in-maint", "cut off"))
          : install(img, ctx, o);
      return d;
    },
  ],
  [
    "while the wipe tool is being written",
    (r) => {
      const d = r.driver();
      const install = d.install.bind(d);
      d.install = (img, ctx, o) => {
        if (img.kind === "nrf-dfu" && img.label === "wipe") r.fb.dfuSilentAfterData = 2;
        return install(img, ctx, o);
      };
      return d;
    },
  ],
  [
    "right after the wipe",
    (r) => {
      const d = r.driver();
      d.regionSha256 = () => Promise.reject(new DeviceError("SERIAL_LOST", "in-maint", "cut off"));
      return d;
    },
  ],
  [
    "while the data goes back",
    (r) => {
      const d = r.driver();
      const write = d.writeData.bind(d);
      // The first file is through; the node is gone at the second.
      d.writeData = async (w, ctx, o) => {
        const [, second] = w;
        const at = second?.data.findIndex((x) => x !== 0xff) ?? -1;
        if (at < 0) throw new Error("nothing to write to the second file");
        const lfs = r.fb.regions.get(2);
        // Something to change there, so that the write gets that far.
        if (lfs !== undefined) lfs[at] = (lfs[at] ?? 0) ^ 1;
        r.fb.onStep = () => (r.fb.requests.at(-1)?.region === 2 ? "cut" : undefined);
        try {
          await write(w, ctx, o);
        } finally {
          r.fb.onStep = () => undefined;
          r.fb.maintSilent = false;
        }
      };
      return d;
    },
  ],
  [
    "while the app is being written",
    (r) => {
      const d = r.driver();
      const install = d.install.bind(d);
      d.install = (img, ctx, o) => {
        if (img.kind === "nrf-dfu" && img.label === "app") r.fb.dfuSilentAfterData = 20;
        return install(img, ctx, o);
      };
      return d;
    },
  ],
];

const WHERE: [string, (r: NrfRig) => void][] = [
  [
    "a new tab",
    (r) => {
      r.session.clear();
      sessionStorage.clear();
    },
  ],
  [
    "another browser, whose storage is blocked",
    (r) => {
      r.session.clear();
      const blocked = (): never => {
        throw new DOMException("blocked", "SecurityError");
      };
      vi.stubGlobal("sessionStorage", { getItem: blocked, setItem: blocked, removeItem: blocked });
    },
  ],
  [
    "a new tab, with the journal of the run still there",
    (r) => {
      r.session.clear();
    },
  ],
];

/** An update cut off there, and the file it had saved. */
async function cutOff(
  cut: (r: NrfRig) => Driver,
): Promise<{ r: NrfRig; before: Regions; good: Uint8Array }> {
  const r = await rig("old");
  const before = r.regions();
  const s = saving();
  await failure(otafixUpdate(cut(r), req(r, { save: s.save }), r.session, r.ctx().ctx));
  r.fb.dfuSilentAfterData = null;
  toDrive(r);
  const [good] = s.files;
  if (good === undefined) throw new Error("nothing saved");
  return { r, before, good };
}

describe.each(CUTS)("an update cut off %s", (name, cut) => {
  // Whether the storage is blocked does not depend on where the run was cut: one cut will do.
  const once = name === "right after the wipe";

  it.each(WHERE.filter(([where]) => once || !where.includes("blocked")))(
    "in %s: Finish asks, and the file brings everything back",
    async (_w, move) => {
      const { r, before, good } = await cutOff(cut);
      move(r);
      r.fb.dataAnswers = [file(good)];
      await otafixFinish(r.driver(), req(r), r.session, r.ctx().ctx);
      asksOnce(r);
      expect(r.regions()).toEqual(before);
      expect(r.fb.now).toBe("app");
    },
  );

  it("saves that backup when it is in no file yet, and no file of the node as it is", async () => {
    const { r, before } = await cutOff(cut);
    const mine = r.session.backups.find((b) => b.forFinish === true);
    if (mine === undefined) throw new Error("no backup of the run");
    mine.savedSha256 = null;
    const s = saving();
    await otafixFinish(r.driver(), req(r, { save: s.save }), r.session, r.ctx().ctx);
    expect(s.names).toHaveLength(1);
    expect(s.names[0]).not.toContain("UNVERIFIED");
    const [bytes] = s.files;
    if (bytes === undefined) throw new Error("nothing saved");
    halfData(r);
    await restore(r.driver(), restoreReq(bytes), r.session, r.ctx().ctx);
    expect(r.regions()).toEqual(before);
  });
});

describe("an update cut off anywhere", () => {
  // The inner runs are cut off at each point: where the first one was makes no difference.
  const [[, first] = []] = CUTS;
  if (first === undefined) throw new Error("no cut");

  it("in the same tab: Finish puts this run's own backup back without a question, however often it is cut off", async () => {
    const { r, before } = await cutOff(first);
    for (const [, again] of CUTS) {
      await failure(otafixFinish(again(r), req(r), r.session, r.ctx().ctx));
      r.fb.dfuSilentAfterData = null;
      toDrive(r);
    }
    const t = r.ctx();
    await otafixFinish(r.driver(), req(r), r.session, t.ctx);
    expect(r.fb.dataAsks).toEqual([]);
    expect(t.logs.some((l) => l.text.includes("the backup this update took in this tab"))).toBe(
      true,
    );
    expect(r.regions()).toEqual(before);
    // The run is over: its backup goes back unasked no more.
    putImage(r.fb.appArea, r.wipeBin);
    toDrive(r);
    r.fb.dataAnswers = [null];
    await failure(otafixFinish(r.driver(), req(r), r.session, r.ctx().ctx));
    asksOnce(r);
  });
});

describe("an update that was to start fresh, cut off right after the wipe", () => {
  it.each([false, true])(
    "Finish puts this run's own backup back, but asks when the wipe left something (%s)",
    async (left) => {
      const r = await rig("old");
      const before = r.regions();
      const d = r.driver();
      d.regionSha256 = () => Promise.reject(new DeviceError("SERIAL_LOST", "in-maint", "cut off"));
      await failure(otafixUpdate(d, req(r, { after: "fresh" }), r.session, r.ctx().ctx));
      if (left) r.fb.regions.get(2)?.set([1, 2, 3], 64);
      const now = r.regions();
      if (left) r.fb.dataAnswers = [HAND];
      toDrive(r);
      await otafixFinish(r.driver(), req(r), r.session, r.ctx().ctx);
      expect(r.fb.dataAsks).toHaveLength(left ? 1 : 0);
      expect(r.regions()).toEqual(left ? now : before);
    },
  );
});

describe("an update that went on with unproven data, cut off right after the wipe", () => {
  /** With `answer` to its question. The wipe tool was on the node, and half of its data. */
  async function stopped(answer: (good: Uint8Array) => DataChoice) {
    const r = await rig("old");
    const good = await goodFile(r);
    putImage(r.fb.appArea, r.wipeBin);
    toDrive(r);
    const half = halfData(r);
    const d = r.driver();
    d.regionSha256 = () => Promise.reject(new DeviceError("SERIAL_LOST", "in-maint", "cut off"));
    r.fb.dataAnswers = [answer(good)];
    r.wipes = 0;
    await failure(otafixUpdate(d, req(r), r.session, r.ctx().ctx));
    expect(r.wipes).toBe(1);
    r.fb.dataAsks = [];
    toDrive(r);
    return { r, half, good };
  }

  it("Finish puts back exactly the data the user went on with, unasked; it stays UNVERIFIED", async () => {
    const { r, half } = await stopped(() => HAND);
    expect(r.session.backups.find((b) => b.forFinish === true)?.unverified).toBe("wipe");
    await otafixFinish(r.driver(), req(r), r.session, r.ctx().ctx);
    expect(r.fb.dataAsks).toEqual([]);
    expect(r.regions()).toEqual(half);
  });

  it("Finish asks again when the user had opened a file", async () => {
    const { r } = await stopped((good) => file(good));
    r.fb.dataAnswers = [null];
    await failure(otafixFinish(r.driver(), req(r), r.session, r.ctx().ctx));
    asksOnce(r);
  });

  it("stopped at the double-press, it says where the data is", async () => {
    const r = await rig("old");
    const good = await goodFile(r);
    putImage(r.fb.appArea, r.wipeBin);
    toDrive(r);
    r.closeTap = true;
    r.fb.dataAnswers = [file(good)];
    const e = await failure(otafixUpdate(r.driver(), req(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("E_OTAFIX_PAUSED");
    expect(e.message).toContain("Keep the backup file you opened: the page asks for it again.");
    expect(e.message).not.toContain("held in this tab");
  });

  it.each([
    [
      "the new bootloader did not go on",
      (r: NrfRig): void => {
        r.updaterWrites = null;
      },
      "The node is in its bootloader. ",
    ],
    [
      "the wipe left something",
      (r: NrfRig): void => {
        r.wipeErases = false;
      },
      "is not blank after the wipe. The node is in the maint tool. ",
    ],
  ] as const)("where %s, it says where the data is", async (_, broken, says) => {
    for (const opened of [true, false]) {
      const r = await rig("old");
      const good = await goodFile(r);
      putImage(r.fb.appArea, r.wipeBin);
      toDrive(r);
      broken(r);
      r.fb.dataAnswers = [opened ? file(good) : HAND];
      const e = await failure(otafixUpdate(r.driver(), req(r), r.session, r.ctx().ctx));
      expect(e.message).toContain(
        says +
          (opened
            ? "Keep the backup file you opened: the page asks for it again."
            : "Your backup is held in this tab and in the file you saved."),
      );
      expect(e.message).not.toContain("your backup is in this tab");
    }
  });
});

describe("a node that something else changed since the run was cut off", () => {
  const [, , , during] = CUTS;
  async function stopped(): Promise<{ r: NrfRig; before: Regions; good: Uint8Array }> {
    const r = await rig("old");
    const before = r.regions();
    const s = saving();
    if (during === undefined) throw new Error("no cut");
    await failure(otafixUpdate(during[1](r), req(r, { save: s.save }), r.session, r.ctx().ctx));
    toDrive(r);
    const [good] = s.files;
    if (good === undefined) throw new Error("nothing saved");
    return { r, before, good };
  }
  /** Repaired in another browser, then used: new data under a complete app. */
  function repaired(r: NrfRig, before: Regions): Regions {
    for (const [k, v] of before) r.fb.regions.get(k)?.set(v);
    r.fb.regions.get(2)?.set([1, 2, 3], 100);
    putImage(r.fb.appArea, r.appBin);
    r.fb.become("app");
    return r.regions();
  }

  it("repaired elsewhere: this tab neither finishes it nor asks, and works with its new data", async () => {
    const { r, before } = await stopped();
    const now = repaired(r, before);
    const e = await failure(otafixFinish(r.driver(), req(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("E_REFUSED");
    r.fb.infoText = infoText("0.6.1", STOCK_ID);
    await otafixUpdate(r.driver(), req(r), r.session, r.ctx().ctx);
    expect(r.fb.dataAsks).toEqual([]);
    expect(r.regions()).toEqual(now);
  });

  it("repaired and cut off again elsewhere: this tab's old backup does not go back unasked", async () => {
    const { r, before } = await stopped();
    const now = repaired(r, before);
    putImage(r.fb.appArea, r.fb.maintBin);
    toDrive(r);
    r.fb.dataAnswers = [HAND];
    await otafixFinish(r.driver(), req(r), r.session, r.ctx().ctx);
    asksOnce(r);
    expect(r.regions()).toEqual(now);
  });

  it("a Restore that is cut off leaves it unproven, wherever it goes on", async () => {
    const { r, before, good } = await stopped();
    await restore(r.driver(), restoreReq(good, { app: "backup" }), r.session, r.ctx().ctx);
    expect(r.fb.now).toBe("app");
    // Used since, so the next Restore has something to change from its first file on.
    r.fb.regions.get(1)?.set([1, 2, 3], 100);
    if (during === undefined) throw new Error("no cut");
    await failure(restore(during[1](r), restoreReq(good), r.session, r.ctx().ctx));
    toDrive(r);
    r.fb.dataAnswers = [file(good)];
    await otafixFinish(r.driver(), req(r), r.session, r.ctx().ctx);
    asksOnce(r);
    expect(r.regions()).toEqual(before);
  });

  it("erased here on purpose: what was erased does not come back unasked", async () => {
    const { r, before, good } = await stopped();
    await erase(r.driver(), { files: ["bond.bin", "lfs.bin"] }, r.session, r.ctx().ctx);
    toDrive(r);
    r.fb.dataAnswers = [file(good)];
    await otafixFinish(r.driver(), req(r), r.session, r.ctx().ctx);
    asksOnce(r);
    expect(r.regions()).toEqual(before);
  });

  it("a Back up in between takes nothing away from the run's own backup", async () => {
    const { r, before } = await stopped();
    await backup(r.driver(), { passphrase: null, save: fail }, r.session, r.ctx().ctx).catch(
      () => undefined,
    );
    toDrive(r);
    await otafixFinish(r.driver(), req(r), r.session, r.ctx().ctx);
    expect(r.fb.dataAsks).toEqual([]);
    expect(r.regions()).toEqual(before);
  });
});

describe("a backup in the tab is never proof by itself", () => {
  it("of a healthy node, taken by Back up: Finish still asks once its data is not proven", async () => {
    const r = await rig("new");
    await r.backup(r.driver(), null);
    putImage(r.fb.appArea, r.wipeBin);
    toDrive(r);
    const half = halfData(r);
    r.fb.dataAnswers = [HAND];
    await otafixFinish(r.driver(), req(r), r.session, r.ctx().ctx);
    asksOnce(r);
    expect(r.regions()).toEqual(half);
  });

  it("a node still in the maintenance tool of a run in this tab is asked about too", async () => {
    const r = await rig("new");
    const d = r.driver();
    // The app could not be put back after the backup: the node stays in the tool.
    const reset = d.reset.bind(d);
    d.reset = () => Promise.reject(new DeviceError("SERIAL_LOST", "in-maint", "cut off"));
    await r.backup(d, null);
    d.reset = reset;
    expect(r.fb.runsMaint()).toBe(true);
    r.fb.dataAnswers = [HAND];
    const install = { image: r.images.app, role: null, keepData: true };
    await flash(d, install, r.session, r.ctx().ctx);
    asksOnce(r);
    expect(r.fb.dataAsks[0]?.body).toContain("maintenance tool in place of its app");
  });
});
