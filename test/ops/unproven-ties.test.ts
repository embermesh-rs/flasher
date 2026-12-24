// The drive that is opened and the port that is written must be of one node, whichever way a run
// ends (driver.ts `#dfu`, `#checkDrive`): the maintenance tool compares them at the start of its
// first talk. Here every operation that starts the tool is stopped at every step up to there.
import { describe, expect, it, vi } from "vitest";
import { useFastClock } from "../fast-clock";
import type { RunCtx } from "../../src/drivers/types";
import { boardLabel } from "../../src/drivers/util";
import { DeviceError } from "../../src/drivers/types";
import { backup } from "../../src/ops/backup";
import { erase } from "../../src/ops/erase";
import { flash } from "../../src/ops/flash";
import { otafixFinish, otafixUpdate } from "../../src/ops/otafix";
import { restore } from "../../src/ops/restore";
import { makeBackup } from "../../src/ops/session";
import { DEVICE_HEX, parseReq, DevPort } from "../drivers/nrf52/fake-nrf";
import { putImage } from "../drivers/nrf52/images";
import { RAK, type NrfRig, startsWith } from "./nrf-rig";
import { useOps } from "./setup";
import {
  ARDUINO,
  type Driver,
  HAND,
  OTHER_DRIVE,
  type Regions,
  failure,
  file,
  goodFile,
  halfData,
  meshcore,
  repeaterData,
  req,
  restoreReq,
  signed,
  toDrive,
} from "./unproven-kit";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

useOps();
useFastClock();

const BOND = 1;
const LFS = 2;
const RIGHT = "Is this the right node?";
const NOT_CHECKED =
  "The page could not check that the drive you opened belongs to the node on this port. Another node's app would make unfinished data look complete.\n\nUnplug other nodes of the same kind first: the browser cannot tell them apart.";
const NOT_SENT = `No app was sent, because the page could not check that the drive you opened belongs to the node on this port. The ${boardLabel(RAK)} waits in its bootloader. Unplug other nodes of the same kind`;
/** The release's app was refused: another run sends it. */
const RUN_AGAIN = `${NOT_SENT} and run this again.`;
/** The node's own app was to go back: another run no longer finds it on the node. */
const NOT_PUT_BACK = `${NOT_SENT}, then restore the backup or install firmware.`;
const noSave = (): Promise<void> => Promise.resolve();

interface Kind {
  boot: "new" | "old";
  /** The app on the drive proves its data (EmberMesh), or may be cut off (MeshCore). */
  proven: boolean;
}
interface Op extends Kind {
  run: (r: NrfRig, d: Driver, ctx: RunCtx, good: Uint8Array) => Promise<unknown>;
}
const install = (r: NrfRig, keepData: boolean, skipBackup = true) => ({
  image: r.images.app,
  role: null,
  keepData,
  skipBackup,
});
const OPS: Record<string, Op> = {
  "Back up": {
    boot: "new",
    proven: true,
    run: (r, d, ctx) => backup(d, { passphrase: null, save: noSave }, r.session, ctx),
  },
  Restore: {
    boot: "new",
    proven: true,
    run: (r, d, ctx, good) => restore(d, restoreReq(good), r.session, ctx),
  },
  Erase: {
    boot: "new",
    proven: true,
    run: (r, d, ctx) => erase(d, { files: ["bond.bin"] }, r.session, ctx),
  },
  "Install, start fresh": {
    boot: "new",
    proven: true,
    run: (r, d, ctx) => flash(d, install(r, false), r.session, ctx),
  },
  "Install, with a backup in the tab": {
    boot: "new",
    proven: true,
    run: (r, d, ctx) => flash(d, install(r, true, false), r.session, ctx),
  },
  "Install, with a file": {
    boot: "new",
    proven: false,
    run: (r, d, ctx) => flash(d, install(r, true), r.session, ctx),
  },
  "Update the bootloader": {
    boot: "old",
    proven: true,
    run: (r, d, ctx) => otafixUpdate(d, req(r), r.session, ctx),
  },
  "Finish the update": {
    boot: "new",
    proven: false,
    run: (r, d, ctx) => otafixFinish(d, req(r), r.session, ctx),
  },
};

