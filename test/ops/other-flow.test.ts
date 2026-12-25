// "Flash other firmware" from the page's choices down to a simulated node: other-run.ts, then
// actions.ts, then the real operations. The old firmware goes back from the sealed copy.
import { describe, expect, it, vi } from "vitest";
import { useFastClock } from "../fast-clock";
import { newSession } from "../../src/ops/session";
import type { Release } from "../../src/catalog/manifest";
import type { DeviceDriver, RunCtx } from "../../src/drivers/types";
import type { Session } from "../../src/ops/types";
import { runAction } from "../../src/ui/actions";
import { describeError } from "../../src/ui/errors";
import { otherRun, putBackRun, type MappedRun } from "../../src/ui/other-run";
import { initialState, type SealedBackup, type UiBoard, type UiState } from "../../src/ui/state";
import { UserCancelledError } from "../../src/ui/userport";
import { emImage } from "../drivers/nrf52/images";
import { currentUf2 } from "../drivers/nrf52/fake-nrf";
import { BOARD, appImage } from "./esp-image";
import { foreignMerged } from "./esp-image-foreign";
import { makeCtx } from "./fake-driver";
import { NrfRig, PIN, RAK, startsWith } from "./nrf-rig";
import { PASS, foreignFlash, oursFlash, useOps } from "./setup";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

useOps();
useFastClock();

const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.compare(a, b) === 0;

function uiBoard(id: string, chip: UiBoard["chip"], over: Partial<UiBoard> = {}): UiBoard {
  return {
    id,
    name: id,
    maker: "x",
    chip,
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
    ...over,
  };
}
function state(
  id: string,
  bytes: Uint8Array,
  kind: "full" | "app",
  over: Partial<UiState> = {},
): UiState {
  return {
    ...initialState(id),
    local: { name: "other", bytes },
    fileCheck: { ok: true, kind, namesBoard: false, text: "" },
    pw1: PASS,
    pw2: PASS,
    ...over,
  };
}

/** Run it as the app does; the backup files handed out are kept, sealed. */
async function go(
  board: UiBoard,
  run: MappedRun | null,
  driver: DeviceDriver,
  session: Session,
  ctx: RunCtx,
  release: Release | null = null,
): Promise<Uint8Array[]> {
  if (run === null) throw new Error("nothing to run");
  const saved: Uint8Array[] = [];
  await runAction(run.tab, {
    board,
    state: run.state,
    release,
    driver,
    session,
    ctx,
    save: (_n, b) => {
      saved.push(b.slice());
      return Promise.resolve();
    },
  });
  return saved;
}
function sealedOf(boardId: string, bytes: Uint8Array | undefined): SealedBackup {
  if (bytes === undefined) throw new Error("no backup saved");
  return {
    boardId,
    deviceId: "",
    name: "first.embackup",
    bytes,
    savedSha256: Promise.resolve("00"),
    passphrase: PASS,
    hasApp: true,
    unverified: false,
    wrote: true,
  };
}

describe("ESP32-S3", () => {
  const board = uiBoard(BOARD, "ESP32-S3");

  it("full image, then the old firmware back, byte for byte", async () => {
    const d = oursFlash();
    const before = d.flash.slice();
    const s = newSession();
    const st = state(BOARD, foreignMerged(), "full");
    const saved = await go(board, otherRun(board, st), d, s, makeCtx().ctx);
    expect(same(d.flash, before)).toBe(false);
    const back = putBackRun(board, { ...st, sealed: sealedOf(BOARD, saved[0]) });
    await go(board, back, d, s, makeCtx().ctx);
    expect(same(d.flash, before)).toBe(true);
  });

  it("firmware only leaves the areas alone that EmberMesh would erase", async () => {
    const d = foreignFlash();
    d.flash.set(foreignMerged(0x44));
    d.flash.fill(0xa1, 0x7d0000, 0x7e0000);
    const kept = d.flash.slice(0x310000);
    const app = appImage(0x77);
    const st = state(BOARD, app, "app");
    await go(board, otherRun(board, st), d, newSession(), makeCtx().ctx);
    expect(startsWith(d.flash.slice(0x10000), app)).toBe(true);
    expect(same(d.flash.slice(0x310000), kept)).toBe(true);
  });
});

