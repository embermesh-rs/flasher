// Two nodes of one model: the drive that is judged and the port that is written must be of the
// same node (docs/using.md, "Unverified data"; driver.ts `#checkDrive`).
import { describe, expect, it, vi } from "vitest";
import { useFastClock } from "../fast-clock";
import { backup } from "../../src/ops/backup";
import { flash } from "../../src/ops/flash";
import { restore } from "../../src/ops/restore";
import { DevPort } from "../drivers/nrf52/fake-nrf";
import { putImage } from "../drivers/nrf52/images";
import { NrfRig, startsWith } from "./nrf-rig";
import { useOps } from "./setup";
import {
  HAND,
  NODE_Q,
  OTHER_DRIVE,
  asksOnce,
  failure,
  file,
  goodFile,
  halfData,
  remade,
  restoreReq,
  rig,
  toDrive,
} from "./unproven-kit";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

useOps();
useFastClock();

const BOND = 1;
const LFS = 2;

/** Node A: half of its data, under the maint tool, in its bootloader. */
async function nodeA(): Promise<NrfRig> {
  const a = await rig("new");
  putImage(a.fb.appArea, a.fb.maintBin);
  halfData(a);
  toDrive(a);
  return a;
}
/** Node B: whole, with an app of its own, in its bootloader. */
async function nodeB(sameBonds: boolean): Promise<NrfRig> {
  const b = await rig("new");
  b.fb.appArea[20_000] = (b.fb.appArea[20_000] ?? 0) ^ 1;
  b.fb.regions.get(LFS)?.set([1, 2, 3], 5000);
  if (!sameBonds) b.fb.regions.get(BOND)?.set([1, 2, 3], 64);
  toDrive(b);
  return b;
}
/** The user opens B's drive while A is on the port. */
function driveOf(a: NrfRig, b: NrfRig): () => void {
  const own = a.fb.ui.pickDrive.bind(a.fb.ui);
  a.fb.ui.pickDrive = (q) => b.fb.ui.pickDrive(q);
  return () => {
    a.fb.ui.pickDrive = own;
  };
}
const noSave = (): Promise<void> => Promise.resolve();

describe.each([
  ["equal", true],
  ["different", false],
] as const)("the drive of node B with the port of node A, %s bond areas", (_, sameBonds) => {
  it("Back up: nothing is kept, no app goes to A, and the right drive then works", async () => {
    const a = await nodeA();
    const b = await nodeB(sameBonds);
    const now = a.regions();
    const own = driveOf(a, b);
    const d = a.driver();
    const e = await failure(backup(d, { passphrase: null, save: noSave }, a.session, a.ctx().ctx));
    expect(e.code).toBe("OTHER_NODES_DRIVE");
    expect(e.message).toContain(OTHER_DRIVE);
    expect(a.session.backups).toEqual([]);
    expect(a.dfuNames()).toEqual(["maint"]);
    expect(startsWith(a.fb.appArea, b.fb.appArea.subarray(0, 50_000))).toBe(false);
    expect(a.regions()).toEqual(now);
    // Nothing of B is left in the driver.
    expect([d.identity, d.deviceId, d.bootInfo]).toEqual([null, null, null]);
    // So no other app goes on either, unasked.
    a.decline = ["Is this the right node?"];
    const image = { bin: a.appBin, dat: new Uint8Array(14) };
    const sent = d.install({ kind: "nrf-dfu", ...image, label: "app" }, a.ctx().ctx);
    expect((await failure(sent)).code).toBe("DEVICE_UNVERIFIED");
    a.decline = [];

    own();
    await backup(d, { passphrase: null, save: noSave }, a.session, a.ctx().ctx);
    expect(a.session.backups.map((x) => x.unverified)).toEqual(["maint"]);
  });

  it("Restore: nothing is written", async () => {
    const a = await rig("new");
    const good = await goodFile(a);
    putImage(a.fb.appArea, a.fb.maintBin);
    const now = halfData(a);
    toDrive(a);
    driveOf(a, await nodeB(sameBonds));
    const e = await failure(restore(a.driver(), restoreReq(good), a.session, a.ctx().ctx));
    expect(e.message).toContain(OTHER_DRIVE);
    expect(a.dfuNames()).toEqual(["maint"]);
    expect(a.regions()).toEqual(now);
  });
});

describe("a node whose data is all erased", () => {
  /** Its app is complete, and a second bootloader port of this kind may be attached. */
  async function blankData(rival: boolean): Promise<NrfRig> {
    const r = await rig("new");
    for (const x of r.fb.regions.values()) x.fill(0xff);
    toDrive(r);
    if (rival) new DevPort(0x239a, 0x00b3, r.fb.serial).attach(true);
    return r;
  }

  it("counts as unproven while another bootloader of its kind is attached", async () => {
    const r = await blankData(true);
    const id = await r.driver().identify(r.ctx().ctx);
    expect(id.app).toMatchObject({ proven: false, why: "not-seen-running" });
    const install = { image: r.images.app, role: null, keepData: true, skipBackup: true };
    r.fb.dataAnswers = [null];
    await failure(flash(r.driver(), install, r.session, r.ctx().ctx));
    asksOnce(r, NODE_Q);
  });

  it("is proven by its app when it is the only one", async () => {
    const r = await blankData(false);
    expect((await r.driver().identify(r.ctx().ctx)).app).toMatchObject({ proven: true });
  });
});

