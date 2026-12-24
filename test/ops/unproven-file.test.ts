// The rule "the node decides whether its data is proven" (docs/using.md, "Unverified data"), for
// backup files: UNVERIFIED ones, and what the question does with the file that is opened.
import { describe, expect, it, vi } from "vitest";
import { useFastClock } from "../fast-clock";
import { backup } from "../../src/ops/backup";
import { flash } from "../../src/ops/flash";
import { otafixFinish } from "../../src/ops/otafix";
import { restore } from "../../src/ops/restore";
import { putImage } from "../drivers/nrf52/images";
import { RAK, NrfRig, startsWith } from "./nrf-rig";
import { useOps } from "./setup";
import {
  type Regions,
  HAND,
  NODE_Q,
  FILE_Q,
  file,
  failure,
  rig,
  saving,
  req,
  restoreReq,
  goodFile,
  remade,
  halfData,
  toDrive,
  inDrive,
  meshcore,
  older,
  running,
  zephcore,
  xiao,
  ARDUINO,
  asksOnce,
} from "./unproven-kit";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

useOps();
useFastClock();

describe("an UNVERIFIED backup file", () => {
  /** A file of a node whose data was half there. */
  async function halfFile(r: NrfRig): Promise<{ bytes: Uint8Array; name: string; half: Regions }> {
    const whole = r.regions();
    const app = r.fb.appArea.slice();
    putImage(r.fb.appArea, r.wipeBin);
    toDrive(r);
    const half = halfData(r);
    const s = saving();
    await backup(r.driver(), { passphrase: null, save: s.save }, r.session, r.ctx().ctx);
    r.session.clear();
    for (const [k, v] of whole) r.fb.regions.get(k)?.set(v);
    r.fb.appArea.set(app);
    r.fb.become("app");
    const [bytes] = s.files;
    const [name] = s.names;
    if (bytes === undefined || name === undefined) throw new Error("nothing saved");
    return { bytes, name, half };
  }

  it("Restore asks about it, on a healthy node too: go on, another file, or cancel", async () => {
    const r = await rig("new");
    const before = r.regions();
    const { bytes, name, half } = await halfFile(r);
    // Renamed: its name says nothing now.
    const renamed = restoreReq(bytes, { name: "my-backup.tar" });
    r.fb.dataAnswers = [null];
    const e = await failure(restore(r.driver(), renamed, r.session, r.ctx().ctx));
    expect(e.code).toBe("E_CANCELLED");
    expect(r.regions()).toEqual(before);

    r.fb.dataAnswers = [HAND];
    await restore(r.driver(), renamed, r.session, r.ctx().ctx);
    expect(r.regions()).toEqual(half);
    expect(r.fb.dataAsks.map((q) => q.title)).toEqual([FILE_Q, FILE_Q]);
    expect(r.fb.dataAsks[0]?.body).toContain("my-backup.tar was made while");

    for (const [k, v] of before) r.fb.regions.get(k)?.set(v);
    const good = await goodFile(r);
    halfData(r);
    r.fb.dataAnswers = [file(good)];
    await restore(r.driver(), restoreReq(bytes, { name }), r.session, r.ctx().ctx);
    expect(r.regions()).toEqual(before);
  });

  it("chosen in the question, or opened before Finish, it is asked about as well", async () => {
    const r = await rig("new");
    const { bytes, name, half } = await halfFile(r);
    putImage(r.fb.appArea, r.wipeBin);
    toDrive(r);
    r.fb.dataAnswers = [file(bytes, name), HAND];
    await otafixFinish(r.driver(), req(r), r.session, r.ctx().ctx);
    expect(r.fb.dataAsks.map((q) => q.title)).toEqual([NODE_Q, FILE_Q]);
    expect(r.regions()).toEqual(half);

    r.fb.dataAsks = [];
    putImage(r.fb.appArea, r.wipeBin);
    toDrive(r);
    r.fb.dataAnswers = [HAND];
    const archive = { bytes, passphrase: null, name };
    await otafixFinish(r.driver(), req(r, { archive }), r.session, r.ctx().ctx);
    asksOnce(r, FILE_Q);
  });

  it("the mark inside the file is enough, when neither its name nor its app says so", async () => {
    const r = await rig("new");
    inDrive(meshcore)(r); // named, but not seen running
    const s = saving();
    await backup(r.driver(), { passphrase: null, save: s.save }, r.session, r.ctx().ctx);
    r.session.clear();
    running(older)(r);
    r.fb.become("app");
    const [bytes] = s.files;
    if (bytes === undefined) throw new Error("nothing saved");
    r.fb.dataAnswers = [HAND];
    await restore(r.driver(), restoreReq(bytes), r.session, r.ctx().ctx);
    asksOnce(r, FILE_Q);
  });

  it.each([
    ["MeshCore", meshcore, "the page could not see MeshCore run"],
    ["ZephCore", zephcore, "the page could not see ZephCore run"],
  ] as const)(
    "one whose %s was only not seen to run: no run stopped, so going on is the default",
    async (_, app, says) => {
      const r = await rig("new");
      inDrive(app)(r);
      const s = saving();
      await backup(r.driver(), { passphrase: null, save: s.save }, r.session, r.ctx().ctx);
      r.session.clear();
      const [bytes] = s.files;
      if (bytes === undefined) throw new Error("nothing saved");
      running(older)(r);
      r.fb.become("app");
      r.fb.dataAnswers = [HAND];
      await restore(r.driver(), restoreReq(bytes), r.session, r.ctx().ctx);
      expect(r.fb.dataAsks).toEqual([
        {
          title: FILE_Q,
          body: `mine.tar was made while ${says}, so it could not tell whether the node's data was complete. If the node worked then, the file is good: go on with it.\n\nIf you go on, what is in this file replaces the data on the node.`,
          open: "Open another backup file",
          goOn: "Go on with this file",
          goOnFirst: true,
        },
      ]);

      // Any other reason: a run did stop, and the older file is the better one.
      r.fb.dataAsks = [];
      const half = await halfFile(r);
      r.fb.dataAnswers = [HAND];
      await restore(r.driver(), restoreReq(half.bytes), r.session, r.ctx().ctx);
      expect(r.fb.dataAsks[0]?.goOnFirst).toBeUndefined();
      expect(r.fb.dataAsks[0]?.body).toContain("Best: open a backup file you saved before");
    },
  );

  it.each([
    ["RAK3401", () => rig("new"), [1, 2]],
    ["RAK3401, with pairings: they are written before the identity", () => rig("new"), [2]],
    ["XIAO, with data on its external flash", xiao, [1, 2]],
  ] as const)(
    "one without an identity: going on is not the default (%s)",
    async (_, on, erased) => {
      const r = await on();
      inDrive(meshcore)(r);
      for (const code of erased) r.fb.regions.get(code)?.fill(0xff);
      const s = saving();
      await backup(r.driver(), { passphrase: null, save: s.save }, r.session, r.ctx().ctx);
      const [bytes] = s.files;
      if (bytes === undefined) throw new Error("nothing saved");
      toDrive(r);
      r.fb.dataAnswers = [null];
      await failure(restore(r.driver(), restoreReq(bytes), r.session, r.ctx().ctx));
      asksOnce(r, FILE_Q);
      expect(r.fb.dataAsks[0]?.body).toContain("could not see MeshCore run");
      expect(r.fb.dataAsks[0]?.goOnFirst).toBe(false);
    },
  );

  it("one made by an older page is known by its name, or by the tool in its app.bin", async () => {
    const r = await rig("new");
    const good = await goodFile(r);
    r.fb.dataAnswers = [HAND];
    const old = restoreReq(good, { name: `PARTIAL-${RAK}.tar` });
    await restore(r.driver(), old, r.session, r.ctx().ctx);
    asksOnce(r, FILE_Q);

    r.fb.dataAsks = [];
    r.fb.dataAnswers = [HAND];
    const tool = await remade(good, (f) => {
      const app = f.get("app.bin")?.fill(0xff);
      if (app === undefined) throw new Error("no app.bin");
      putImage(app, r.wipeBin);
    });
    await restore(r.driver(), restoreReq(tool), r.session, r.ctx().ctx);
    asksOnce(r, FILE_Q);
  });
});

