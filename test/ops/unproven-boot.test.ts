// The rule "the node decides whether its data is proven" (docs/using.md, "Unverified data"), over
// every state a node can be in: Finish and Update, through the real driver and the real em-web.
import { describe, expect, it, vi } from "vitest";
import { useFastClock } from "../fast-clock";
import { otafixFinish, otafixUpdate } from "../../src/ops/otafix";
import { STOCK_ID, infoText, startsWith } from "./nrf-rig";
import { journal, useOps } from "./setup";
import {
  HAND,
  file,
  failure,
  rig,
  saving,
  req,
  goodFile,
  halfData,
  toDrive,
  PROVEN,
  UNPROVEN,
  asksOnce,
  watch,
} from "./unproven-kit";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

useOps();
useFastClock();

describe.each(PROVEN)("proven: $name", ({ put, board }) => {
  it("Finish: refused, nothing is written", async () => {
    const r = await rig("new", board);
    put(r);
    const e = await failure(otafixFinish(r.driver(), req(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("E_REFUSED");
    expect(e.message).toContain("runs an app");
    expect(r.fb.dfus).toEqual([]);
  });

  it("Update: puts the node's own data back, and nothing asked", async () => {
    const r = await rig("old", board);
    put(r);
    const before = r.regions();
    await otafixUpdate(r.driver(), req(r), r.session, r.ctx().ctx);
    expect([r.updates, r.wipes]).toEqual([1, 1]);
    expect(r.regions()).toEqual(before);
  });
});

describe.each(UNPROVEN)("unproven: $name", ({ put, board, why }) => {
  it("Finish: asks, then goes on with the node's data, or with the file", async () => {
    const r = await rig("new", board);
    const before = r.regions();
    const good = await goodFile(r);
    put(r);
    const half = halfData(r);
    watch(r, half);
    r.fb.dataAnswers = [HAND];
    const s = saving();
    await otafixFinish(r.driver(), req(r, { save: s.save }), r.session, r.ctx().ctx);
    asksOnce(r);
    expect(s.names[0]).toMatch(/^UNVERIFIED-/);
    expect(r.regions()).toEqual(half);
    expect(startsWith(r.fb.appArea, r.appBin)).toBe(true);

    r.wipes = 0;
    r.fb.dataAsks = [];
    r.session.clear();
    put(r);
    r.fb.dataAnswers = [file(good)];
    await otafixFinish(r.driver(), req(r), r.session, r.ctx().ctx);
    asksOnce(r);
    expect(r.regions()).toEqual(before);
    expect(r.fb.now).toBe("app");
    expect(journal()).toBeNull();
  });

  it("Update: asks, then goes on with the node's data, or with the file", async () => {
    const r = await rig("old", board);
    const before = r.regions();
    const good = await goodFile(r);
    put(r);
    const half = halfData(r);
    watch(r, half);
    r.fb.dataAnswers = [HAND];
    await otafixUpdate(r.driver(), req(r), r.session, r.ctx().ctx);
    asksOnce(r);
    expect([r.updates, r.wipes]).toEqual([1, 1]);
    expect(r.regions()).toEqual(half);

    r.updates = r.wipes = 0;
    r.fb.dataAsks = [];
    r.fb.infoText = infoText("0.6.1", STOCK_ID);
    put(r);
    r.fb.dataAnswers = [file(good)];
    await otafixUpdate(r.driver(), req(r), r.session, r.ctx().ctx);
    asksOnce(r);
    expect(r.regions()).toEqual(before);
    expect(r.fb.now).toBe("app");
  });

  it("Finish and Update, cancelled: nothing is wiped, and the next try asks again", async () => {
    const f = await rig("new", board);
    put(f);
    const app = f.fb.appArea.slice();
    const a = halfData(f);
    const u = await rig("old", board);
    put(u);
    const b = halfData(u);
    for (let i = 0; i < 2; i++) {
      f.fb.dataAnswers = [null];
      const e = await failure(otafixFinish(f.driver(), req(f), f.session, f.ctx().ctx));
      expect(e.code).toBe("E_CANCELLED");
      u.fb.dataAnswers = [null];
      const g = await failure(otafixUpdate(u.driver(), req(u), u.session, u.ctx().ctx));
      expect(g.code).toBe("E_CANCELLED");
      // An app that may be complete is back where it was.
      if (why === "not-seen-running" || why === "unknown") {
        expect(startsWith(f.fb.appArea, app.subarray(0, 40_000))).toBe(true);
        expect(startsWith(u.fb.appArea, app.subarray(0, 40_000))).toBe(true);
      }
      toDrive(f);
      toDrive(u);
    }
    expect([f.wipes, u.updates, u.wipes]).toEqual([0, 0, 0]);
    expect(f.regions()).toEqual(a);
    expect(u.regions()).toEqual(b);
    expect(f.fb.dataAsks).toHaveLength(2);
    expect(u.fb.dataAsks).toHaveLength(2);
  });
});