/** The steps up to the comparison, in order. */
const STEPS = [
  "dfu start",
  "dfu data",
  "dfu stop",
  "the port chooser",
  "INFO",
  "hash 1",
  "hash 2",
] as const;
/** The user stops the run; the step fails once, and works again after; it fails from then on. */
const HOW = ["stop", "once", "for good"] as const;

/** Fail at `step`. Returns whether it was reached. */
function failAt(
  r: NrfRig,
  step: (typeof STEPS)[number],
  how: (typeof HOW)[number],
  stop: () => void,
): { hit: boolean } {
  const { fb } = r;
  const at = { hit: false };
  if (step.startsWith("dfu")) {
    fb.onStep = (s) => {
      if (s !== step || (at.hit && how !== "for good")) return undefined;
      at.hit = true;
      if (how !== "stop") return "cut";
      stop();
      return undefined;
    };
    // The bootloader takes a new update once it was restarted.
    const open = fb.bootPort.open.bind(fb.bootPort);
    fb.bootPort.open = (o) => {
      if (at.hit && fb.now === "boot") {
        fb.dfuSilentAfterData = null;
        fb.doubleTap();
      }
      return open(o);
    };
    return at;
  }
  if (step === "the port chooser") {
    fb.serial.granted.delete(fb.maintPort);
    const pick = fb.ui.pickPort.bind(fb.ui);
    fb.ui.pickPort = (q) => {
      if (!q.purpose.includes("maintenance tool's port")) return pick(q);
      if (at.hit && how !== "for good") return pick(q);
      at.hit = true;
      if (how === "stop") stop();
      return Promise.reject(new DOMException("No port selected by the user.", "NotFoundError"));
    };
    return at;
  }
  const seen = { info: 0, sha: 0 };
  const answer = fb.maintPort.onBytes;
  let lost = 0;
  fb.maintPort.onBytes = (b) => {
    const cmd = parseReq(b)?.cmd;
    if (!at.hit) {
      if (cmd === 1) seen.info++;
      if (cmd === 4) seen.sha++;
      at.hit =
        (step === "INFO" && seen.info === 1) ||
        (step === "hash 1" && seen.sha === 1) ||
        (step === "hash 2" && seen.sha === 2);
      if (at.hit && how === "stop") stop();
    }
    // Three tries are one failure.
    if (at.hit && how !== "stop" && (how === "for good" || lost < 3)) {
      lost++;
      return;
    }
    answer(b);
  };
  return at;
}

const cache = new Map<string, Uint8Array>();
/** A whole node in its bootloader, and a file of it. `other`: another node, with an app of its own. */
async function node(op: Kind, other = false): Promise<{ r: NrfRig; good: Uint8Array }> {
  const r = await signed(op.boot);
  const good = cache.get(op.boot) ?? (await goodFile(await signed(op.boot)));
  cache.set(op.boot, good);
  if (!op.proven) {
    r.fb.appArea.fill(0xff);
    r.fb.appArea.set(meshcore(r));
  }
  if (other) {
    r.fb.appArea[20_000] = (r.fb.appArea[20_000] ?? 0) ^ 1;
    r.fb.regions.get(LFS)?.set([1, 2, 3], 5000);
  }
  toDrive(r);
  r.fb.serial.granted.add(r.fb.maintPort);
  return { r, good };
}

interface End {
  r: NrfRig;
  hit: boolean;
  /** How often the user was asked whether this is the right node. */
  asked: number;
  /** The error and the log. */
  said: string;
}
/** Run `op` on the node of `a`, with the drive of `drive`, and fail at `step`. */
async function end(
  op: Op,
  { r, good }: { r: NrfRig; good: Uint8Array },
  drive: NrfRig,
  step: (typeof STEPS)[number],
  how: (typeof HOW)[number],
): Promise<End> {
  if (drive !== r) r.fb.ui.pickDrive = (q) => drive.fb.ui.pickDrive(q);
  const app = drive.fb.appArea.slice();
  r.session.backups = [
    { ...makeBackup(r.fb.board.name, DEVICE_HEX, new Map([["app.bin", app]])), savedSha256: "00" },
  ];
  r.fb.ui.chooseData = () => Promise.resolve(file(good));
  const ac = new AbortController();
  const at = failAt(r, step, how, () => {
    ac.abort();
  });
  const t = r.ctx(ac.signal);
  const e = await failure(op.run(r, r.driver(), t.ctx, good));
  return {
    r,
    hit: at.hit,
    asked: r.confirms.filter((c) => c.title === RIGHT).length,
    said: [e.message, ...t.logs.map((l) => l.text)].join("\n"),
  };
}

