// Every nRF52840 operation through the real Nrf52 driver and the real em-web, on the simulated
// board (test/drivers/nrf52/fake-nrf.ts) with the tool images of test/ops/nrf-rig.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildBackup, savedApp } from "../../src/backup/archive";
import { setBoardData } from "../../src/catalog/board-data";
import { localImage } from "../../src/catalog/manifest";
import { WIPE_EXT_TEXT } from "../../src/drivers/nrf52/driver";
import { bluetoothDfuText, doublePressText, lowerFirst } from "../../src/drivers/nrf52/hints";
import { DeviceError } from "../../src/drivers/types";
import { backup } from "../../src/ops/backup";
import { OpError } from "../../src/ops/common";
import { erase } from "../../src/ops/erase";
import { flash } from "../../src/ops/flash";
import {
  otafixFinish,
  otafixFinishOffered,
  otafixFinishOnDrive,
  otafixResumable,
  otafixUpdate,
  type OtafixFinishRequestNrf,
} from "../../src/ops/otafix";
import { restore } from "../../src/ops/restore";
import { hasPartialData, journalRead, type JournalEntry } from "../../src/ops/session";
import { loadBoardData } from "../../src/wasm/em";
import * as em from "../../vendor/em-web/em_web.js";
import type { RestoreRequest } from "../../src/ops/types";
import { NRF_PAGE } from "../board-pages";
import { currentUf2 } from "../drivers/nrf52/fake-nrf";
import { NrfRig, PIN, RAK, SD, STOCK_ID, infoText, startsWith } from "./nrf-rig";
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
    // The release app, padded with 0xFF over the longer app that was there (50000 bytes).
    const sent = r.fb.dfus[0]?.bin ?? new Uint8Array(0);
    expect(sent.subarray(0, r.appBin.length)).toEqual(r.appBin);
    expect(sent.length).toBe(53_248);
    expect(blank(sent.subarray(r.appBin.length))).toBe(true);
    expect(r.fb.requests).toEqual([]);
    expect(r.regions()).toEqual(before);
    expect(r.fb.now).toBe("app");
    expect(journal()).toBeNull();
  });

  it("installs after a light Connect on an EmberMesh node with no backup needed", async () => {
    const r = await rig();
    const d = r.driver();
    await d.connect(r.ctx().ctx);
    expect(r.fb.touches).toBe(0);
    expect(r.fb.drives).toBe(0);
    await flash(
      d,
      { image: r.images.app, role: "companion", keepData: true },
      r.session,
      r.ctx().ctx,
    );
    expect(r.session.backups).toHaveLength(0);
    expect(r.dfuNames()).toEqual(["release-app"]);
    expect(r.fb.touches).toBe(1);
    expect(r.fb.requests).toEqual([]);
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
    expect(r.confirms.map((c) => c.title)).toContain("Install firmware");
    expect(r.bodies.at(-1)).toContain("Erase contacts and identity");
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
    // One confirm: the facts, the unverified file and em-web's question together.
    expect(r.confirms.map((c) => c.title)).toEqual(["Install firmware"]);
    expect(r.bodies[0]).toContain("Install an unverified file");
    expect(r.bodies[0]).toContain("Board not confirmed");
    // The backup that matched names the device: not "read when the maint tool starts".
    expect(r.bodies[0]).toContain("Device ID: 0123456789ABCDEF");
    expect(r.bodies[0]).not.toContain("Read when the maint tool starts");
    // W_IDENTITY_AT_RISK is shown in the confirm, not refused.
    expect(r.bodies[0]).toContain("may erase, reformat or misread the data");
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
    expect(r.confirms.map((c) => c.title)).toEqual(["Install firmware"]);
    expect(r.dfuNames()).toEqual(["maint", "app"]);
    for (const reg of r.fb.regions.values()) expect(blank(reg)).toBe(true);
  });

  it("a declined confirm or a UF2 for another app base writes nothing", async () => {
    const r = await rig();
    await r.backup(r.driver());
    r.fb.dfus = [];
    const d = r.driver();
    r.decline = ["Install firmware"];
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

  it('with app "backup" puts the backup\'s own app on the node, after the data', async () => {
    const r = await rig();
    const backedUpApp = r.fb.appArea.slice(0, 50_000);
    const archive = await r.backup(r.driver());
    // The node now runs another app.
    r.fb.appArea.fill(0x5a, 0, 50_000);
    r.fb.dfus = [];
    r.fb.requests = [];
    await restore(
      r.driver(),
      { archive, passphrase: PASS, mode: "data-only", app: "backup", cloneIdentity: false },
      r.session,
      r.ctx().ctx,
    );
    expect(r.dfuNames()).toEqual(["maint", "app"]);
    expect(startsWith(r.fb.appArea, backedUpApp)).toBe(true);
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

describe("nRF52 restore of a backup taken while the node had no app", () => {
  /** Back up the node with an erased app area. */
  async function noAppBackup(r: NrfRig): Promise<Uint8Array> {
    r.fb.appArea.fill(0xff);
    r.fb.doubleTap();
    r.fb.serial.granted.add(r.fb.bootPort);
    const files: Uint8Array[] = [];
    const keepFile = (_n: string, b: Uint8Array): Promise<void> => {
      files.push(b.slice());
      return Promise.resolve();
    };
    await backup(r.driver(), { passphrase: PASS, save: keepFile }, r.session, r.ctx().ctx);
    r.session.clear();
    const file = files[0];
    if (file === undefined) throw new Error("nothing saved");
    return file;
  }

  it.each(["keep", "backup"] as const)(
    "onto an empty node with app %s: the data goes back, and it says to install firmware",
    async (app) => {
      const r = await rig();
      const before = r.regions();
      const archive = await noAppBackup(r);
      r.fb.appArea.fill(0xff);
      r.fb.doubleTap();
      for (const reg of r.fb.regions.values()) reg.fill(0xff);
      const t = r.ctx();
      await restore(
        r.driver(),
        { archive, passphrase: PASS, mode: "data-only", app, cloneIdentity: false },
        r.session,
        t.ctx,
      );
      expect(r.regions()).toEqual(before);
      expect(t.logs.some((l) => l.text.includes("Install firmware afterwards"))).toBe(true);
    },
  );

  describe.each(["maint", "wipe"] as const)("with the %s tool in the app area", (tool) => {
    /** The tool over a longer app, whose end is still there. */
    const toolArea = (r: NrfRig): Uint8Array => {
      const area = new Uint8Array(r.fb.appArea.length).fill(0xff);
      area.fill(0x42, 0, 60_000);
      area.set(tool === "maint" ? r.fb.maintBin : r.wipeBin);
      return area;
    };
    const inToolArea = (r: NrfRig): void => {
      r.fb.appArea.set(toolArea(r));
      r.fb.doubleTap();
      r.fb.serial.granted.add(r.fb.bootPort);
    };

    it("a new backup holds no app", async () => {
      const r = await rig();
      inToolArea(r);
      await r.backup(r.driver());
      const app = r.session.backups[0]?.files.get("app.bin");
      expect(app).toHaveLength(r.fb.appArea.length);
      expect(app !== undefined && blank(app)).toBe(true);
    });

    it("that backup still counts for an install that needs one", async () => {
      const r = await rig();
      inToolArea(r);
      await r.backup(r.driver());
      inToolArea(r);
      await flash(
        r.driver(),
        {
          image: localImage("own.uf2", appUf2(r), true),
          role: null,
          keepData: true,
        },
        r.session,
        r.ctx().ctx,
      );
      expect(r.fb.now).toBe("app");
    });

    it.each(["keep", "backup"] as const)(
      "an older backup that holds the tool puts no app back (app %s)",
      async (app) => {
        const r = await rig();
        const before = r.regions();
        await r.backup(r.driver());
        const mine = r.session.backups[0];
        if (mine === undefined) throw new Error("no backup");
        const files = new Map(mine.files).set("app.bin", toolArea(r));
        const source = new TextEncoder().encode(em.boardText(RAK, "test", mine.deviceId));
        const codec = {
          ...em,
          packArchive: (b: string, f: Record<string, Uint8Array>) =>
            em.packArchive(b, { "board.txt": source, ...f }),
        };
        const old = { board: RAK, deviceId: mine.deviceId, files, passphrase: null };
        const { bytes } = await buildBackup(codec, old);
        r.fb.appArea.fill(0xff);
        r.fb.doubleTap();
        r.fb.serial.granted.add(r.fb.bootPort);
        for (const reg of r.fb.regions.values()) reg.fill(0xff);
        r.fb.dfus = [];
        const t = r.ctx();
        await restore(
          r.driver(),
          { archive: bytes, passphrase: null, mode: "data-only", app, cloneIdentity: false },
          r.session,
          t.ctx,
        );
        expect(r.regions()).toEqual(before);
        // The maint tool of the restore itself, and nothing sent as the app.
        expect(r.dfuNames()).toEqual(["maint"]);
        expect(t.logs.some((l) => l.text.includes("Install firmware afterwards"))).toBe(true);
      },
    );
  });

  it("counts an app.bin of erased flash as no app", () => {
    const erased = new Uint8Array(16).fill(0xff);
    expect(savedApp(new Map([["app.bin", erased]]))).toBeUndefined();
    expect(savedApp(new Map())).toBeUndefined();
    const app = Uint8Array.from([...erased, 0]);
    expect(savedApp(new Map([["app.bin", app]]))).toBe(app);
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

function otafixReq(r: NrfRig, o: Partial<OtafixFinishRequestNrf> = {}): OtafixFinishRequestNrf {
  return {
    updater: r.images.updater,
    wipe: r.images.wipe,
    install: r.images.app,
    after: "restore",
    // Every OTAFIX run saves its backup as a file first.
    passphrase: PASS,
    save: () => Promise.resolve(),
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
      device: "0123456789ABCDEF",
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

describe("nRF52 OTAFIX update: the board comes back only after a double-press", () => {
  it("asks for a double-press once the updater is in; the board is off USB until then", async () => {
    const r = await rig();
    const seenOff: boolean[] = [];
    const instruct = r.fb.ui.instruct.bind(r.fb.ui);
    r.fb.ui.instruct = (q) => {
      seenOff.push(r.inBle && r.fb.now === "off");
      return instruct(q);
    };
    await otafixUpdate(r.driver(), otafixReq(r), r.session, r.ctx().ctx);
    expect(seenOff).toEqual([true]);
    expect(r.taps).toHaveLength(1);
    const body = r.taps[0]?.body ?? "";
    expect(body).toContain("The new bootloader is installed.");
    expect(body).toContain(`To continue, ${lowerFirst(doublePressText(RAK))}.`);
    expect(body).toContain("two presses within half a second");
    expect(body).toContain("The board's USB drive will appear.");
    expect(body).toContain(bluetoothDfuText(RAK));
    expect(r.dfuNames()).toEqual(["maint", "updater", "maint", "wipe", "maint", "release-app"]);
    expect(r.fb.now).toBe("app");
    expect(journal()).toBeNull();
  });

  it("didn't work: offers the chooser, then 'Try again', and instructs again", async () => {
    const r = await rig();
    const before = r.regions();
    r.missedTaps = 2;
    await otafixUpdate(r.driver(), otafixReq(r), r.session, r.ctx().ctx);
    expect(r.taps).toHaveLength(3);
    expect(r.confirms.filter((c) => c.title === "Didn't work? Try again")).toHaveLength(2);
    // Each failed try fell back to the port chooser, which had nothing to offer.
    expect(r.fb.picks.filter((p) => p.got === null).length).toBeGreaterThanOrEqual(2);
    expect(r.regions()).toEqual(before);
    expect(r.fb.now).toBe("app");
  });

  it("declining another try stops safely in Bluetooth DFU mode; the journal can be finished", async () => {
    const r = await rig();
    r.missedTaps = 1;
    r.decline = ["Didn't work"];
    const e = await failure(otafixUpdate(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("E_OTAFIX_PAUSED");
    expect(e.message).toContain("Bluetooth update mode");
    expect(e.message).toContain("Finish bootloader update");
    expect(r.inBle).toBe(true);
    expect(r.wipes).toBe(0);
    const entry = journalRead();
    expect(entry).toEqual({
      op: "otafix",
      board: "rak3401-1w",
      step: "double-press reset",
      device: "0123456789ABCDEF",
    });
    expect(otafixResumable(entry, "rak3401-1w")).toBe(true);
  });

  it("closing the instruction stops safely; Finish later wipes, puts the data back and installs", async () => {
    const r = await rig();
    const before = r.regions();
    r.closeTap = true;
    const e = await failure(otafixUpdate(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("E_OTAFIX_PAUSED");
    expect(e.message).toContain(bluetoothDfuText(RAK));
    expect(e.message).toContain("in the file you saved");
    expect(r.wipes).toBe(0);
    expect(r.regions()).toEqual(before);
    expect(otafixResumable(journalRead(), "rak3401-1w")).toBe(true);

    // Later: the user double-presses reset and connects again (a new driver, the same tab).
    r.closeTap = false;
    r.inBle = false;
    r.fb.doubleTap();
    await otafixFinish(r.driver(), otafixReq(r), r.session, r.ctx().ctx);
    expect(r.wipes).toBe(1);
    expect(r.updates).toBe(1);
    expect(r.regions()).toEqual(before);
    expect(r.fb.now).toBe("app");
    expect(startsWith(r.fb.appArea, r.appBin)).toBe(true);
    expect(journal()).toBeNull();
  });

  it("Finish after the tab closed puts the data back from the saved file", async () => {
    const r = await rig();
    const before = r.regions();
    const files: Uint8Array[] = [];
    r.closeTap = true;
    const e = await failure(
      otafixUpdate(
        r.driver(),
        otafixReq(r, {
          passphrase: PASS,
          save: (_n, b) => {
            files.push(b.slice());
            return Promise.resolve();
          },
        }),
        r.session,
        r.ctx().ctx,
      ),
    );
    expect(e.code).toBe("E_OTAFIX_PAUSED");
    expect(e.message).toContain("in the file you saved");
    const file = files[0];
    if (file === undefined) throw new Error("nothing saved");
    // The tab closed: the session backup is gone.
    r.session.clear();
    r.closeTap = false;
    r.inBle = false;
    r.fb.doubleTap();
    const t = r.ctx();
    await otafixFinish(
      r.driver(),
      otafixReq(r, { archive: { bytes: file, passphrase: PASS } }),
      r.session,
      t.ctx,
    );
    expect(t.logs.some((l) => l.text.includes("backup file you opened"))).toBe(true);
    expect(r.regions()).toEqual(before);
    expect(r.fb.now).toBe("app");
    expect(journal()).toBeNull();
  });

  it("Finish uses the backup taken earlier in the tab when the data was already wiped", async () => {
    const r = await rig();
    const before = r.regions();
    // The run breaks after the wipe: maint (for the blank check) answers with a protocol the
    // flasher refuses, so the node is left running maint with its data wiped.
    const become = r.fb.become.bind(r.fb);
    r.fb.become = (p) => {
      become(p);
      if (r.wipes > 0) r.fb.protocol = 99;
    };
    const e = await failure(
      otafixUpdate(
        r.driver(),
        // Saved, so the next backup of this node replaces (and zeroes) it in the session.
        otafixReq(r, { passphrase: PASS, save: () => Promise.resolve() }),
        r.session,
        r.ctx().ctx,
      ),
    );
    expect(e).toBeInstanceOf(DeviceError);
    expect(r.wipes).toBe(1);
    expect(r.fb.runsMaint()).toBe(true);
    for (const reg of r.fb.regions.values()) expect(blank(reg)).toBe(true);
    expect(otafixResumable(journalRead(), "rak3401-1w", "0123456789abcdef")).toBe(true);
    expect(otafixResumable(journalRead(), "rak3401-1w", "FFFFFFFFFFFFFFFF")).toBe(false);

    r.fb.become = become;
    r.fb.protocol = 1;
    // The node still runs maint: Connect finds it there.
    expect(r.fb.now).toBe("maint");
    const t = r.ctx();
    await otafixFinish(r.driver(), otafixReq(r), r.session, t.ctx);
    expect(t.logs.some((l) => l.text.includes("taken earlier in this tab"))).toBe(true);
    expect(r.regions()).toEqual(before);
    expect(r.fb.now).toBe("app");
    expect(journal()).toBeNull();
  });

  describe("after a run that stopped with the data not all back", () => {
    const ID = "0123456789ABCDEF";
    type Regions = ReturnType<NrfRig["regions"]>;
    /** A driver whose data write stops after the first file. */
    const cutOff = (r: NrfRig): ReturnType<NrfRig["driver"]> => {
      const d = r.driver();
      const write = d.writeData.bind(d);
      d.writeData = async (writes, ctx) => {
        await write(writes.slice(0, 1), ctx);
        throw new DeviceError("SERIAL_LOST", "in-maint", "cut off");
      };
      return d;
    };
    /** A driver that stops right after the wipe, before any data goes back. */
    const cutOffWiped = (r: NrfRig): ReturnType<NrfRig["driver"]> => {
      const d = r.driver();
      d.regionSha256 = () => Promise.reject(new DeviceError("SERIAL_LOST", "in-maint", "cut off"));
      return d;
    };
    /** Requests that save to a file, and the files saved. */
    function saving(): { files: Uint8Array[]; o: Partial<OtafixFinishRequestNrf> } {
      const files: Uint8Array[] = [];
      const save = (_n: string, b: Uint8Array): Promise<void> => {
        files.push(b.slice());
        return Promise.resolve();
      };
      return { files, o: { passphrase: PASS, save } };
    }
    async function stopped(
      how = cutOff,
    ): Promise<{ r: NrfRig; before: Regions; file: Uint8Array }> {
      const r = await rig();
      const before = r.regions();
      const { files, o } = saving();
      await failure(otafixUpdate(how(r), otafixReq(r, o), r.session, r.ctx().ctx));
      expect(hasPartialData(ID)).toBe(true);
      expect(r.regions()).not.toEqual(before);
      const file = files[0];
      if (file === undefined) throw new Error("nothing saved");
      return { r, before, file };
    }
    function done(r: NrfRig, before: Regions): void {
      expect(r.regions()).toEqual(before);
      expect(hasPartialData(ID)).toBe(false);
      expect(journal()).toBeNull();
      expect(r.fb.now).toBe("app");
    }

    it.each([
      ["while writing", cutOff],
      ["right after the wipe", cutOffWiped],
    ])("Finish uses this tab's complete backup, stopped %s, however often", async (_n, how) => {
      const { r, before } = await stopped(how);
      const { files, o } = saving();
      for (const again of [cutOff, cutOffWiped, cutOff]) {
        await failure(otafixFinish(again(r), otafixReq(r, o), r.session, r.ctx().ctx));
        expect(hasPartialData(ID)).toBe(true);
      }
      const t = r.ctx();
      await otafixFinish(r.driver(), otafixReq(r, o), r.session, t.ctx);
      expect(t.logs.some((l) => l.text.includes("taken earlier in this tab"))).toBe(true);
      // The complete backup is in a file already: no file of the partial data is made.
      expect(files).toEqual([]);
      done(r, before);
    });

    it("Finish saves the complete backup when it is in no file yet", async () => {
      const { r, before } = await stopped();
      const mine = r.session.current(RAK, null);
      if (mine === null) throw new Error("no backup in the tab");
      mine.savedSha256 = null;
      const { files, o } = saving();
      await otafixFinish(r.driver(), otafixReq(r, o), r.session, r.ctx().ctx);
      done(r, before);
      const [file] = files;
      if (file === undefined) throw new Error("nothing saved");
      for (const reg of r.fb.regions.values()) reg.fill(0xff);
      await restore(
        r.driver(),
        {
          archive: file,
          passphrase: PASS,
          mode: "data-only",
          app: "keep",
          cloneIdentity: false,
        },
        r.session,
        r.ctx().ctx,
      );
      expect(r.regions()).toEqual(before);
    });

    it("Finish without the backup asks for the file, also after other operations", async () => {
      const { r, before, file } = await stopped();
      r.session.clear();
      const wipes = r.wipes;
      const refused = async (): Promise<void> => {
        const e = await failure(otafixFinish(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
        expect(e.code).toBe("E_PARTIAL_DATA");
        expect(r.wipes).toBe(wipes);
      };
      await refused();
      await refused();
      // A run with the file that is cut off leaves nothing complete in the tab.
      await failure(
        otafixFinish(
          cutOff(r),
          otafixReq(r, { archive: { bytes: file, passphrase: PASS } }),
          r.session,
          r.ctx().ctx,
        ),
      );
      const e = await failure(otafixFinish(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
      expect(e.code).toBe("E_PARTIAL_DATA");
      // A backup of the node clears the journal, but not the note about its data.
      const t = r.ctx();
      await backup(
        r.driver(),
        { passphrase: PASS, save: () => Promise.resolve() },
        r.session,
        t.ctx,
      );
      expect(t.logs.some((l) => l.text.includes("holds only a part"))).toBe(true);
      const again = await failure(otafixFinish(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
      expect(again.code).toBe("E_PARTIAL_DATA");
      await otafixFinish(
        r.driver(),
        otafixReq(r, { archive: { bytes: file, passphrase: PASS } }),
        r.session,
        r.ctx().ctx,
      );
      done(r, before);
    });

    it("a backup in between does not replace the complete one", async () => {
      const { r, before } = await stopped();
      await backup(
        r.driver(),
        { passphrase: PASS, save: () => Promise.resolve() },
        r.session,
        r.ctx().ctx,
      );
      await otafixFinish(r.driver(), otafixReq(r), r.session, r.ctx().ctx);
      done(r, before);
    });

    it("Finish can start fresh, and Restore puts the data back", async () => {
      const a = await stopped();
      a.r.session.clear();
      await otafixFinish(
        a.r.driver(),
        otafixReq(a.r, { after: "fresh" }),
        a.r.session,
        a.r.ctx().ctx,
      );
      expect(hasPartialData(ID)).toBe(false);

      const { r, before, file } = await stopped();
      await restore(
        r.driver(),
        {
          archive: file,
          passphrase: PASS,
          mode: "data-only",
          app: "keep",
          cloneIdentity: false,
        },
        r.session,
        r.ctx().ctx,
      );
      expect(r.regions()).toEqual(before);
      expect(hasPartialData(ID)).toBe(false);
    });

    it("erasing all the data ends it: by Erase, or by an install that starts fresh", async () => {
      const a = await stopped();
      await erase(a.r.driver(), { files: ["lfs.bin"] }, a.r.session, a.r.ctx().ctx);
      expect(hasPartialData(ID)).toBe(true);
      await erase(a.r.driver(), { files: ["bond.bin", "lfs.bin"] }, a.r.session, a.r.ctx().ctx);
      expect(hasPartialData(ID)).toBe(false);

      const { r } = await stopped();
      await flash(
        r.driver(),
        { image: r.images.app, role: null, keepData: false, skipBackup: true },
        r.session,
        r.ctx().ctx,
      );
      expect(hasPartialData(ID)).toBe(false);
    });

    const twice = async (r: NrfRig, before: Regions): Promise<void> => {
      const o = saving().o;
      await failure(otafixFinish(cutOff(r), otafixReq(r, o), r.session, r.ctx().ctx));
      await otafixFinish(r.driver(), otafixReq(r, o), r.session, r.ctx().ctx);
      done(r, before);
    };

    it("Finish puts the data back after a stopped update that was to start fresh", async () => {
      for (const incomplete of [false, true]) {
        const r = await rig();
        const before = r.regions();
        const d = cutOffWiped(r);
        const o = { ...saving().o, after: "fresh" as const };
        await failure(otafixUpdate(d, otafixReq(r, o), r.session, r.ctx().ctx));
        // A wipe that left something behind: the rest is not the node's data either.
        if (incomplete) [...r.fb.regions.values()].at(-1)?.set([1, 2, 3], 64);
        await twice(r, before);
      }
    });

    it("Finish puts the data back after all of it was erased in between", async () => {
      const { r, before } = await stopped();
      await erase(r.driver(), { files: ["bond.bin", "lfs.bin"] }, r.session, r.ctx().ctx);
      await twice(r, before);
    });

    it("Finish puts the data back after an install that kept it, and a cut-off Restore", async () => {
      const { r, before, file } = await stopped();
      await flash(
        r.driver(),
        { image: r.images.app, role: null, keepData: true, skipBackup: true },
        r.session,
        r.ctx().ctx,
      );
      expect(hasPartialData(ID)).toBe(true);
      const req = {
        archive: file,
        passphrase: PASS,
        mode: "data-only" as const,
        app: "keep" as const,
        cloneIdentity: false,
      };
      await failure(restore(cutOff(r), req, r.session, r.ctx().ctx));
      expect(hasPartialData(ID)).toBe(true);
      r.fb.appArea.fill(0xff);
      r.fb.appArea.set(r.fb.maintBin);
      r.fb.doubleTap();
      await twice(r, before);
    });

    it.each([
      ["wiped", (a: Uint8Array) => a.fill(0xff)],
      ["part written", (a: Uint8Array, i: number) => (i === 0 ? a : a.fill(0xff))],
    ])(
      "in a new tab with a node left %s: a cut-off Finish with the file needs it again",
      async (_n, left) => {
        const { r, before, file } = await stopped();
        r.session.clear();
        sessionStorage.clear();
        [...r.fb.regions.values()].forEach((a, i) => left(a, i));
        const archive = { bytes: file, passphrase: PASS };
        await failure(otafixFinish(cutOff(r), otafixReq(r, { archive }), r.session, r.ctx().ctx));
        const e = await failure(otafixFinish(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
        expect(e.code).toBe("E_PARTIAL_DATA");
        await otafixFinish(r.driver(), otafixReq(r, { archive }), r.session, r.ctx().ctx);
        done(r, before);
      },
    );

    const dataOnly = (archive: Uint8Array): RestoreRequest => ({
      archive,
      passphrase: PASS,
      mode: "data-only",
      app: "keep",
      cloneIdentity: false,
    });
    /** The node left in the maint tool, double-pressed into its bootloader. */
    const toDrive = (r: NrfRig): void => {
      r.fb.appArea.fill(0xff);
      r.fb.appArea.set(r.fb.maintBin);
      r.fb.doubleTap();
    };

    it.each([false, true])(
      "a Restore cut off after everything was erased is not taken for the node's data (backup between: %s)",
      async (between) => {
        const { r, before, file } = await stopped();
        await erase(r.driver(), { files: ["bond.bin", "lfs.bin"] }, r.session, r.ctx().ctx);
        expect(hasPartialData(ID)).toBe(false);
        await failure(restore(cutOff(r), dataOnly(file), r.session, r.ctx().ctx));
        expect(hasPartialData(ID)).toBe(true);
        toDrive(r);
        const names: string[] = [];
        const save = (n: string): Promise<void> => {
          names.push(n);
          return Promise.resolve();
        };
        if (between) {
          await backup(r.driver(), { passphrase: PASS, save }, r.session, r.ctx().ctx);
          expect(names[0]).toMatch(/^PARTIAL-/);
          toDrive(r);
        }
        await otafixFinish(r.driver(), otafixReq(r), r.session, r.ctx().ctx);
        done(r, before);
      },
    );

    it("a Restore that writes nothing, or all of it, leaves a healthy node unmarked", async () => {
      const { r, before, file } = await stopped();
      await restore(r.driver(), dataOnly(file), r.session, r.ctx().ctx);
      const d = r.driver();
      d.writeData = () => Promise.reject(new DeviceError("SERIAL_LOST", "in-maint", "cut off"));
      await failure(restore(d, dataOnly(file), r.session, r.ctx().ctx));
      expect(hasPartialData(ID)).toBe(false);
      expect(r.regions()).toEqual(before);
    });

    it("in a new tab, an unsaved backup of a part-written node never goes back", async () => {
      const { r, before, file } = await stopped();
      r.session.clear();
      sessionStorage.clear();
      const no = {
        passphrase: PASS,
        save: () => Promise.reject(new OpError("E_BAD_REQUEST", "cancelled")),
      };
      await failure(backup(r.driver(), no, r.session, r.ctx().ctx));
      expect(r.session.backups).toHaveLength(1);
      toDrive(r);
      const archive = { bytes: file, passphrase: PASS };
      await failure(otafixFinish(cutOff(r), otafixReq(r, { archive }), r.session, r.ctx().ctx));
      const e = await failure(otafixFinish(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
      expect(e.code).toBe("E_PARTIAL_DATA");
      await otafixFinish(r.driver(), otafixReq(r, { archive }), r.session, r.ctx().ctx);
      done(r, before);
    });

    it("Finish saves no blank backup after everything was erased", async () => {
      const { r, before } = await stopped();
      await erase(r.driver(), { files: ["bond.bin", "lfs.bin"] }, r.session, r.ctx().ctx);
      const { files, o } = saving();
      await otafixFinish(r.driver(), otafixReq(r, o), r.session, r.ctx().ctx);
      expect(files).toEqual([]);
      done(r, before);
    });

    it("a backup file of partial data says so in its name", async () => {
      const { r } = await stopped();
      const names: string[] = [];
      const save = (n: string): Promise<void> => {
        names.push(n);
        return Promise.resolve();
      };
      await backup(r.driver(), { passphrase: PASS, save }, r.session, r.ctx().ctx);
      expect(names).toHaveLength(1);
      expect(names[0]).toMatch(/^PARTIAL-/);
    });

    it("Update refuses to take the partial data for the node's own", async () => {
      const { r } = await stopped();
      // As if the old bootloader were back, so the update applies.
      r.fb.infoText = infoText("0.6.1", STOCK_ID, "RAK4631", SD);
      const { updates, wipes } = r;
      const e = await failure(otafixUpdate(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
      expect(e.code).toBe("E_PARTIAL_DATA");
      expect([r.updates, r.wipes]).toEqual([updates, wipes]);
    });
  });

  describe("Finish from the bootloader with a tool in the app area", () => {
    // The new bootloader is on the drive already; the board was double-pressed into it.
    async function inBootloader(app: (r: NrfRig) => Uint8Array): Promise<NrfRig> {
      const r = await rig({ bootVersion: PIN.version, bootBoardId: PIN.boardId });
      const bin = app(r);
      r.fb.appArea.fill(0xff);
      r.fb.appArea.set(bin, 0);
      r.fb.doubleTap();
      return r;
    }

    it("proceeds when the app area holds the maint tool", async () => {
      const r = await inBootloader((x) => x.fb.maintBin);
      await otafixFinish(r.driver(), otafixReq(r), r.session, r.ctx().ctx);
      expect(r.fb.now).toBe("app");
      expect(startsWith(r.fb.appArea, r.appBin)).toBe(true);
    });

    it("proceeds when the app area holds the wipe tool", async () => {
      const r = await inBootloader((x) => x.wipeBin);
      await otafixFinish(r.driver(), otafixReq(r), r.session, r.ctx().ctx);
      expect(r.fb.now).toBe("app");
    });

    it.each(["maint", "wipe"])(
      "proceeds when the rest of a longer app follows the %s tool",
      async (tool) => {
        const r = await inBootloader((x) => {
          const bin = tool === "maint" ? x.fb.maintBin : x.wipeBin;
          const area = new Uint8Array(60000).fill(0x42);
          area.set(bin);
          return area;
        });
        expect(r.appBin.length).toBeLessThan(60000);
        await otafixFinish(r.driver(), otafixReq(r), r.session, r.ctx().ctx);
        expect(r.fb.now).toBe("app");
        expect(startsWith(r.fb.appArea, r.appBin)).toBe(true);
        // Nothing of the old app is left behind the new one.
        expect(r.fb.appArea.subarray(r.appBin.length).every((b) => b === 0xff)).toBe(true);
      },
    );

    it.each<[string, (r: NrfRig) => Uint8Array]>([
      ["another app", () => Uint8Array.from({ length: 9000 }, (_, i) => i | 1)],
      [
        "an app that differs from the tool in its last byte",
        (r) => r.fb.maintBin.map((b, i, all) => (i === all.length - 1 ? b ^ 1 : b)),
      ],
    ])("still refuses %s", async (_name, app) => {
      const other = await inBootloader(app);
      const e = await failure(
        otafixFinish(other.driver(), otafixReq(other), other.session, other.ctx().ctx),
      );
      expect(e.code).toBe("E_REFUSED");
      expect(e.message).toContain("runs an app");
      expect(other.fb.dfus).toEqual([]);
    });
  });

  it("Finish refuses a node that does not have the new bootloader; nothing is written", async () => {
    const r = await rig();
    const e = await failure(otafixFinish(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("E_BOOTLOADER");
    expect(e.message).toContain("Update the bootloader");
    expect(r.fb.dfus).toEqual([]);
    expect(journal()).toBeNull();
  });

  it("the wipe tool landing in Bluetooth DFU mode is handled with the same double-press", async () => {
    const r = await rig();
    const before = r.regions();
    r.wipeLandsInBle = true;
    await otafixUpdate(r.driver(), otafixReq(r), r.session, r.ctx().ctx);
    expect(r.taps.map((x) => x.body.split(" To continue")[0])).toEqual([
      "The new bootloader is installed.",
      "The wipe tool has run.",
    ]);
    expect(r.regions()).toEqual(before);
    expect(r.fb.now).toBe("app");
  });

  it("waits out the wipe's external flash erase instead of asking for a double-press", async () => {
    // A XIAO (2 MiB QSPI): its wipe is off USB longer than the port grace period (60 ms here,
    // 4 s in the browser), as on the bench (about 13 s).
    const info = em.boards().find((b) => b.name === "xiao-nrf52840");
    if (info?.ext == null) throw new Error("the XIAO has external flash");
    const stock = "Seeed_XIAO_nRF52840";
    const otafix = "nRF52840-SeeedXiao-v1";
    const r = new NrfRig(
      {
        board: { bootVid: 0x2886, bootPid: 0x0044 },
        model: "Seeed XIAO nRF52840",
        bootBoardId: stock,
      },
      info,
    );
    r.fb.maintBoard = "xiao";
    r.updaterBoardId = otafix;
    await r.sign({ boardId: otafix, replacesBoardIds: [stock], softdevice: "S140 7.3.0" });
    const before = r.regions();
    expect(before.has(3)).toBe(true);
    r.wipeTakesMs = 400;
    const t = r.ctx();
    await otafixUpdate(r.driver({ wipeWaitMs: 3000 }), otafixReq(r), r.session, t.ctx);
    expect(r.taps.map((x) => x.body.split(" To continue")[0])).toEqual([
      "The new bootloader is installed.",
    ]);
    expect(t.logs.filter((l) => l.text === WIPE_EXT_TEXT)).toHaveLength(1);
    expect(r.wipes).toBe(1);
    expect(r.regions()).toEqual(before);
    expect(r.fb.now).toBe("app");
  });

  it("the same slow wipe on a board without external flash still asks after the grace period", async () => {
    const r = await rig();
    r.wipeTakesMs = 400;
    const t = r.ctx();
    await otafixUpdate(r.driver({ wipeWaitMs: 3000 }), otafixReq(r), r.session, t.ctx);
    // The board comes back by itself later, so the chooser after a press may already offer it.
    expect(r.taps.map((x) => x.body.split(" To continue")[0]).slice(0, 2)).toEqual([
      "The new bootloader is installed.",
      "The wipe tool has run.",
    ]);
    expect(t.logs.some((l) => l.text === WIPE_EXT_TEXT)).toBe(false);
  });

  it("no app, and the final wipe left the board in Bluetooth DFU mode: says it is safe", async () => {
    const r = await rig();
    r.wipeLandsInBle = true;
    const t = r.ctx();
    await otafixUpdate(
      r.driver(),
      otafixReq(r, {
        after: "fresh",
        install: null,
        passphrase: PASS,
        save: () => Promise.resolve(),
      }),
      r.session,
      t.ctx,
    );
    expect(r.inBle).toBe(true);
    const last = t.logs.at(-1);
    expect(last?.level).toBe("warn");
    expect(last?.text).toContain("Bluetooth update mode");
    expect(last?.text).toContain(bluetoothDfuText(RAK));
    expect(last?.text).toContain("not broken");
  });

  it("otafixResumable: only an OTAFIX run of this board that got to the updater", () => {
    const at = (step: string, op: JournalEntry["op"] = "otafix", board = "rak3401-1w") => ({
      op,
      board,
      step,
    });
    expect(otafixResumable(null, "rak3401-1w")).toBe(false);
    expect(otafixResumable(at("backup"), "rak3401-1w")).toBe(false);
    expect(otafixResumable(at("save backup"), "rak3401-1w")).toBe(false);
    for (const s of [
      "updater",
      "double-press reset",
      "check bootloader",
      "wipe",
      "finish",
      "install",
    ]) {
      expect(otafixResumable(at(s), "rak3401-1w")).toBe(true);
    }
    expect(otafixResumable(at("wipe", "flash"), "rak3401-1w")).toBe(false);
    expect(otafixResumable(at("wipe", "otafix", "heltec-t1"), "rak3401-1w")).toBe(false);
  });
});

describe("nRF52 OTAFIX update of a board without a reset button", () => {
  afterEach(loadBoardData);

  it("never asks for a press of reset: it uses the board's own way in", async () => {
    const r = await rig();
    // The simulated RAK3401, as a board whose page has no reset button.
    setBoardData([{ ...r.fb.board, page: NRF_PAGE }]);
    r.missedTaps = 1;
    r.decline = ["Didn't work"];
    const e = await failure(otafixUpdate(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("E_OTAFIX_PAUSED");
    expect(r.taps.map((t) => t.title)).toEqual(["Open the bootloader drive"]);
    expect(r.taps[0]?.body).toContain("To continue, hold the Zed's button for 7 seconds");
    expect(r.bodies[0]).toContain("asked to open its bootloader drive by hand");
    expect(r.bodies.at(-1)).toContain("It can take several tries. Try again,");
    expect(journalRead()?.step).toBe("open the bootloader drive");
    expect(otafixResumable(journalRead(), r.fb.board.name)).toBe(true);
    const shown = [...r.bodies, ...r.taps.map((t) => t.body), e.message];
    for (const t of [...shown, ...r.fb.picks.map((p) => p.purpose)]) {
      expect(t).not.toMatch(/double-press|two presses|press (the |its )?reset/i);
    }
  });
});

describe("nRF52 OTAFIX: safety of the update and of Finish", () => {
  /** Pause a run at the double-press (data intact), then let the board come back on USB. */
  async function paused(r: NrfRig): Promise<void> {
    r.closeTap = true;
    const e = await failure(otafixUpdate(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("E_OTAFIX_PAUSED");
    r.closeTap = false;
    r.inBle = false;
    r.fb.doubleTap();
  }

  it("refuses an update whose backup is not saved as a file, whatever comes after", async () => {
    const r = await rig();
    for (const after of ["restore", "fresh"] as const) {
      const e = await failure(
        otafixUpdate(
          r.driver(),
          { updater: r.images.updater, wipe: r.images.wipe, install: r.images.app, after },
          r.session,
          r.ctx().ctx,
        ),
      );
      expect(e.code).toBe("E_BAD_REQUEST");
    }
    expect(r.fb.touches).toBe(0);
  });

  it("a drive read offers Finish only as far as the board and the journal allow", () => {
    const stopped = { op: "otafix", board: "rak3401-1w", step: "updater", device: "AA" } as const;
    const early = { ...stopped, step: "backup" };
    const on = (
      e: Parameters<typeof otafixFinishOnDrive>[0],
      offersUpdate: boolean,
      o: { firmware?: string; current?: boolean; device?: string | null } = {},
    ): boolean =>
      otafixFinishOnDrive(
        e,
        "rak3401-1w",
        o.firmware ?? "blank",
        o.current ?? true,
        offersUpdate,
        o.device ?? null,
      );
    for (const offers of [true, false]) {
      for (const firmware of ["blank", "wipe", "maint"]) {
        expect(on(stopped, offers, { firmware })).toBe(true);
      }
      for (const firmware of ["embermesh", "foreign", "unknown"]) {
        expect(on(stopped, offers, { firmware })).toBe(false);
      }
      expect(on(stopped, offers, { current: false })).toBe(false);
      expect(on(stopped, offers, { device: "bb" })).toBe(false);
      expect(on(early, offers)).toBe(false);
    }
    // Without a stopped run: only where a new update is offered too.
    expect(on(null, true)).toBe(true);
    expect(on(null, false)).toBe(false);
    expect(on({ ...stopped, board: "heltec-t1" }, false)).toBe(false);
    expect(on({ op: "flash", board: "rak3401-1w", step: "install" }, false)).toBe(false);
  });

  it("Connect on the bootloader port with a paused run offers Finish; the op's identify then proceeds", async () => {
    const r = await rig();
    const before = r.regions();
    r.closeTap = true;
    await failure(otafixUpdate(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
    r.closeTap = false;
    r.inBle = false;
    r.fb.doubleTap();
    const d = r.driver();
    const drives = r.fb.drives;
    const id = await d.connect(r.ctx().ctx);
    expect(r.fb.drives).toBe(drives);
    expect(otafixFinishOffered(journalRead(), "rak3401-1w", id.firmware, false, d.deviceId)).toBe(
      true,
    );
    // No journal for this board: not offered.
    expect(otafixFinishOffered(null, "rak3401-1w", id.firmware, false, null)).toBe(false);
    await otafixFinish(d, otafixReq(r), r.session, r.ctx().ctx);
    expect(r.wipes).toBe(1);
    expect(r.regions()).toEqual(before);
    expect(r.fb.now).toBe("app");
  });

  it("Connect on the bootloader with a journal but an app on the node: offered, the op refuses", async () => {
    const r = await rig({ bootVersion: PIN.version, bootBoardId: PIN.boardId });
    sessionStorage.setItem(
      "embermesh.journal",
      JSON.stringify({ op: "otafix", board: "rak3401-1w", step: "updater" }),
    );
    r.fb.doubleTap();
    const d = r.driver();
    const id = await d.connect(r.ctx().ctx);
    expect(otafixFinishOffered(journalRead(), "rak3401-1w", id.firmware, false, null)).toBe(true);
    const e = await failure(otafixFinish(d, otafixReq(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("E_REFUSED");
    expect(r.fb.dfus).toEqual([]);
    expect(r.wipes).toBe(0);
  });

  it("Finish refuses a node that runs an app (no stopped run): nothing is written", async () => {
    const r = await rig({ bootVersion: PIN.version, bootBoardId: PIN.boardId });
    const e = await failure(otafixFinish(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("E_REFUSED");
    expect(r.fb.dfus).toEqual([]);
  });

  it("Finish puts back the node's data as it is now while it is there, not an older tab backup", async () => {
    const r = await rig();
    await paused(r);
    // The data changed since the earlier backup (or this is another node's newer state).
    const lfs = r.fb.regions.get(2);
    if (lfs === undefined) throw new Error("no lfs");
    lfs[100] = (lfs[100] ?? 0) ^ 0x5a;
    const now = r.regions();
    const t = r.ctx();
    await otafixFinish(r.driver(), otafixReq(r), r.session, t.ctx);
    expect(t.logs.some((l) => l.text.includes("backup just taken"))).toBe(true);
    expect(r.regions()).toEqual(now);
  });

  it("Finish refuses another device than the one the journal names; nothing is wiped", async () => {
    const r = await rig();
    await paused(r);
    expect(journalRead()?.device).toBe("0123456789ABCDEF");
    r.fb.deviceId = Uint8Array.from(Buffer.from("FEDCBA9876543210", "hex"));
    const before = r.regions();
    const e = await failure(otafixFinish(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("E_DEVICE_MISMATCH");
    expect(r.wipes).toBe(0);
    expect(r.regions()).toEqual(before);
    expect(journalRead()?.device).toBe("0123456789ABCDEF");
  });

  /** After the backup's maint run, the bootloader port is no longer granted: the chooser is used. */
  function revokeBootGrantAfterMaint(r: NrfRig): void {
    const become = r.fb.become.bind(r.fb);
    let done = false;
    r.fb.become = (p) => {
      if (p === "maint" && !done) {
        done = true;
        r.fb.serial.granted.delete(r.fb.bootPort);
      }
      become(p);
    };
  }

  it("refuses the updater on a bootloader port chosen by hand after maint proved the device", async () => {
    const r = await rig();
    revokeBootGrantAfterMaint(r);
    const e = await failure(otafixUpdate(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("DEVICE_UNVERIFIED");
    expect(r.updates).toBe(0);
    expect(r.wipes).toBe(0);
  });

  it("accepts a hand-chosen port whose USB serial number is the device id", async () => {
    const r = await rig();
    r.fb.bootPort.serialNumber = "0123456789ABCDEF";
    revokeBootGrantAfterMaint(r);
    await otafixUpdate(r.driver(), otafixReq(r), r.session, r.ctx().ctx);
    expect(r.updates).toBe(1);
    expect(r.wipes).toBe(1);
  });

  it("refuses a bootloader port whose USB serial number names another device", async () => {
    const r = await rig();
    r.fb.bootPort.serialNumber = "FEDCBA9876543210";
    revokeBootGrantAfterMaint(r);
    const e = await failure(otafixUpdate(r.driver(), otafixReq(r), r.session, r.ctx().ctx));
    expect(e.code).toBe("DEVICE_CHANGED");
    expect(r.updates).toBe(0);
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
    // These boards have no Recover tab: the bootloader drive is the way back.
    expect(e.message).not.toContain("Recover");
    expect(e.message).toContain("Double-press the reset button on the WisBlock base board");
    expect(e.message).toContain("use Install to put firmware on it, or Restore");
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

describe("nRF52 install on a node with no app", () => {
  it("keeping data needs no backup on a node with no app, and says so in the log", async () => {
    const r = await rig();
    r.fb.appArea.fill(0xff);
    const t = r.ctx();
    await flash(
      r.driver(),
      { image: r.images.app, role: "companion", keepData: true },
      r.session,
      t.ctx,
    );
    expect(t.logs).toContainEqual({
      level: "info",
      text: "No firmware on the node, and its data is kept: no backup needed.",
    });
  });

  it("Start fresh still requires a backup or the new-node option", async () => {
    const r = await rig();
    r.fb.appArea.fill(0xff);
    const e = await failure(
      flash(
        r.driver(),
        { image: r.images.app, role: "companion", keepData: false },
        r.session,
        r.ctx().ctx,
      ),
    );
    expect(e.code).toBe("E_NO_BACKUP");
  });

  it("skipBackup installs after one confirm that says what is at risk", async () => {
    const r = await rig();
    r.fb.appArea.fill(0xff);
    const t = r.ctx();
    await flash(
      r.driver(),
      { image: r.images.app, role: "companion", keepData: true, skipBackup: true },
      r.session,
      t.ctx,
    );
    expect(r.confirms.map((c) => c.title)).toEqual(["Install firmware"]);
    expect(r.bodies[0]).toContain("This node has no firmware, so there's nothing to back up.");
    expect(startsWith(r.fb.appArea, r.appBin)).toBe(true);
    expect(r.session.backups).toEqual([]);
  });

  it("a failed install with no app put back says so once, without claiming the app was put back", async () => {
    const r = await rig();
    r.fb.appArea.fill(0xff);
    r.fb.dfuSilentAfterData = 2;
    const t = r.ctx();
    const e = await failure(
      flash(
        r.driver(),
        { image: r.images.app, role: "companion", keepData: true, skipBackup: true },
        r.session,
        t.ctx,
      ),
    );
    expect(e.code).toBe("E_INTERRUPTED");
    expect(e.message).toContain(
      "The install was interrupted and the board is waiting in its bootloader with no app. Run Install again.",
    );
    expect(e.message).not.toContain("put back.");
    expect(e.message).not.toContain("partly erased");
    // The thrown error is reported once by the caller; the run does not log it as well.
    expect(t.logs.filter((l) => l.level === "error")).toEqual([]);
  });
});
