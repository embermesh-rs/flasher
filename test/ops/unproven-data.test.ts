// The rule "the node decides whether its data is proven" (docs/using.md, "Unverified data"), over
// every state a node can be in: Back up, Install and Restore, and starting fresh.
import { describe, expect, it, vi } from "vitest";
import { useFastClock } from "../fast-clock";
import { backup } from "../../src/ops/backup";
import { flash } from "../../src/ops/flash";
import { otafixFinish, otafixUpdate } from "../../src/ops/otafix";
import { restore } from "../../src/ops/restore";
import { RAK, startsWith } from "./nrf-rig";
import { useOps } from "./setup";
import {
  HAND,
  file,
  failure,
  rig,
  saving,
  req,
  restoreReq,
  goodFile,
  halfData,
  PROVEN,
  UNPROVEN,
  asksOnce,
} from "./unproven-kit";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

useOps();
useFastClock();

describe.each(PROVEN)("proven: $name", ({ put, board }) => {
  it("Back up: a plain name, and nothing asked", async () => {
    const r = await rig("new", board);
    put(r);
    const s = saving();
    const t = r.ctx();
    await backup(r.driver(), { passphrase: null, save: s.save }, r.session, t.ctx);
    expect(s.names[0]).toMatch(new RegExp(`^${RAK}-`));
    expect(r.session.backups[0]?.unverified).toBeUndefined();
    expect(t.logs.some((l) => l.text.includes("UNVERIFIED"))).toBe(false);
  });

  it("Install that keeps data, and Restore: nothing asked", async () => {
    const r = await rig("new", board);
    const before = r.regions();
    const good = await goodFile(r);
    put(r);
    const install = { image: r.images.app, role: null, keepData: true, skipBackup: true };
    await flash(r.driver(), install, r.session, r.ctx().ctx);
    expect(r.regions()).toEqual(before);
    put(r);
    halfData(r);
    await restore(r.driver(), restoreReq(good), r.session, r.ctx().ctx);
    expect(r.regions()).toEqual(before);
    expect(r.fb.dataAsks).toEqual([]);
  });
});

describe.each(UNPROVEN)("unproven: $name", ({ put, board, why }) => {
  it("Back up: nothing more asked; the file is UNVERIFIED, inside too, and says why", async () => {
    const r = await rig("new", board);
    put(r);
    const s = saving();
    const t = r.ctx();
    await backup(r.driver(), { passphrase: null, save: s.save }, r.session, t.ctx);
    expect(s.names[0]).toMatch(new RegExp(`^UNVERIFIED-${RAK}-`));
    expect(new TextDecoder("latin1").decode(s.files[0])).toContain(
      `source=unverified=${why ?? ""}; web flasher; bootloader=`,
    );
    expect(r.session.backups[0]?.unverified).toBe(why);
    const said = t.logs.filter((l) => l.text.includes("UNVERIFIED: it may hold only a part"));
    expect(said).toHaveLength(1);
    const asked = r.confirms.map((c) => c.title).filter((x) => !x.startsWith("Is the board in"));
    expect(asked).toEqual(["Back up this device", "Save without a passphrase?"]);
  });

  it("Install that keeps data: asks, then keeps it, or writes the file's first", async () => {
    const r = await rig("new", board);
    const before = r.regions();
    const good = await goodFile(r);
    const install = { image: r.images.app, role: null, keepData: true, skipBackup: true };
    put(r);
    const half = halfData(r);
    r.fb.dataAnswers = [null];
    r.fb.dfus = [];
    const e = await failure(flash(r.driver(), install, r.session, r.ctx().ctx));
    expect(e.code).toBe("E_CANCELLED");
    expect(r.fb.dfus).toEqual([]);

    r.fb.dataAsks = [];
    r.fb.dataAnswers = [HAND];
    await flash(r.driver(), install, r.session, r.ctx().ctx);
    asksOnce(r);
    expect(r.regions()).toEqual(half);
    expect(startsWith(r.fb.appArea, r.appBin)).toBe(true);

    r.fb.dataAsks = [];
    put(r);
    r.fb.dataAnswers = [file(good)];
    await flash(r.driver(), install, r.session, r.ctx().ctx);
    asksOnce(r);
    expect(r.regions()).toEqual(before);
    expect(startsWith(r.fb.appArea, r.appBin)).toBe(true);
    // What was there is kept in the tab, marked.
    expect(r.session.backups.at(-1)?.unverified).toBe(why);
  });

  it("start fresh: nothing goes back, so nothing is asked", async () => {
    const f = await rig("new", board);
    put(f);
    halfData(f);
    await otafixFinish(f.driver(), req(f, { after: "fresh" }), f.session, f.ctx().ctx);
    const u = await rig("old", board);
    put(u);
    halfData(u);
    await otafixUpdate(u.driver(), req(u, { after: "fresh" }), u.session, u.ctx().ctx);
    const i = await rig("new", board);
    put(i);
    halfData(i);
    await i.backup(i.driver(), null);
    put(i);
    const fresh = { image: i.images.app, role: null, keepData: false };
    await flash(i.driver(), fresh, i.session, i.ctx().ctx);
    // The confirm does not call that backup the way back.
    expect(i.bodies.at(-1)).toContain("is UNVERIFIED: it may hold only a part");
    for (const r of [f, u, i]) {
      expect(r.fb.dataAsks).toEqual([]);
      for (const x of r.fb.regions.values()) expect(x.every((y) => y === 0xff)).toBe(true);
    }
  });

  it("Restore: a good file needs no question, and brings all of it back", async () => {
    const r = await rig("new", board);
    const before = r.regions();
    const good = await goodFile(r);
    put(r);
    halfData(r);
    await restore(r.driver(), restoreReq(good, { app: "backup" }), r.session, r.ctx().ctx);
    expect(r.fb.dataAsks).toEqual([]);
    expect(r.regions()).toEqual(before);
    expect(r.fb.now).toBe("app");
  });
});