/** `r` gets the data `like`, but for a byte of the part that is compared last. */
function sameButOnePart(r: NrfRig, like: ReadonlyMap<number, Uint8Array>): void {
  for (const [code, x] of r.fb.regions) x.set(like.get(code) ?? x);
  const parts = r.fb.board.backupFiles.filter((f) => f.space === "flash" && f.name !== "app.bin");
  r.fb.regions.get(parts.at(-1)?.name === "bond.bin" ? BOND : LFS)?.set([1, 2, 3], 64);
}

const table = Object.entries(OPS).flatMap(([name, op]) =>
  STEPS.map((step) => [name, step, op] as const),
);

describe("the first talk with the maintenance tool", () => {
  it.each(Object.entries(OPS))("%s: compares the data before anything else", async (_, op) => {
    const { r, good } = await node(op);
    r.session.backups = [
      makeBackup(r.fb.board.name, DEVICE_HEX, new Map([["app.bin", r.fb.appArea.slice()]])),
    ];
    r.fb.ui.chooseData = () => Promise.resolve(file(good));
    await op.run(r, r.driver(), r.ctx().ctx, good);
    // INFO and the two hashes: the steps of the table.
    expect(r.fb.requests.slice(0, 3).map((x) => x.cmd)).toEqual([1, 4, 4]);
    expect(r.confirms.filter((c) => c.title === RIGHT)).toEqual([]);
  });
});

describe("the port of node A with the drive of node B", () => {
  it.each(table)("%s, ended at %s: B's app does not go to A", async (_, step, op) => {
    const other = await node(op, true);
    for (const how of HOW) {
      const a = await node(op);
      putImage(a.r.fb.appArea, a.r.fb.maintBin);
      const now = halfData(a.r);
      // The second hash is asked for only when the first one is the same.
      if (step === "hash 2") sameButOnePart(other.r, now);
      a.r.decline = [RIGHT];
      const e = await end(op, a, other.r, step, how);
      expect(e.hit, how).toBe(true);
      expect(e.r.dfuNames(), how).not.toContain("app");
      // Nor the start of it, by a DFU that failed.
      expect(startsWith(e.r.fb.appArea, other.r.fb.appArea.slice(0, 500)), how).toBe(false);
      expect(e.r.regions(), how).toEqual(now);
      expect(e.asked, how).toBeLessThanOrEqual(1);
      if (e.asked === 1) {
        expect(e.r.bodies, how).toContain(NOT_CHECKED);
        expect(e.said, how).toContain(NOT_PUT_BACK);
      }
      // The tool still answers: no question, for the comparison says whose drive it is.
      if (!step.startsWith("dfu") && how !== "for good") {
        expect(e.asked, how).toBe(0);
        if (how === "once") expect(e.said, how).toContain(OTHER_DRIVE);
      }
    }
  });
});

describe("the port and the drive of node A", () => {
  it.each(table)(
    "%s, ended at %s: one question at most, and its app is back where anything can put it back",
    async (_, step, op) => {
      for (const how of HOW) {
        const a = await node(op);
        const app = a.r.fb.appArea.slice(0, 50_000);
        const now = a.r.regions();
        const e = await end(op, a, a.r, step, how);
        expect(e.hit, how).toBe(true);
        expect(e.r.regions(), how).toEqual(now);
        const compared = !step.startsWith("dfu") && how !== "for good";
        if (compared) expect(e.asked, how).toBe(0);
        else expect(e.asked, how).toBeLessThanOrEqual(1);
        // With the chooser closed each time, the page has no port to bring the node back over.
        if (step === "the port chooser" && how === "for good") continue;
        // No DFU gets through, so the first one left half an image, and nothing goes on after it.
        if (step === "dfu data" && how === "for good") {
          expect(startsWith(e.r.fb.appArea, app), how).toBe(false);
          expect(e.r.dfuNames(), how).toEqual([]);
          continue;
        }
        expect(startsWith(e.r.fb.appArea, app), `${how}: ${e.said}`).toBe(true);
      }
    },
  );
});