describe("a backup file that lacks a part", () => {
  const LACKS_Q = "This backup file does not hold everything";
  /** A node that a stopped run left with the wipe tool, and a good file without the pairings. */
  async function cut(): Promise<{ r: NrfRig; before: Regions; bytes: Uint8Array }> {
    const r = await rig("new");
    const before = r.regions();
    const bytes = await remade(await goodFile(r), (f) => f.delete("bond.bin"));
    inDrive((x) => x.wipeBin)(r);
    halfData(r);
    return { r, before, bytes };
  }

  it("Finish says that the part stays empty, and goes on only when told to", async () => {
    const { r, before, bytes } = await cut();
    const now = r.regions();
    r.fb.dataAnswers = [file(bytes), null];
    const e = await failure(otafixFinish(r.driver(), req(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("E_CANCELLED");
    expect(r.regions()).toEqual(now);
    expect(r.fb.dataAsks.map((q) => q.title)).toEqual([NODE_Q, LACKS_Q]);
    expect(r.fb.dataAsks[1]?.body).toContain("It does not hold the Bluetooth pairings.");
    expect(r.fb.dataAsks[1]?.body).toContain("so that part stays empty");

    toDrive(r);
    r.fb.dataAnswers = [file(bytes), HAND];
    await otafixFinish(r.driver(), req(r), r.session, r.ctx().ctx);
    expect(
      r
        .regions()
        .get(1)
        ?.every((x) => x === 0xff),
    ).toBe(true);
    expect(r.regions().get(2)).toEqual(before.get(2));
  });

  it("Restore says that the part stays as it is, and why that may not be complete", async () => {
    const { r, before, bytes } = await cut();
    const now = r.regions();
    r.fb.dataAnswers = [HAND];
    await restore(r.driver(), restoreReq(bytes), r.session, r.ctx().ctx);
    asksOnce(r, LACKS_Q);
    expect(r.fb.dataAsks[0]?.body).toContain("holds the wipe tool in place of its app. So that");
    expect(r.regions().get(1)).toEqual(now.get(1));
    expect(r.regions().get(2)).toEqual(before.get(2));
  });

  it("is not asked about on a node that runs its app", async () => {
    const { r, bytes } = await cut();
    running(older)(r);
    r.fb.become("app");
    await restore(r.driver(), restoreReq(bytes), r.session, r.ctx().ctx);
    expect(r.fb.dataAsks).toEqual([]);
  });
});

describe("the question itself", () => {
  async function cut(): Promise<{ r: NrfRig; before: Regions; good: Uint8Array }> {
    const r = await rig("new");
    const before = r.regions();
    const good = await goodFile(r);
    inDrive((x) => x.wipeBin)(r);
    halfData(r);
    return { r, before, good };
  }

  it("keeps asking, and says why, until the file fits: damaged, another node's, declined", async () => {
    const { r, before, good } = await cut();
    const other = await rig("new");
    other.fb.deviceId = Uint8Array.from(Buffer.from("FEDCBA9876543210", "hex"));
    const theirs = await goodFile(other);
    const damaged = good.slice();
    damaged[2000] = (damaged[2000] ?? 0) ^ 1;
    const opened = [file(damaged), file(theirs), file(good), file(good)];
    r.fb.dataAnswers = [...opened];
    // The third is declined at the plaintext warning, the fourth is not.
    let warned = 0;
    const confirm = r.fb.ui.confirm.bind(r.fb.ui);
    r.fb.ui.confirm = async (q) =>
      (await confirm(q)) && !(q.title === "Unencrypted backup" && ++warned === 2);
    await otafixFinish(r.driver(), req(r), r.session, r.ctx().ctx);
    const errors = r.fb.dataAsks.map((q) => q.error);
    expect(errors[0]).toBeUndefined();
    expect(errors[1]).toMatch(/^That file cannot be used\. /);
    expect(errors[2]).toBe("That backup file is from another node. Open one of this node.");
    expect(errors[3]).toBe("That file was not opened.");
    // None of them stays in memory.
    expect(opened.every((c) => c.from === "file" && c.bytes.every((x) => x === 0))).toBe(true);
    expect(r.regions()).toEqual(before);
  });

  it("Install learns only later whose file it is: another node's changes nothing", async () => {
    const { r } = await cut();
    const now = r.regions();
    const other = await rig("new");
    other.fb.deviceId = Uint8Array.from(Buffer.from("FEDCBA9876543210", "hex"));
    r.fb.dataAnswers = [file(await goodFile(other))];
    const install = { image: r.images.app, role: null, keepData: true, skipBackup: true };
    const e = await failure(flash(r.driver(), install, r.session, r.ctx().ctx));
    expect(e.message).toContain("The backup file you opened is from another node.");
    expect(r.regions()).toEqual(now);
  });

  it("Install cut off while the file's data goes on leaves no app over it, and asks again", async () => {
    const { r, before, good } = await cut();
    const install = { image: r.images.app, role: null, keepData: true, skipBackup: true };
    r.fb.dataAnswers = [file(good)];
    r.fb.loseWrites = 99;
    await failure(flash(r.driver(), install, r.session, r.ctx().ctx));
    r.fb.loseWrites = 0;
    expect(r.fb.runsMaint()).toBe(true);
    r.fb.dataAsks = [];
    r.fb.dataAnswers = [file(good)];
    await flash(r.driver(), install, r.session, r.ctx().ctx);
    asksOnce(r);
    expect(r.regions()).toEqual(before);
  });

  it("without a backup in the tab, Install names both ways on", async () => {
    const { r } = await cut();
    const install = { image: r.images.app, role: null, keepData: true };
    const e = await failure(flash(r.driver(), install, r.session, r.ctx().ctx));
    expect(e.code).toBe("E_NO_BACKUP");
    expect(e.message).toContain("Back up this device first.");
    expect(e.message).toContain("open it on the Restore tab");
  });

  it("a cancelled Install leaves the bootloader, so that the same tab then sees the app run", async () => {
    const r = await rig("new", ARDUINO);
    running(meshcore)(r);
    toDrive(r);
    const now = r.regions();
    const d = r.driver();
    const install = { image: r.images.app, role: null, keepData: true, skipBackup: true };
    r.fb.dataAnswers = [null];
    const e = await failure(flash(d, install, r.session, r.ctx().ctx));
    expect(e.code).toBe("E_CANCELLED");
    expect(r.fb.instructions.at(-1)).toBe("Restart the board");
    r.fb.resetOnce();
    r.fb.dataAsks = [];
    await flash(d, install, r.session, r.ctx().ctx);
    expect(r.fb.dataAsks).toEqual([]);
    expect(r.regions()).toEqual(now);
    expect(startsWith(r.fb.appArea, r.appBin)).toBe(true);
  });

  it("Finish names the file opened for the update, else the one it had you save, and says when the data is gone already", async () => {
    const r = await rig("new");
    inDrive((x) => x.wipeBin)(r);
    r.fb.dataAnswers = [null, null];
    await failure(otafixFinish(r.driver(), req(r), r.session, r.ctx().ctx));
    for (const x of r.fb.regions.values()) x.fill(0xff);
    toDrive(r);
    await failure(otafixFinish(r.driver(), req(r), r.session, r.ctx().ctx));
    const [some, none] = r.fb.dataAsks.map((q) => q.body);
    const best =
      "Best: open the backup file you opened for the bootloader update. If you opened none, open the one that the update had you save. An older file of this node also works, but may lack newer contacts.";
    const gone =
      "The node's data is already erased. If you go on, nothing comes back and the node gets a new identity.";
    expect(some).toContain(best);
    expect(some).not.toContain(gone);
    expect(none).toContain(best);
    expect(none).toContain(gone);
  });

  const KEEPS = "If you go on, this install keeps the data that is on the node now.";
  it.each([
    [
      "an app the page doesn't know",
      () => new Uint8Array(9_000),
      "such as Meshtastic or the program the board came with? Then cancel and choose Start fresh",
    ],
    [
      "no app",
      () => new Uint8Array(0),
      "The node has no app. Is it new? Then there is no data to keep: go on.",
    ],
  ])("Install on a node with %s asks what fits it", async (_, img, says) => {
    const r = await rig("new");
    inDrive(img)(r);
    r.fb.dataAnswers = [null];
    const install = { image: r.images.app, role: null, keepData: true, skipBackup: true };
    await failure(flash(r.driver(), install, r.session, r.ctx().ctx));
    const [q] = r.fb.dataAsks;
    expect(q?.body).toContain(says);
    expect(q?.body).toContain("Did a run on this page stop before it was finished?");
    expect(q?.body).toContain(KEEPS);
    expect(q?.goOnFirst).toBeUndefined();
  });

  it("on a board whose MeshCore port is not listed, going on is the default", async () => {
    const r = await xiao();
    inDrive(meshcore)(r);
    r.fb.dataAnswers = [null];
    const install = { image: r.images.app, role: null, keepData: true, skipBackup: true };
    await failure(flash(r.driver(), install, r.session, r.ctx().ctx));
    const [q] = r.fb.dataAsks;
    expect(q?.body).toMatch(/^This page can't see MeshCore run on a Seeed XIAO nRF52840, because/);
    expect(q?.body).toContain("Did the node work until now, with its own name and contacts?");
    expect(q?.body).not.toContain("Does that app still start?");
    expect(q?.body).toContain(KEEPS);
    expect(q?.goOnFirst).toBe(true);
  });

  it("tells the owner of a MeshCore node how to be asked nothing", async () => {
    const r = await rig("new", ARDUINO);
    inDrive(meshcore)(r);
    r.fb.dataAnswers = [null];
    const install = { image: r.images.app, role: null, keepData: true, skipBackup: true };
    await failure(flash(r.driver(), install, r.session, r.ctx().ctx));
    expect(r.fb.dataAsks[0]?.body).toContain("whether its MeshCore app is complete");
    expect(r.fb.dataAsks[0]?.body).toContain("restart the node so that the app runs");
    expect(r.fb.dataAsks[0]?.goOnFirst).toBeUndefined();
  });
});

describe("every way out of an install with a backup file", () => {
  const UNTOUCHED = "Its data was not touched.";
  const install = (r: NrfRig) => ({
    image: r.images.app,
    role: null,
    keepData: true,
    skipBackup: true,
  });
  /** A node whose data is half there, under MeshCore in its bootloader or under the wipe tool. */
  async function node(app: (r: NrfRig) => Uint8Array) {
    const r = await rig("new");
    // Two sectors differ from the file, so a write can stop between them.
    r.fb.regions.get(2)?.fill(0x11, 0, 3 * 4096);
    const inFile = r.regions();
    const good = await goodFile(r);
    inDrive(app)(r);
    r.fb.regions.get(2)?.fill(0xff, 4096);
    r.fb.dataAnswers = [file(good)];
    return { r, inFile, now: r.regions(), app: r.fb.appArea.slice() };
  }
  const wipeTool = (r: NrfRig): Uint8Array => r.wipeBin;
  const same = (a: Regions, b: Regions): boolean =>
    [...a].every(([k, v]) => Buffer.compare(v, b.get(k) ?? new Uint8Array(0)) === 0);
  /** Stops the run at the first step of this name, once `ready` says so. */
  function stopAt(r: NrfRig, name: string, ready: () => boolean = () => true): AbortSignal {
    const ac = new AbortController();
    r.fb.onStep = (step) => {
      if (step === name && ready()) ac.abort();
      return undefined;
    };
    return ac.signal;
  }

  it("cancel at the question: nothing was sent to the node", async () => {
    const { r, now, app } = await node(meshcore);
    r.fb.dataAnswers = [null];
    const e = await failure(flash(r.driver(), install(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("E_CANCELLED");
    expect(r.fb.dfus).toEqual([]);
    expect(r.regions()).toEqual(now);
    expect(r.fb.appArea).toEqual(app);
    // Both ways on are in the question, each with what it does to the data.
    const body = r.fb.dataAsks[0]?.body;
    expect(body).toContain("If you open a backup file, its data replaces the data on the node.");
    expect(body).toContain("this install keeps the data that is on the node now.");
  });

  it.each([
    ["MeshCore", meshcore, `The app was put back. ${UNTOUCHED}`],
    ["the wipe tool", wipeTool, `with no app. Run Install again. ${UNTOUCHED}`],
  ] as const)("a file of another node, on a node with %s", async (_, img, says) => {
    const { r, now, app } = await node(img);
    const other = await rig("new");
    other.fb.deviceId = Uint8Array.from(Buffer.from("FEDCBA9876543210", "hex"));
    r.fb.dataAnswers = [file(await goodFile(other))];
    const e = await failure(flash(r.driver(), install(r), r.session, r.ctx().ctx));
    expect(e.message).toContain("The backup file you opened is from another node.");
    expect(e.message).toContain(says);
    expect(r.regions()).toEqual(now);
    if (img === meshcore) expect(r.fb.appArea).toEqual(app);
  });

  it("Stop during the safety backup: the app goes back over untouched data", async () => {
    const { r, now, app } = await node(meshcore);
    const { ctx } = r.ctx(stopAt(r, "dfu stop"));
    const e = await failure(flash(r.driver(), install(r), r.session, ctx));
    expect(e.message).toBe(`Stopped at your request. The app was put back. ${UNTOUCHED}`);
    expect(r.regions()).toEqual(now);
    expect(r.fb.appArea).toEqual(app);
  });

  it("Stop half-way through the file's data: no app goes on, and the page says why", async () => {
    const { r, inFile, now } = await node(meshcore);
    const { ctx } = r.ctx(stopAt(r, "write"));
    const e = await failure(flash(r.driver(), install(r), r.session, ctx));
    expect(e.message).toBe(
      "Stopped at your request. The data on the node is only partly written or erased. With its app the node would look complete, so the app was not put back. The board is waiting in the maint tool. Run Install again to finish, or use Restore with your backup file. The data that was on the node is backed up in this tab only.",
    );
    expect(r.regions()).not.toEqual(now);
    expect(r.regions()).not.toEqual(inFile);
    expect(r.fb.runsMaint()).toBe(true);
  });

  it("Stop once the file's data is on: the page says that it is", async () => {
    const { r, inFile } = await node(meshcore);
    const written = (): boolean => same(r.regions(), inFile);
    const { ctx } = r.ctx(stopAt(r, "dfu start", written));
    const e = await failure(flash(r.driver(), install(r), r.session, ctx));
    expect(e.message).toContain(
      "Its data now comes from the backup file you opened. The data that was on the node is backed up in this tab only.",
    );
    expect(r.bodies.join("\n")).toContain(
      "The data that is on the node now is backed up first, in this tab only.",
    );
    expect(r.regions()).toEqual(inFile);
  });

  it("a file that lacks a part, in the tab that left the data half written: agreed to, so it is whole", async () => {
    const { r, inFile } = await node(meshcore);
    const whole = r.fb.dataAnswers[0];
    if (whole?.from !== "file") throw new Error("no file");
    const part = await remade(whole.bytes, (f) => f.delete("bond.bin"));
    const d = r.driver();
    await failure(flash(d, install(r), r.session, r.ctx(stopAt(r, "write")).ctx));
    expect(d.dataUnfinished).toBe(true);
    r.fb.dataAnswers = [file(part), HAND];
    const { ctx } = r.ctx(stopAt(r, "dfu start"));
    const e = await failure(flash(d, install(r), r.session, ctx));
    expect(e.message).toBe(
      "Stopped at your request. The app was put back. Its data now comes from the backup file you opened. The data that was on the node is backed up in this tab only.",
    );
    expect(r.regions().get(2)).toEqual(inFile.get(2));
    expect(startsWith(r.fb.appArea, meshcore(r))).toBe(true);
  });

  it("go on with half data in the tab that left it: a failed install does not bring the old app back", async () => {
    const { r } = await node(meshcore);
    const d = r.driver();
    await failure(flash(d, install(r), r.session, r.ctx(stopAt(r, "write")).ctx));
    const torn = r.regions();
    r.fb.dataAnswers = [HAND];
    const { ctx } = r.ctx(stopAt(r, "dfu start"));
    const e = await failure(flash(d, install(r), r.session, ctx));
    expect(e.message).toContain("so the app was not put back");
    expect(r.regions()).toEqual(torn);
    expect(startsWith(r.fb.appArea, meshcore(r))).toBe(false);
    expect(startsWith(r.fb.appArea, r.appBin)).toBe(false);
  });
});