describe("nRF52840", () => {
  it("a way back that is closed after the data went on says that it wrote", async () => {
    const { r, release, uf2 } = await rig();
    const board = uiBoard(RAK, "nRF52840", { otafixPin: PIN });
    const data = r.regions();
    const st = state(RAK, uf2, "app");
    const d = r.driver();
    const saved = await go(board, otherRun(board, st), d, r.session, r.ctx().ctx, release);
    // The data goes on, then the app needs the bootloader, and the user closes that dialog.
    const write = d.writeData.bind(d);
    d.writeData = async (...a) => {
      await write(...a);
      r.fb.become = () => undefined;
      r.fb.ui.instruct = () => Promise.reject(new UserCancelledError());
    };
    let wrote = 0;
    const ctx = {
      ...r.ctx().ctx,
      wrote: () => {
        wrote++;
      },
    };
    const back = putBackRun(board, { ...st, sealed: sealedOf(RAK, saved[0]) });
    const e: unknown = await go(board, back, d, r.session, ctx, release).then(
      () => null,
      (x: unknown) => x,
    );
    expect(wrote).toBeGreaterThan(0);
    for (const [k, v] of data) {
      const now = r.fb.regions.get(k);
      expect(now !== undefined && same(now, v)).toBe(true);
    }
    expect(describeError(e).kind).toBe("cancelled");
    const said = describeError(e, null, true);
    expect(said.kind).toBe("stopped");
    expect(said.text).toMatch(/Restore|restore/);
  });

  async function rig(): Promise<{
    r: NrfRig;
    release: Release;
    other: Uint8Array;
    uf2: Uint8Array;
  }> {
    const r = new NrfRig();
    await r.sign();
    r.fb.appArea.set(r.appBin);
    const base = r.fb.board.app.addr;
    const other = emImage(base, 24_064, 91);
    const { maint, app, wipe, updater } = r.images;
    const all = [maint, app, wipe, updater];
    const release = {
      tag: "v1.0.0",
      manifest: { files: all.map((x) => x.entry) },
      fetchVerified: (e: { path: string }) => {
        const hit = all.find((x) => x.entry.path === e.path);
        return hit === undefined ? Promise.reject(new Error("no file")) : Promise.resolve(hit);
      },
    } as unknown as Release;
    return { r, release, other, uf2: currentUf2(other, base) };
  }

  it.each([
    ["keeping the bootloader", null],
    ["with a new bootloader", "otafix"],
  ] as const)("%s, then the old app and data back", async (_, bootChoice) => {
    const { r, release, other, uf2 } = await rig();
    const board = uiBoard(RAK, "nRF52840", { otafixPin: PIN });
    const data = r.regions();
    const app = r.fb.appArea.slice();
    const st = state(RAK, uf2, "app", { bootChoice });
    const d = r.driver();
    const saved = await go(board, otherRun(board, st), d, r.session, r.ctx().ctx, release);
    expect(saved).toHaveLength(1);
    expect(r.updates).toBe(bootChoice === null ? 0 : 1);
    expect(startsWith(r.fb.appArea, other)).toBe(true);
    for (const x of r.fb.regions.values()) expect(x.every((v) => v === 0xff)).toBe(true);

    const back = putBackRun(board, { ...st, sealed: sealedOf(RAK, saved[0]) });
    await go(board, back, d, r.session, r.ctx().ctx, release);
    expect(startsWith(r.fb.appArea, app.subarray(0, r.appBin.length))).toBe(true);
    for (const [k, v] of data) {
      const now = r.fb.regions.get(k);
      expect(now !== undefined && same(now, v)).toBe(true);
    }
  });

  it("a pause at the double press is finished with the same file, in the same connection", async () => {
    const { r, release, other, uf2 } = await rig();
    const board = uiBoard(RAK, "nRF52840", { otafixPin: PIN });
    const st = state(RAK, uf2, "app", { bootChoice: "otafix" });
    const d = r.driver();
    r.closeTap = true;
    await expect(
      go(board, otherRun(board, st), d, r.session, r.ctx().ctx, release),
    ).rejects.toMatchObject({ code: "E_OTAFIX_PAUSED" });
    r.closeTap = false;
    // The user double-presses reset, as the message says.
    r.inBle = false;
    r.fb.doubleTap();
    const paused = { ...board, lockedBoot: "otafix", otafixFinish: true } as const;
    await go(paused, otherRun(paused, st), d, r.session, r.ctx().ctx, release);
    expect(r.updates).toBe(1);
    expect(startsWith(r.fb.appArea, other)).toBe(true);
  });
});