describe("other ways to B's app, or its word, on node A", () => {
  /** A: half its data under the maint tool. The user opens the drive of B. */
  async function pair(op: Kind): Promise<NrfRig> {
    const other = await node(op, true);
    const { r } = await node(op);
    putImage(r.fb.appArea, r.fb.maintBin);
    halfData(r);
    r.fb.ui.pickDrive = (q) => other.r.fb.ui.pickDrive(q);
    return r;
  }
  const PROVEN: Kind = { boot: "new", proven: true };
  const UNSEEN: Kind = { boot: "new", proven: false };

  it.each([true, false])(
    "an install that runs no tool: asks before the release's app too (the user says %s)",
    async (yes) => {
      const r = await pair(PROVEN);
      if (!yes) r.decline = [RIGHT];
      const run = flash(r.driver(), install(r, true), r.session, r.ctx().ctx);
      if (yes) await run;
      else expect((await failure(run)).message).toContain(RUN_AGAIN);
      expect(r.bodies.filter((b) => b === NOT_CHECKED)).toHaveLength(1);
      expect(r.dfuNames()).toEqual(yes ? ["release-app"] : []);
    },
  );

  it("the drive of a new node: the user's word on the data is not about A", async () => {
    const { r } = await node(UNSEEN);
    const other = await node(UNSEEN);
    newNode(other.r);
    app((x) => x.fb.maintBin)(r);
    halfData(r);
    r.fb.ui.pickDrive = (q) => other.r.fb.ui.pickDrive(q);
    r.fb.dataAnswers = [HAND];
    r.decline = [RIGHT];
    const e = await failure(flash(r.driver(), install(r, true), r.session, r.ctx().ctx));
    expect(e.message).toContain(RUN_AGAIN);
    expect(r.dfuNames()).toEqual([]);
  });

  it("A ran its own app, stopped as the tool goes on: B's app is not put back unasked", async () => {
    const other = await node(PROVEN, true);
    for (const [step, sent] of [
      ["dfu data", []],
      ["dfu stop", ["maint"]],
    ] as const) {
      const { r } = await node(PROVEN);
      r.fb.become("app");
      r.fb.ui.pickDrive = (q) => other.r.fb.ui.pickDrive(q);
      r.decline = [RIGHT];
      const ac = new AbortController();
      const at = failAt(r, step, "stop", () => {
        ac.abort();
      });
      const run = backup(
        r.driver(),
        { passphrase: null, save: noSave },
        r.session,
        r.ctx(ac.signal).ctx,
      );
      await failure(run);
      expect(at.hit).toBe(true);
      expect(r.dfuNames()).toEqual(sent);
      // Once the tool runs it can still compare.
      expect(r.confirms.filter((c) => c.title === RIGHT)).toHaveLength(step === "dfu data" ? 1 : 0);
    }
  });

  it("stopped as the last of the new app goes on: the run is over, and nothing is put back", async () => {
    for (const start of ["app", "boot"] as const) {
      const { r } = await node(PROVEN);
      r.fb.become(start);
      const ac = new AbortController();
      const at = failAt(r, "dfu stop", "stop", () => {
        ac.abort();
      });
      const d = r.driver();
      await flash(d, install(r, true), r.session, r.ctx(ac.signal).ctx);
      expect(at.hit).toBe(true);
      expect(r.dfuNames()).toEqual(["release-app"]);
      expect(d.mode).toBe("app");
    }
  });

  it("an install that needs no question, cut off: B's app is not put back unasked", async () => {
    const other = await node(PROVEN, true);
    const { r } = await node(PROVEN);
    r.fb.become("app");
    r.fb.ui.pickDrive = (q) => other.r.fb.ui.pickDrive(q);
    r.decline = [RIGHT];
    const at = failAt(r, "dfu data", "once", () => undefined);
    const e = await failure(flash(r.driver(), install(r, true), r.session, r.ctx().ctx));
    expect(at.hit).toBe(true);
    expect(e).toMatchObject({ state: "interrupted" });
    expect(r.bodies.filter((b) => b === NOT_CHECKED)).toHaveLength(1);
    expect(r.dfuNames()).toEqual([]);
  });

  it("A ran its own app, and the page does not know of B's port: compared before B's goes back", async () => {
    const other = await node(PROVEN, true);
    const { r } = await node(PROVEN);
    r.fb.become("app");
    r.fb.ui.pickDrive = (q) => other.r.fb.ui.pickDrive(q);
    const ac = new AbortController();
    failAt(r, "INFO", "stop", () => {
      ac.abort();
    });
    const t = r.ctx(ac.signal);
    const run = backup(r.driver(), { passphrase: null, save: noSave }, r.session, t.ctx);
    const e = await failure(run);
    expect(r.dfuNames()).toEqual(["maint"]);
    expect([e.message, ...t.logs.map((l) => l.text)].join()).toContain(OTHER_DRIVE);
  });

  it("an app seen running once does not vouch for a second node's port", async () => {
    const { r } = await node(PROVEN);
    r.fb.become("app");
    const d = r.driver();
    await d.identify(r.ctx().ctx);
    // A second node of its kind turns up before the next run.
    new DevPort(0x239a, 0x00b3, r.fb.serial).attach(true);
    r.decline = [RIGHT];
    await d.identify(r.ctx().ctx);
    await failure(flash(d, install(r, true), r.session, r.ctx().ctx));
    expect(r.bodies.filter((b) => b === NOT_CHECKED)).toHaveLength(1);
    expect(r.dfuNames()).toEqual([]);
  });

  it("two nodes without data are not told apart by it: asks, though no second one is known", async () => {
    const { r } = await node(PROVEN);
    for (const x of r.fb.regions.values()) x.fill(0xff);
    const d = r.driver();
    await d.identify(r.ctx().ctx);
    await d.learnDeviceId(r.ctx().ctx);
    r.decline = [RIGHT];
    expect((await failure(d.reset(r.ctx().ctx))).code).toBe("DEVICE_UNVERIFIED");
    expect(d.leftWithoutApp).toBe("bootloader");
    expect(r.dfuNames()).toEqual(["maint"]);
  });

  it.each([
    ["after 'Send no app'", "declined", "waits in its bootloader"],
    ["when the app was cut off on its way back", "cut off", "waits in its bootloader"],
    ["when the tool could not be left", "stuck", "is still in the maint tool"],
  ])("Back up says where the node is %s", async (_, how, where) => {
    const { r } = await node(PROVEN);
    if (how !== "cut off") for (const x of r.fb.regions.values()) x.fill(0xff);
    const d = r.driver();
    if (how === "declined") r.decline = [RIGHT];
    else if (how === "stuck") {
      d.reset = () => Promise.reject(new DeviceError("SERIAL_LOST", "in-maint", "cut off"));
    } else {
      const reset = d.reset.bind(d);
      d.reset = (ctx) => {
        r.fb.dfuSilentAfterData = 2;
        return reset(ctx);
      };
    }
    const t = r.ctx();
    await backup(d, { passphrase: null, save: noSave }, r.session, t.ctx);
    expect(t.logs.at(-1)?.text).toContain(`The node ${where};`);
  });

  /** A, wiped in this tab by a run that did not go on; `d` knows its data as unfinished. */
  async function wiped() {
    const { r } = await node(PROVEN);
    const whole = r.regions();
    const app = r.fb.appArea.slice();
    const d = r.driver();
    await d.identify(r.ctx().ctx);
    const wipe = { bin: r.wipeBin, dat: new Uint8Array(14) };
    await d.install({ kind: "nrf-dfu", ...wipe, label: "wipe" }, r.ctx().ctx);
    expect(d.dataUnfinished).toBe(true);
    r.fb.dfus = [];
    return { r, d, whole, app };
  }

  it("data torn in this tab stays so when B's complete app is on the drive", async () => {
    const { r, d } = await wiped();
    const other = await node(PROVEN, true);
    r.fb.ui.pickDrive = (q) => other.r.fb.ui.pickDrive(q);
    expect((await d.identify(r.ctx().ctx)).app).toMatchObject({ proven: true });
    expect(d.dataUnfinished).toBe(true);
    const e = await failure(flash(d, install(r, true), r.session, r.ctx().ctx));
    expect(e.message).toContain(OTHER_DRIVE);
    expect(d.dataUnfinished).toBe(true);
    expect(r.dfuNames()).toEqual(["maint"]);
  });

  it("put right by another tab: compared, and the install goes on without a question", async () => {
    const { r, d, whole, app } = await wiped();
    for (const [code, x] of whole) r.fb.regions.get(code)?.set(x);
    r.fb.appArea.set(app);
    expect((await d.identify(r.ctx().ctx)).app).toMatchObject({ proven: true });
    expect(d.dataUnfinished).toBe(true);
    await flash(d, install(r, true), r.session, r.ctx().ctx);
    expect(d.dataUnfinished).toBe(false);
    expect(r.dfuNames()).toEqual(["maint", "release-app"]);
    expect(r.regions()).toEqual(whole);
    expect(r.confirms.filter((c) => c.title === RIGHT)).toEqual([]);
  });

  it("a repeater put right by another tool: the drive can't show it, so the way on is said", async () => {
    const r = await signed("new", ARDUINO);
    repeater(r);
    const whole = r.regions();
    const own = r.fb.appArea.slice();
    r.fb.serial.granted.add(r.fb.bootPort).add(r.fb.maintPort);
    const d = r.driver();
    await d.identify(r.ctx().ctx);
    const wipe = { bin: r.wipeBin, dat: new Uint8Array(14) };
    await d.install({ kind: "nrf-dfu", ...wipe, label: "wipe" }, r.ctx().ctx);
    expect(d.dataUnfinished).toBe(true);
    for (const [code, x] of whole) r.fb.regions.get(code)?.set(x);
    r.fb.appArea.set(own);
    r.fb.dfus = [];
    // The page finds it in its bootloader first, and sees it run the next time.
    r.fb.dataAnswers = [null];
    const again = () => flash(d, install(r, true), r.session, r.ctx().ctx);
    expect((await failure(again())).code).toBe("E_CANCELLED");
    r.fb.become("app");

    const WAY_ON =
      "If another tool has put the node right since, choose Disconnect, then Connect, and start again.";
    expect((await failure(again())).message).toContain(
      `The data on the node is only partly written or erased, so no app was sent to it. ${WAY_ON}`,
    );
    expect(r.dfuNames()).toEqual([]);
    const t = r.ctx();
    await backup(d, { passphrase: null, save: noSave }, r.session, t.ctx);
    expect(t.logs.at(-1)?.text).toContain(WAY_ON);
    expect(r.dfuNames()).toEqual(["maint"]);

    await d.close();
    r.fb.dataAnswers = [HAND];
    await flash(r.driver(), install(r, true), r.session, r.ctx().ctx);
    expect(r.regions()).toEqual(whole);
    expect(startsWith(r.fb.appArea, r.appBin)).toBe(true);
  });

  it("'Send no app' is forgotten at the next run, not only at Disconnect", async () => {
    const r = await pair(PROVEN);
    const d = r.driver();
    r.decline = [RIGHT];
    await failure(flash(d, install(r, true), r.session, r.ctx().ctx));
    r.decline = [];
    await flash(d, install(r, true), r.session, r.ctx().ctx);
    expect(r.confirms.filter((c) => c.title === RIGHT)).toHaveLength(2);
    expect(r.dfuNames()).toEqual(["release-app"]);
  });
});