describe("a CURRENT.UF2 that does not reach all of the data", () => {
  const LFS_AT = 0xd_4000;
  it.each([
    ["short of /lfs", LFS_AT, "info", "only the Bluetooth pairings were cross-checked"],
    ["short of the bond store", 0xd_0000, "warn", "could not be cross-checked"],
  ] as const)("%s: says so, and goes on as before", async (_, end, level, says) => {
    const r = await rig("new");
    r.driveEnd = end;
    const t = r.ctx();
    await backup(r.driver(), { passphrase: null, save: noSave }, r.session, t.ctx);
    expect(t.logs.filter((l) => l.level === level && l.text.includes(says))).toHaveLength(1);
    expect(r.session.backups).toHaveLength(1);
    expect(r.fb.now).toBe("app");
  });

  it("one whole sector of /lfs is enough to tell two nodes apart", async () => {
    const a = await nodeA();
    a.fb.regions.get(LFS)?.fill(0xff);
    const b = await nodeB(true);
    b.driveEnd = LFS_AT + 0x1000 + 0x300;
    driveOf(a, b);
    const e = await failure(
      backup(a.driver(), { passphrase: null, save: noSave }, a.session, a.ctx().ctx),
    );
    expect(e.message).toContain(OTHER_DRIVE);
  });
});

describe("data that a run left torn, gone on with in the same driver", () => {
  const install = (r: NrfRig) => ({
    image: r.images.app,
    role: null,
    keepData: true,
    skipBackup: true,
  });
  /** An Install with a file, cut off at its second sector. */
  async function torn() {
    const r = await rig("new");
    r.fb.regions.get(LFS)?.fill(0x11, 0, 3 * 4096);
    const whole = r.regions();
    const good = await goodFile(r);
    putImage(r.fb.appArea, r.wipeBin);
    toDrive(r);
    halfData(r);
    const d = r.driver();
    r.fb.dataAnswers = [file(good)];
    r.fb.onStep = (s) => (s === "write" ? "cut" : undefined);
    await failure(flash(d, install(r), r.session, r.ctx().ctx));
    r.fb.onStep = () => undefined;
    r.fb.maintSilent = false;
    expect(d.dataUnfinished).toBe(true);
    r.fb.dataAsks = [];
    return { r, d, whole, good };
  }

  it("Install, go on with what is there: it completes", async () => {
    const { r, d } = await torn();
    const now = r.regions();
    r.fb.dataAnswers = [HAND];
    await flash(d, install(r), r.session, r.ctx().ctx);
    asksOnce(r);
    expect(r.regions()).toEqual(now);
    expect(startsWith(r.fb.appArea, r.appBin)).toBe(true);
    expect(r.fb.now).toBe("app");
    expect(d.dataUnfinished).toBe(false);
  });

  it("Restore with a file that lacks a part, go on: it completes and the app is back", async () => {
    const r = await rig("new");
    // Every file has something to change, so the run is cut off in the first one.
    const good = await goodFile(r);
    const app = r.fb.appArea.slice(0, 50_000);
    for (const x of r.fb.regions.values()) x.set([1, 2, 3], 100);
    const d = r.driver();
    r.fb.onStep = (s) => (s === "write" ? "cut" : undefined);
    await failure(restore(d, restoreReq(good), r.session, r.ctx().ctx));
    r.fb.onStep = () => undefined;
    r.fb.maintSilent = false;
    expect(d.dataUnfinished).toBe(true);
    const bonds = r.regions().get(BOND);

    const lacks = await remade(good, (f) => f.delete("bond.bin"));
    r.fb.dataAnswers = [HAND];
    await restore(d, restoreReq(lacks), r.session, r.ctx().ctx);
    asksOnce(r, "This backup file does not hold everything");
    expect(r.regions().get(BOND)).toEqual(bonds);
    expect(startsWith(r.fb.appArea, app)).toBe(true);
    expect(r.fb.now).toBe("app");
  });

  it("Restore twice on a node with half an app: the file's app goes on", async () => {
    const r = await rig("new");
    const before = r.regions();
    const good = await goodFile(r);
    const app = r.fb.appArea.slice(0, 50_000);
    putImage(r.fb.appArea, app, 40_000);
    toDrive(r);
    halfData(r);
    const d = r.driver();
    r.fb.onStep = (s) => (s === "write" ? "cut" : undefined);
    await failure(restore(d, restoreReq(good), r.session, r.ctx().ctx));
    r.fb.onStep = () => undefined;
    r.fb.maintSilent = false;
    await restore(d, restoreReq(good), r.session, r.ctx().ctx);
    expect(r.regions()).toEqual(before);
    expect(startsWith(r.fb.appArea, app)).toBe(true);
    expect(r.fb.now).toBe("app");
  });
});
