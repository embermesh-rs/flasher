// Every nRF52840 operation through the real Nrf52 driver and the real em-web, on the simulated
// board (test/drivers/nrf52/fake-nrf.ts) with the tool images of test/ops/nrf-rig.ts.
import { describe, expect, it, vi } from "vitest";
import { localImage } from "../../src/catalog/manifest";
import { DeviceError } from "../../src/drivers/types";
import { OpError } from "../../src/ops/common";
import { erase } from "../../src/ops/erase";
import { flash } from "../../src/ops/flash";
import { otafixUpdate, type OtafixRequestNrf } from "../../src/ops/otafix";
import { restore } from "../../src/ops/restore";
import { currentUf2 } from "../drivers/nrf52/fake-nrf";
import { NrfRig, PIN, STOCK_ID, startsWith } from "./nrf-rig";
import { PASS, journal, useOps } from "./setup";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

useOps();

async function rig(o: ConstructorParameters<typeof NrfRig>[0] = {}): Promise<NrfRig> {
  const r = new NrfRig(o);
  await r.sign();
  return r;
}

async function failure(p: Promise<unknown>): Promise<OpError | DeviceError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof OpError || e instanceof DeviceError) return e;
    throw e;
  }
  throw new Error("expected a failure");
}

const writes = (r: NrfRig): number[] =>
  r.fb.requests.filter((q) => q.cmd === 3).map((q) => q.region ?? -1);

/** The board runs its own app again (not maint, not a tool). */
function appRunsAgain(r: NrfRig, original: Uint8Array): void {
  expect(r.fb.now).toBe("app");
  expect(r.fb.runsMaint()).toBe(false);
  expect(startsWith(r.fb.appArea, original.subarray(0, 50_000))).toBe(true);
}

function blank(b: Uint8Array): boolean {
  return b.every((x) => x === 0xff);
}

/** A UF2 of an app starting at the board's app base. */
function appUf2(r: NrfRig, base = r.fb.board.app.addr): Uint8Array {
  return currentUf2(
    Uint8Array.from({ length: 8192 }, (_, i) => (i * 3 + 1) & 0xff),
    base,
  );
}