/** What the user says to the question about the data, if it comes. */
type Answer = "file" | "hand" | "cancel";
interface Run {
  op: Op;
  answer: Answer;
}
const op = (name: string): Op => {
  const o = OPS[name];
  if (o === undefined) throw new Error(name);
  return o;
};
const RUNS: Record<string, Run> = {
  ...Object.fromEntries(Object.entries(OPS).map(([k, o]) => [k, { op: o, answer: "file" }])),
  "Install, going on": { op: op("Install, with a file"), answer: "hand" },
  "Install, going on, with a backup in the tab": {
    op: op("Install, with a backup in the tab"),
    answer: "hand",
  },
  "Install, cancelled": { op: op("Install, with a file"), answer: "cancel" },
  "Update, going on": { op: op("Update the bootloader"), answer: "hand" },
  "Update, cancelled": { op: op("Update the bootloader"), answer: "cancel" },
  "Finish, going on": { op: op("Finish the update"), answer: "hand" },
  "Finish, cancelled": { op: op("Finish the update"), answer: "cancel" },
};

type Put = (r: NrfRig) => void;
const app =
  (img: (r: NrfRig) => Uint8Array): Put =>
  (r) => {
    r.fb.appArea.fill(0xff);
    r.fb.appArea.set(img(r));
  };
const both =
  (...puts: Put[]): Put =>
  (r) => {
    for (const p of puts) p(r);
  };
const healthy: Put = () => undefined;
const repeater = both(app(meshcore), (r) => repeaterData(r, 2));
const newNode = both(
  app(() => new Uint8Array(0)),
  (r) => repeaterData(r, 0),
);
/** What a cut-off run left, or a wiped node. */
const LEFT: Record<string, Put> = {
  "half its data": both(
    app((r) => r.fb.maintBin),
    halfData,
  ),
  "half a repeater's data": both(
    app((r) => r.fb.maintBin),
    (r) => repeaterData(r, 1),
  ),
  "its data wiped": both(
    app((r) => r.wipeBin),
    (r) => repeaterData(r, 0),
  ),
};

interface Went {
  error: string | null;
  /** How often the user was asked whether this is the right node. */
  asked: number;
  apps: string[];
  data: Regions;
}
/** Run it on `r`, which answers `yes` or no to the question about the node. */
async function went({ op: o, answer }: Run, r: NrfRig, drive: NrfRig, yes: boolean): Promise<Went> {
  const good = cache.get(o.boot) ?? (await goodFile(await signed(o.boot)));
  cache.set(o.boot, good);
  r.fb.serial.granted.add(r.fb.maintPort);
  const own = r.fb.ui.pickDrive.bind(r.fb.ui);
  r.fb.ui.pickDrive = async (q) => {
    const mine = await own(q);
    // The other node has the same bootloader, before the update and after it.
    return drive === r ? mine : { ...(await drive.fb.ui.pickDrive(q)), infoUf2: mine.infoUf2 };
  };
  const inTab = new Map([["app.bin" as const, drive.fb.appArea.slice()]]);
  r.session.backups = [{ ...makeBackup(RAK, DEVICE_HEX, inTab), savedSha256: "00" }];
  r.fb.ui.chooseData = () =>
    Promise.resolve(answer === "file" ? file(good) : answer === "hand" ? HAND : null);
  if (!yes) r.decline = [RIGHT];
  let error: string | null = null;
  try {
    await o.run(r, r.driver(), r.ctx().ctx, good);
  } catch (e) {
    error = (e as Error).message;
  }
  return {
    error,
    asked: r.confirms.filter((c) => c.title === RIGHT).length,
    apps: r.dfuNames().filter((n) => n.endsWith("app")),
    data: r.regions(),
  };
}