describe("nRF52 backup", () => {
  it("reads through maint, learns the device id, cross-checks bonds, saves, then puts the app back", async () => {
    const r = await rig();
    const app = r.fb.appArea.slice();
    const before = r.regions();
    const d = r.driver();
    const bytes = await r.backup(d);
    expect(bytes.length).toBeGreaterThan(0);
    const b = r.session.backups[0];
    expect(b?.deviceId).toBe("0123456789ABCDEF");
    expect(b?.savedSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(b?.files.get("bond.bin")).toEqual(before.get(1));
    expect(b?.files.get("lfs.bin")).toEqual(before.get(2));
    expect(b?.files.get("app.bin")?.subarray(0, 50_000)).toEqual(app.subarray(0, 50_000));
    // maint in, the drive's app back last; nothing written to the data.
    expect(r.dfuNames()).toEqual(["maint", "app"]);
    expect(writes(r)).toEqual([]);
    appRunsAgain(r, app);
    expect(journal()).toBeNull();
    expect(d.deviceId).toBe("0123456789ABCDEF");
  });

  it("refuses when the bond store differs from CURRENT.UF2, keeps nothing, and puts the app back", async () => {
    const r = await rig();
    const app = r.fb.appArea.slice();
    r.tamperBond = true;
    const e = await failure(r.backup(r.driver()));
    expect(e.code).toBe("E_BOND_MISMATCH");
    expect(r.session.backups).toEqual([]);
    expect(r.dfuNames()).toEqual(["maint", "app"]);
    appRunsAgain(r, app);
  });

  it("warns, and still backs up, when CURRENT.UF2 does not reach the bond store", async () => {
    const r = await rig();
    r.fullDrive = false;
    const d = r.driver();
    const t = r.ctx();
    const { backup } = await import("../../src/ops/backup");
    await backup(d, { passphrase: PASS, save: () => Promise.resolve() }, r.session, t.ctx);
    expect(t.logs.some((l) => l.level === "warn" && l.text.includes("cross-checked"))).toBe(true);
    expect(r.session.backups).toHaveLength(1);
  });
});

describe("nRF52 flash", () => {
  it("installs the release zip on an EmberMesh node keeping data, with no backup needed", async () => {
    const r = await rig();
    const before = r.regions();
    const d = r.driver();
    await flash(
      d,
      { image: r.images.app, role: "companion", keepData: true },
      r.session,
      r.ctx().ctx,
    );
    expect(r.dfuNames()).toEqual(["release-app"]);
    expect(r.fb.dfus[0]?.bin).toEqual(r.appBin);
    expect(r.fb.requests).toEqual([]);
    expect(r.regions()).toEqual(before);
    expect(r.fb.now).toBe("app");
    expect(journal()).toBeNull();
  });

  it("refuses a role mismatch before writing", async () => {
    const r = await rig();
    const e = await failure(
      flash(
        r.driver(),
        { image: r.images.app, role: "repeater", keepData: true },
        r.session,
        r.ctx().ctx,
      ),
    );
    expect(e.code).toBe("E_BAD_IMAGE");
    expect(r.fb.dfus).toEqual([]);
  });

  it("keepData=false needs a backup, then erases the data through maint before the app goes on", async () => {
    const r = await rig();
    const d = r.driver();
    const e = await failure(
      flash(d, { image: r.images.app, role: "companion", keepData: false }, r.session, r.ctx().ctx),
    );
    expect(e.code).toBe("E_NO_BACKUP");
    expect(r.fb.dfus).toEqual([]);

    await r.backup(d);
    r.fb.dfus = [];
    await flash(
      d,
      { image: r.images.app, role: "companion", keepData: false },
      r.session,
      r.ctx().ctx,
    );
    expect(r.dfuNames()).toEqual(["maint", "release-app"]);
    for (const reg of r.fb.regions.values()) expect(blank(reg)).toBe(true);
    expect(r.fb.now).toBe("app");
    expect(r.confirms.map((c) => c.title)).toContain("Erase contacts and identity");
  });

  it("a local UF2 needs this device's backup (matched by app.bin on a new connection) and confirms; data kept", async () => {
    const r = await rig();
    const uf2 = appUf2(r);
    const image = localImage("other.uf2", uf2, true);
    const e = await failure(
      flash(r.driver(), { image, role: null, keepData: true }, r.session, r.ctx().ctx),
    );
    expect(e.code).toBe("E_NO_BACKUP");
    expect(r.fb.dfus).toEqual([]);

    await r.backup(r.driver());
    const before = r.regions();
    r.fb.dfus = [];
    r.fb.requests = [];
    r.confirms.length = 0;
    r.bodies.length = 0;
    // A new connection: no device id until maint runs, so the backup is found by its app.bin,
    // and maint INFO must then prove it is this node's before the install.
    const d2 = r.driver();
    await flash(d2, { image, role: null, keepData: true }, r.session, r.ctx().ctx);
    expect(r.confirms.map((c) => c.title)).toEqual([
      "Install firmware",
      "Install an unverified file",
      "Board not confirmed",
    ]);
    // W_IDENTITY_AT_RISK is shown in the confirm, not refused.
    expect(r.bodies[1]).toContain("may erase, reformat or misread the data");
    expect(r.dfuNames()).toEqual(["maint", "app"]);
    expect(r.fb.requests.map((q) => q.cmd)).toEqual([1, 5]); // INFO, TO_BOOTLOADER
    expect(r.regions()).toEqual(before);
    expect(d2.deviceId).toBe("0123456789ABCDEF");
    const sent = r.fb.dfus[1]?.bin ?? new Uint8Array(0);
    expect(sent.subarray(0, 8192)).toEqual(
      Uint8Array.from({ length: 8192 }, (_, i) => (i * 3 + 1) & 0xff),
    );
    // Padded with 0xFF over every page maint used.
    expect(sent.length).toBeGreaterThanOrEqual(r.fb.maintBin.length);
    expect(blank(sent.subarray(8192))).toBe(true);
  });

  it("a local UF2 with Start fresh erases the data through maint, then installs", async () => {
    const r = await rig();
    await r.backup(r.driver());
    r.fb.dfus = [];
    r.confirms.length = 0;
    const image = localImage("other.uf2", appUf2(r), true);
    await flash(r.driver(), { image, role: null, keepData: false }, r.session, r.ctx().ctx);
    expect(r.confirms.map((c) => c.title)).toEqual([
      "Install firmware",
      "Install an unverified file",
      "Board not confirmed",
      "Erase contacts and identity",
    ]);
    expect(r.dfuNames()).toEqual(["maint", "app"]);
    for (const reg of r.fb.regions.values()) expect(blank(reg)).toBe(true);
  });

  it("a declined confirm or a UF2 for another app base writes nothing", async () => {
    const r = await rig();
    await r.backup(r.driver());
    r.fb.dfus = [];
    const d = r.driver();
    r.decline = ["Board not confirmed"];
    const e1 = await failure(
      flash(
        d,
        { image: localImage("x.uf2", appUf2(r), true), role: null, keepData: false },
        r.session,
        r.ctx().ctx,
      ),
    );
    expect(e1.code).toBe("E_CANCELLED");
    r.decline = [];
    const e2 = await failure(
      flash(
        d,
        { image: localImage("x.uf2", appUf2(r, 0x27000), true), role: null, keepData: false },
        r.session,
        r.ctx().ctx,
      ),
    );
    expect(e2.code).toBe("E_REFUSED");
    expect(e2.message).toContain("E_UF2_BASE");
    expect(r.fb.dfus).toEqual([]);
    expect(r.fb.requests.filter((q) => q.cmd === 3)).toEqual([]);
  });
});

describe("nRF52 restore", () => {
  it("writes ext, bond, lfs (identity last) to the same device, then puts its app back", async () => {
    const r = await rig();
    const app = r.fb.appArea.slice();
    const before = r.regions();
    const archive = await r.backup(r.driver());
    for (const reg of r.fb.regions.values()) reg.fill(0x11, 0, 8192);
    r.fb.dfus = [];
    r.fb.requests = [];
    // A new connection: the device check waits for maint's id.
    await restore(
      r.driver(),
      { archive, passphrase: PASS, mode: "data-only", app: "keep", cloneIdentity: false },
      r.session,
      r.ctx().ctx,
    );
    expect(r.regions()).toEqual(before);
    const w = writes(r);
    expect(w.length).toBeGreaterThan(0);
    expect(w.lastIndexOf(1)).toBeLessThan(w.indexOf(2));
    expect(r.dfuNames()).toEqual(["maint", "app"]);
    appRunsAgain(r, app);
    expect(journal()).toBeNull();
  });

  it("refuses another node's backup without CLONE, writing nothing, and puts the app back", async () => {
    const a = await rig();
    const archive = await a.backup(a.driver());
    const r = await rig();
    r.fb.deviceId = Uint8Array.from([9, 9, 9, 9, 9, 9, 9, 9]);
    const app = r.fb.appArea.slice();
    const before = r.regions();
    const e = await failure(
      restore(
        r.driver(),
        { archive, passphrase: PASS, mode: "data-only", app: "keep", cloneIdentity: false },
        r.session,
        r.ctx().ctx,
      ),
    );
    expect(e.code).toBe("E_DEVICE_MISMATCH");
    expect(writes(r)).toEqual([]);
    expect(r.regions()).toEqual(before);
    appRunsAgain(r, app);

    // With cloneIdentity, a typed CLONE is asked; declining it still writes nothing.
    r.decline = ["Copy another node"];
    const e2 = await failure(
      restore(
        r.driver(),
        { archive, passphrase: PASS, mode: "data-only", app: "keep", cloneIdentity: true },
        r.session,
        r.ctx().ctx,
      ),
    );
    expect(e2.code).toBe("E_CANCELLED");
    expect(r.confirms.find((c) => c.title.includes("Copy another node"))?.typed).toBe("CLONE");
    expect(writes(r)).toEqual([]);

    r.decline = [];
    await restore(
      r.driver(),
      { archive, passphrase: PASS, mode: "data-only", app: "keep", cloneIdentity: true },
      r.session,
      r.ctx().ctx,
    );
    expect(r.fb.regions.get(1)).toEqual(a.fb.regions.get(1));
  });

  it("from a double-tapped bootloader with a blank app area, puts the backup's app back", async () => {
    const r = await rig();
    const app = r.fb.appArea.slice();
    const archive = await r.backup(r.driver());
    // The node no longer starts: its app is gone and it sits in the bootloader.
    r.fb.appArea.fill(0xff);
    r.fb.doubleTap();
    r.fb.serial.granted.add(r.fb.bootPort);
    r.fb.dfus = [];
    await restore(
      r.driver(),
      { archive, passphrase: PASS, mode: "data-only", app: "keep", cloneIdentity: false },
      r.session,
      r.ctx().ctx,
    );
    expect(r.dfuNames()).toEqual(["maint", "app"]);
    appRunsAgain(r, app);
  });
});

describe("nRF52 erase", () => {
  it("takes a safety backup, erases through maint with a typed confirm, then puts the app back", async () => {
    const r = await rig();
    const app = r.fb.appArea.slice();
    await erase(r.driver(), { files: ["bond.bin", "lfs.bin"] }, r.session, r.ctx().ctx);
    expect(r.session.backups).toHaveLength(1);
    for (const reg of r.fb.regions.values()) expect(blank(reg)).toBe(true);
    expect(r.confirms.find((c) => c.title === "Erase now?")?.typed).toBe("ERASE");
    expect(r.dfuNames()).toEqual(["maint", "app"]);
    appRunsAgain(r, app);
  });

  it("declined: nothing erased and the app goes back", async () => {
    const r = await rig();
    const app = r.fb.appArea.slice();
    const before = r.regions();
    r.decline = ["Erase now?"];
    const e = await failure(erase(r.driver(), { files: ["lfs.bin"] }, r.session, r.ctx().ctx));
    expect(e.code).toBe("E_CANCELLED");
    expect(r.regions()).toEqual(before);
    expect(writes(r)).toEqual([]);
    appRunsAgain(r, app);
  });
});

function otafixReq(r: NrfRig, o: Partial<OtafixRequestNrf> = {}): OtafixRequestNrf {
  return {
    updater: r.images.updater,
    wipe: r.images.wipe,
    install: r.images.app,
    after: "restore",
    ...o,
  };
}

describe("nRF52 OTAFIX update", () => {
  it("backs up, updates, wipes, checks blank, restores the data and installs the app", async () => {
    const r = await rig();
    const before = r.regions();
    const saved: string[] = [];
    await otafixUpdate(
      r.driver(),
      otafixReq(r, {
        passphrase: PASS,
        save: (n) => {
          saved.push(n);
          return Promise.resolve();
        },
      }),
      r.session,
      r.ctx().ctx,
    );
    expect(r.dfuNames()).toEqual(["maint", "updater", "maint", "wipe", "maint", "release-app"]);
    expect(r.updates).toBe(1);
    expect(r.wipes).toBe(1);
    expect(r.fb.infoText).toContain(PIN.version);
    expect(r.regions()).toEqual(before);
    expect(r.fb.now).toBe("app");
    expect(saved).toHaveLength(1);
    expect(r.session.backups[0]?.savedSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.confirms.map((c) => c.title)).toContain("Keep it on USB power");
    // The blank check is a SHA over each whole region, not a read-back.
    const shas = r.fb.requests.filter((q) => q.cmd === 4);
    expect(shas.some((q) => q.region === 2 && q.len === 0x20000)).toBe(true);
    expect(journal()).toBeNull();
  });

  it("start fresh with an app: the data stays blank and the app goes on", async () => {
    const r = await rig();
    const saved: string[] = [];
    const save = (n: string): Promise<void> => {
      saved.push(n);
      return Promise.resolve();
    };
    await otafixUpdate(
      r.driver(),
      otafixReq(r, { after: "fresh", passphrase: PASS, save }),
      r.session,
      r.ctx().ctx,
    );
    expect(saved).toHaveLength(1);
    expect(r.dfuNames()).toEqual(["maint", "updater", "maint", "wipe", "maint", "release-app"]);
    for (const reg of r.fb.regions.values()) expect(blank(reg)).toBe(true);
    expect(writes(r)).toEqual([]);
    expect(r.fb.now).toBe("app");
  });

  it("start fresh with no app: wipe again and stay in the bootloader", async () => {
    const r = await rig();
    await otafixUpdate(
      r.driver(),
      otafixReq(r, {
        after: "fresh",
        install: null,
        passphrase: PASS,
        save: () => Promise.resolve(),
      }),
      r.session,
      r.ctx().ctx,
    );
    expect(r.dfuNames()).toEqual(["maint", "updater", "maint", "wipe", "maint", "wipe"]);
    for (const reg of r.fb.regions.values()) expect(blank(reg)).toBe(true);
    expect(r.fb.now).toBe("boot");
  });

  it("refuses data back with no app to install", async () => {
    const r = await rig();
    const e = await failure(
      otafixUpdate(r.driver(), otafixReq(r, { install: null }), r.session, r.ctx().ctx),
    );
    expect(e.code).toBe("E_BAD_REQUEST");
    expect(r.fb.touches).toBe(0);
  });

  it.each([
    ["a Board-ID it does not replace", { bootBoardId: "Some-Other-Board" }, {}],
    ["the same version", { bootVersion: PIN.version, bootBoardId: PIN.boardId }, {}],
    ["a newer version", { bootVersion: "0.9.3", bootBoardId: PIN.boardId }, {}],
    ["a SoftDevice for another app base", {}, { softdevice: "S140 7.3.0" }],
  ])("refuses %s before anything is written", async (_what, o, pin) => {
    const r = new NrfRig(o);
    await r.sign(pin);
    const e = await failure(otafixUpdate(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("E_BOOTLOADER");
    expect(r.fb.dfus).toEqual([]);
    expect(r.fb.requests).toEqual([]);
  });

  it("goes ahead from the OTAFIX Board-ID itself when the version is older", async () => {
    const r = await rig({ bootVersion: "0.9.2-OTAFIX2.1", bootBoardId: PIN.boardId });
    await otafixUpdate(r.driver(), otafixReq(r), r.session, r.ctx().ctx);
    expect(r.updates).toBe(1);
  });

  it("refuses a local updater file", async () => {
    const r = await rig();
    const e = await failure(
      otafixUpdate(
        r.driver(),
        otafixReq(r, { updater: localImage("update.zip", new Uint8Array(4), true) }),
        r.session,
        r.ctx().ctx,
      ),
    );
    expect(e.code).toBe("E_REFUSED");
    expect(r.fb.touches).toBe(0);
  });

  it("does not update without a backup (the backup failed): the app goes back", async () => {
    const r = await rig();
    const app = r.fb.appArea.slice();
    r.tamperBond = true;
    const e = await failure(otafixUpdate(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("E_BOND_MISMATCH");
    expect(r.dfuNames()).toEqual(["maint", "app"]);
    expect(r.updates).toBe(0);
    appRunsAgain(r, app);
  });

  it("declining USB power stops before the updater and puts the app back", async () => {
    const r = await rig();
    const app = r.fb.appArea.slice();
    r.decline = ["USB power"];
    const e = await failure(otafixUpdate(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("E_CANCELLED");
    expect(r.updates).toBe(0);
    appRunsAgain(r, app);
    expect(journal()).toBeNull();
  });

  it("stops when the new bootloader does not show the pinned version; the journal keeps the step", async () => {
    const r = await rig();
    r.updaterWrites = null;
    const e = await failure(otafixUpdate(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("E_BOOTLOADER");
    expect(r.wipes).toBe(0);
    expect(JSON.parse(journal() ?? "null")).toEqual({
      op: "otafix",
      board: "rak3401-1w",
      step: "check bootloader",
    });
    // The backup is still in the session for a restore.
    expect(r.session.backups).toHaveLength(1);
  });

  it("stops when the new bootloader reports another Board-ID", async () => {
    const r = await rig();
    r.updaterBoardId = STOCK_ID;
    const e = await failure(otafixUpdate(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("E_BOOTLOADER");
    expect(r.wipes).toBe(0);
  });

  it("stops when a region is not blank after the wipe", async () => {
    const r = await rig();
    r.wipeErases = false;
    const e = await failure(otafixUpdate(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("E_NOT_BLANK");
    expect(JSON.parse(journal() ?? "null")).toMatchObject({ op: "otafix", step: "check blank" });
    expect(r.dfuNames()).toEqual(["maint", "updater", "maint", "wipe", "maint"]);
  });
});

describe("nRF52 journal and resume", () => {
  it("an interrupted install keeps the journal; a second run after a double-tap finishes and clears it", async () => {
    const r = await rig();
    const d = r.driver();
    r.fb.dfuSilentAfterData = 2;
    const e = await failure(
      flash(d, { image: r.images.app, role: "companion", keepData: true }, r.session, r.ctx().ctx),
    );
    expect(e).toBeInstanceOf(DeviceError);
    expect((e as DeviceError).state).toBe("interrupted");
    expect(JSON.parse(journal() ?? "null")).toEqual({
      op: "flash",
      board: "rak3401-1w",
      step: "install",
    });
    r.fb.dfuSilentAfterData = null;
    r.fb.doubleTap();
    // The drive is read again and its half-written app proves nothing: back up first.
    const again = await failure(
      flash(d, { image: r.images.app, role: "companion", keepData: true }, r.session, r.ctx().ctx),
    );
    expect(again.code).toBe("E_NO_BACKUP");
    const t = r.ctx();
    const { backup } = await import("../../src/ops/backup");
    await backup(d, { passphrase: PASS, save: () => Promise.resolve() }, r.session, t.ctx);
    // The half-written app is never put back: the node stays in maint until the install.
    expect(t.logs.some((l) => l.text.includes("no app to put back"))).toBe(true);
    await flash(
      d,
      { image: r.images.app, role: "companion", keepData: true },
      r.session,
      r.ctx().ctx,
    );
    expect(r.fb.now).toBe("app");
    expect(startsWith(r.fb.appArea, r.appBin)).toBe(true);
    expect(journal()).toBeNull();
  });

  it("a backup records its steps and clears the journal when the app is back", async () => {
    const r = await rig();
    const steps: string[] = [];
    const set = sessionStorage.setItem.bind(sessionStorage);
    vi.spyOn(sessionStorage, "setItem").mockImplementation((k, v) => {
      steps.push((JSON.parse(v) as { step: string }).step);
      set(k, v);
    });
    await r.backup(r.driver());
    expect(steps).toEqual(["read", "save", "put app back"]);
    expect(journal()).toBeNull();
  });
});