/** The drive that the user opens is of such a node. Its app is not that of node A. */
const OTHERS: Record<string, Put> = {
  "an EmberMesh node": healthy,
  "a MeshCore repeater": repeater,
  "a new node": newNode,
};
/**
 * The runs that need no word on the node, and the app they send: the maintenance tool answered on
 * this port, and the data under the app is from a file, erased, or what was asked about since.
 */
const FREE: Record<string, string> = {
  Restore: "app",
  "Install, start fresh": "release-app",
  "Install, with a backup in the tab": "release-app",
  "Install, with a file": "release-app",
  "Update the bootloader": "release-app",
  "Finish the update": "release-app",
  "Update, going on": "release-app",
  "Finish, going on": "release-app",
};

describe.each(Object.entries(OTHERS))("the drive of %s, to the end of the run", (other, putB) => {
  it.each(Object.entries(LEFT))("A has %s: no app goes there on B's word", async (left, putA) => {
    // What the drive shows of the data differs from A's, so the tool tells them apart.
    const differ = other === "an EmberMesh node" || left === "half its data";
    for (const [name, run] of Object.entries(RUNS)) {
      const pair = async (yes: boolean): Promise<Went & { before: Regions }> => {
        const b = await signed(run.op.boot);
        putB(b);
        if (putB !== newNode) b.fb.appArea[20_000] = (b.fb.appArea[20_000] ?? 0) ^ 1;
        toDrive(b);
        const a = await signed(run.op.boot);
        putA(a);
        toDrive(a);
        const before = a.regions();
        return { ...(await went(run, a, b, yes)), before };
      };
      const no = await pair(false);
      const free = differ ? undefined : FREE[name];
      expect(no.apps, name).toEqual(free === undefined ? [] : [free]);
      if (free !== undefined) {
        const inFile = (await signed(run.op.boot)).regions();
        const blank = new Map([...inFile].map(([k, v]) => [k, v.slice().fill(0xff)]));
        const own = run.answer === "hand";
        const under = own ? no.before : name === "Install, start fresh" ? blank : inFile;
        expect(no.data, name).toEqual(under);
      }
      const yes = await pair(true);
      expect([no.asked, yes.asked], name).toEqual(no.asked === 0 ? [0, 0] : [1, 1]);
      // It is that question alone which holds the app back.
      expect(yes.apps.length, name).toBe(no.apps.length + no.asked);
    }
  });
});

describe("one node alone", () => {
  const IN_REPEATER = [
    "Back up",
    "Erase",
    "Install, going on",
    "Install, going on, with a backup in the tab",
    "Update, cancelled",
    "Finish, cancelled",
  ];
  const NO_TOOL = ["Install, with a file", "Install, going on", "Install, cancelled"];
  /** Its state, whether it is in its bootloader, and the runs that ask about the node. */
  const table: [string, Put, "running" | "in its bootloader", string[]][] = [
    ["a healthy EmberMesh node", healthy, "running", []],
    // Its app proves its data, so these three are one: an install that starts no tool.
    ["a healthy EmberMesh node", healthy, "in its bootloader", NO_TOOL],
    ["a MeshCore repeater", repeater, "running", []],
    ["a MeshCore repeater", repeater, "in its bootloader", IN_REPEATER],
    ["a MeshCore companion", app(meshcore), "in its bootloader", ["Install, going on"]],
    [
      "a new node",
      newNode,
      "in its bootloader",
      ["Install, going on", "Install, going on, with a backup in the tab"],
    ],
    ...Object.entries(LEFT).map(([k, put]): [string, Put, "in its bootloader", string[]] => [
      `a node with ${k}`,
      put,
      "in its bootloader",
      ["Install, going on"],
    ]),
  ];
  it.each(table)(
    "%s: asked about the node in no other run, and once (%#)",
    async (_, put, at, asks) => {
      const got: string[] = [];
      for (const [name, run] of Object.entries(RUNS)) {
        const r = await signed(run.op.boot, put === repeater && at === "running" ? ARDUINO : {});
        put(r);
        if (at !== "running") toDrive(r);
        const w = await went(run, r, r, true);
        expect(w.asked, name).toBeLessThanOrEqual(1);
        if (w.asked === 1) got.push(name);
        // It goes through, or is refused for another reason, before anything is sent.
        expect(w.error ?? "", name).toMatch(
          /^$|^Cancelled\.$|^Back up this device first|has no stopped bootloader update/,
        );
      }
      expect(got).toEqual(asks);
    },
  );
});
