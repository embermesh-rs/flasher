// nRF52840 safety properties of the operations, on the simulated board with the real driver and
// em-web: a Stop or a failure once maint runs puts the app back; a backup found by app.bin only
// authorises writes once maint shows it is this node's; a board swapped while connected is read
// again; the OTAFIX updater goes as a bootloader image; unsaved backups stay in the tab.
import { describe, expect, it, vi } from "vitest";
import { useFastClock } from "../fast-clock";
import { localImage } from "../../src/catalog/manifest";
import type { RunCtx } from "../../src/drivers/types";
import { DeviceError } from "../../src/drivers/types";
import { backup } from "../../src/ops/backup";
import { OpError, addBackup } from "../../src/ops/common";
import { erase } from "../../src/ops/erase";
import { flash } from "../../src/ops/flash";
import { otafixUpdate, type OtafixRequestNrf } from "../../src/ops/otafix";
import { restore } from "../../src/ops/restore";
import { makeBackup } from "../../src/ops/session";
import { currentUf2 } from "../drivers/nrf52/fake-nrf";
import { NrfRig, startsWith } from "./nrf-rig";
import { PASS, journal, useOps } from "./setup";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

useOps();
useFastClock();

async function rig(): Promise<NrfRig> {
  const r = new NrfRig();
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

const writes = (r: NrfRig): number => r.fb.requests.filter((q) => q.cmd === 3).length;

function appRunsAgain(r: NrfRig, original: Uint8Array): void {
  expect(r.fb.now).toBe("app");
  expect(r.fb.runsMaint()).toBe(false);
  expect(startsWith(r.fb.appArea, original.subarray(0, 50_000))).toBe(true);
}

/** A context that is aborted once `when` says so (checked on every progress report). */
function abortWhen(
  r: NrfRig,
  when: (p: { step: string; done: number; total: number }) => boolean,
): { ctx: RunCtx; logs: { level: string; text: string }[] } {
  const ac = new AbortController();
  const t = r.ctx(ac.signal);
  return {
    ctx: {
      ...t.ctx,
      progress: (p) => {
        t.ctx.progress(p);
        if (when(p)) ac.abort();
      },
    },
    logs: t.logs,
  };
}

const B_ID = Uint8Array.of(0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54, 0x32, 0x10);

describe("R1: Stop during a maint read", () => {
  it("puts the app back although the run was aborted", async () => {
    const r = await rig();
    const app = r.fb.appArea.slice();
    const t = abortWhen(r, (p) => p.step.startsWith("Reading") && p.done > 0);
    const e = await failure(
      backup(r.driver(), { passphrase: PASS, save: () => Promise.resolve() }, r.session, t.ctx),
    );
    expect(["ABORTED", "E_ABORTED"]).toContain(e.code);
    expect(r.dfuNames()).toEqual(["maint", "app"]);
    appRunsAgain(r, app);
    expect(r.session.backups).toEqual([]);
  });
});

describe("S1: a backup of node A does not authorise writes on node B", () => {
  async function backedUpThenSwapped(): Promise<{ r: NrfRig; app: Uint8Array }> {
    const r = await rig();
    await r.backup(r.driver());
    // Board B: same board and release (same app.bin), another chip.
    r.fb.deviceId = B_ID;
    r.fb.dfus = [];
    r.fb.requests = [];
    return { r, app: r.fb.appArea.slice() };
  }

  it("keepData UF2 (DFU only): maint INFO refuses B before the install, the app goes back", async () => {
    const { r, app } = await backedUpThenSwapped();
    const uf2 = currentUf2(
      Uint8Array.from({ length: 8192 }, (_, i) => (i * 3 + 1) & 0xff),
      r.fb.board.app.addr,
    );
    const d = r.driver();
    const e = await failure(
      flash(
        d,
        { image: localImage("x.uf2", uf2, true), role: null, keepData: true },
        r.session,
        r.ctx().ctx,
      ),
    );
    expect(e.code).toBe("E_NO_BACKUP");
    expect(r.fb.requests.map((q) => q.cmd)).toEqual([1, 4, 4, 5]); // INFO, then back to the bootloader
    expect(r.dfuNames()).toEqual(["maint", "app"]); // no UF2 app: the original went back
    appRunsAgain(r, app);
    expect(d.deviceId).toBeNull();
  });

  it("Start fresh: nothing is erased on B", async () => {
    const { r, app } = await backedUpThenSwapped();
    const before = r.regions();
    const e = await failure(
      flash(
        r.driver(),
        { image: r.images.app, role: "companion", keepData: false },
        r.session,
        r.ctx().ctx,
      ),
    );
    expect(e.code).toBe("E_NO_BACKUP");
    expect(writes(r)).toBe(0);
    expect(r.regions()).toEqual(before);
    appRunsAgain(r, app);
  });

  it("with backups of A and B sharing one app, picks the backup of the node maint reports", async () => {
    const r = await rig();
    const original = r.fb.appArea.slice();
    await r.backup(r.driver()); // A
    r.fb.deviceId = B_ID;
    await r.backup(r.driver()); // B, newest; same app.bin
    expect(r.session.backups.map((b) => b.deviceId)).toEqual([
      "0123456789ABCDEF",
      "FEDCBA9876543210",
    ]);
    // A is plugged back in: the newest app match is B's, but maint reports A.
    r.fb.deviceId = Uint8Array.from(Buffer.from("0123456789ABCDEF", "hex"));
    r.fb.dfus = [];
    const d = r.driver();
    await flash(
      d,
      { image: r.images.app, role: "companion", keepData: false },
      r.session,
      r.ctx().ctx,
    );
    expect(d.deviceId).toBe("0123456789ABCDEF");
    expect(r.dfuNames()).toEqual(["maint", "release-app"]);

    // A third node C with the same app as A and B has no backup: refused, app back, nothing erased.
    r.fb.appArea.fill(0xff);
    r.fb.appArea.set(original, 0);
    r.fb.deviceId = Uint8Array.of(3, 3, 3, 3, 3, 3, 3, 3);
    r.fb.requests = [];
    const e = await failure(
      flash(
        r.driver(),
        { image: r.images.app, role: "companion", keepData: false },
        r.session,
        r.ctx().ctx,
      ),
    );
    expect(e.code).toBe("E_NO_BACKUP");
    expect(r.fb.requests.map((q) => q.cmd)).toEqual([1, 4, 4, 5]); // maint was asked, nothing written
    appRunsAgain(r, original);
  });

  it("the same node is accepted once maint confirms its id", async () => {
    const r = await rig();
    await r.backup(r.driver());
    r.fb.dfus = [];
    const d = r.driver();
    await flash(
      d,
      { image: r.images.app, role: "companion", keepData: false },
      r.session,
      r.ctx().ctx,
    );
    expect(d.deviceId).toBe("0123456789ABCDEF");
    expect(r.dfuNames()).toEqual(["maint", "release-app"]);
  });
});

describe("S2: a board swapped while connected is identified again", () => {
  it("re-reads the drive and does not carry A's device id to B", async () => {
    const r = await rig();
    const d = r.driver();
    await r.backup(d); // d now knows A's id
    expect(d.deviceId).toBe("0123456789ABCDEF");
    // B is plugged in on the same connection.
    r.fb.deviceId = B_ID;
    r.fb.appArea.fill(0x42, 0, 4096);
    r.fb.doubleTap();
    const drives = r.fb.drives;
    const e = await failure(
      flash(d, { image: r.images.app, role: "companion", keepData: false }, r.session, r.ctx().ctx),
    );
    expect(r.fb.drives).toBe(drives + 1);
    // B's app is not A's, so no backup matches it at all.
    expect(e.code).toBe("E_NO_BACKUP");
    expect(writes(r)).toBe(0);
    expect(d.deviceId).toBeNull();
  });
});

describe("S3: the OTAFIX updater goes over DFU as a bootloader image", () => {
  it("sends START with mode 2 and sizes (0, bl, 0); every app with mode 4", async () => {
    const r = await rig();
    await otafixUpdate(
      r.driver(),
      {
        updater: r.images.updater,
        wipe: r.images.wipe,
        install: r.images.app,
        after: "restore",
        passphrase: null,
        save: () => Promise.resolve(),
      } satisfies OtafixRequestNrf,
      r.session,
      r.ctx().ctx,
    );
    const up = r.fb.dfus[1];
    expect(r.dfuNames()[1]).toBe("updater");
    expect(up?.mode).toBe(2);
    expect(up?.sizes).toEqual([0, r.updaterBin.length, 0]);
    for (const [i, x] of r.fb.dfus.entries()) {
      if (i !== 1) expect([x.mode, x.sizes[0], x.sizes[1]]).toEqual([4, 0, 0]);
    }
  });

  it("refuses before the wipe when another board is picked after the update", async () => {
    const r = await rig();
    const before = r.regions();
    // At step 5 the user picks another board's drive and port (same bootloader version shown).
    const become = r.fb.become.bind(r.fb);
    r.fb.become = (p) => {
      if (r.updates > 0) r.fb.deviceId = B_ID;
      become(p);
    };
    const e = await failure(
      otafixUpdate(
        r.driver(),
        {
          updater: r.images.updater,
          wipe: r.images.wipe,
          install: r.images.app,
          after: "restore",
          passphrase: null,
          save: () => Promise.resolve(),
        },
        r.session,
        r.ctx().ctx,
      ),
    );
    expect(e.code).toBe("E_DEVICE_MISMATCH");
    expect(r.wipes).toBe(0);
    expect(r.dfuNames()).not.toContain("wipe");
    expect(writes(r)).toBe(0);
    expect(r.regions()).toEqual(before);
    expect(JSON.parse(journal() ?? "null")).toMatchObject({ op: "otafix", step: "check device" });
  });

  it("refuses an updater package that holds an application image", async () => {
    const r = await rig();
    const { verified } = await import("./verified");
    const { dfuZip } = await import("../drivers/nrf52/fake-nrf");
    const [bad] = await verified([
      {
        path: "tools/x_update-otafix.zip",
        bytes: dfuZip(r.updaterBin),
        kind: "otafix-dfu",
        board: r.fb.board.name,
        role: null,
        extra: { dfu: { sdReq: [0xb6] }, bootloader: r.images.updater.entry.bootloader },
      },
    ]);
    if (bad === undefined) throw new Error("no image");
    const e = await failure(
      otafixUpdate(
        r.driver(),
        {
          updater: bad,
          wipe: r.images.wipe,
          install: r.images.app,
          after: "restore",
          passphrase: null,
          save: () => Promise.resolve(),
        },
        r.session,
        r.ctx().ctx,
      ),
    );
    expect(e.code).toBe("E_BAD_IMAGE");
    expect(r.fb.dfus).toEqual([]);
  });
});

describe("S4: unsaved backups stay in the tab", () => {
  it("a second safety backup of the same node keeps the first, unsaved one", async () => {
    const r = await rig();
    const lfsBefore = r.fb.regions.get(2)?.slice();
    await erase(r.driver(), { files: ["lfs.bin"] }, r.session, r.ctx().ctx);
    await erase(r.driver(), { files: ["bond.bin"] }, r.session, r.ctx().ctx);
    expect(r.session.backups).toHaveLength(2);
    // The first one still holds /lfs as it was before anything was erased.
    expect(r.session.backups[0]?.files.get("lfs.bin")).toEqual(lfsBefore);
  });

  it("a saved backup is replaced (and zeroed) by a newer one", () => {
    const s = { backups: [] as ReturnType<typeof makeBackup>[], current: () => null };
    const old = makeBackup("b", "A", new Map([["lfs.bin", Uint8Array.of(7)]]));
    old.savedSha256 = "0".repeat(64);
    addBackup(s, old);
    const next = makeBackup("b", "A", new Map());
    addBackup(s, next);
    expect(s.backups).toEqual([next]);
    expect(old.files.get("lfs.bin")).toEqual(Uint8Array.of(0));
  });

  it("OTAFIX Start fresh refuses to run without saving the backup", async () => {
    const r = await rig();
    const e = await failure(
      otafixUpdate(
        r.driver(),
        { updater: r.images.updater, wipe: r.images.wipe, install: r.images.app, after: "fresh" },
        r.session,
        r.ctx().ctx,
      ),
    );
    expect(e.code).toBe("E_BAD_REQUEST");
    expect(r.fb.dfus).toEqual([]);
    expect(r.fb.touches).toBe(0);
  });
});

describe("R2: after maint starts writing", () => {
  // A node with a complete app counts as one with complete data (docs/using.md, "Unverified data").
  it("erase: a Stop part way puts no app back over half the data, and says how to finish", async () => {
    const r = await rig();
    const t = abortWhen(r, (p) => p.step === "Erasing lfs.bin" && p.done >= 1);
    const e = await failure(erase(r.driver(), { files: ["lfs.bin"] }, r.session, t.ctx));
    expect(e.code).toBe("E_ABORTED");
    expect(e.message).toBe(
      "Stopped at your request. The data on the node is only partly written or erased. With its app the node would look complete, so the app was not put back. The board is waiting in the maint tool. Run Erase again to finish, or use Restore with your backup file. The backup in this tab holds what was there: keep the tab open. If you reload the page or connect again first, Erase does not put the app back: use Install after it.",
    );
    expect(writes(r)).toBeGreaterThan(0);
    expect(r.fb.runsMaint()).toBe(true);
    expect(r.dfuNames()).toEqual(["maint"]);
  });

  it("erase: run again in the same tab, it finishes and the app goes back", async () => {
    const r = await rig();
    const app = r.fb.appArea.slice();
    const d = r.driver();
    const t = abortWhen(r, (p) => p.step === "Erasing lfs.bin" && p.done >= 1);
    await failure(erase(d, { files: ["lfs.bin"] }, r.session, t.ctx));
    await erase(d, { files: ["lfs.bin"] }, r.session, r.ctx().ctx);
    expect(
      r
        .regions()
        .get(2)
        ?.every((x) => x === 0xff),
    ).toBe(true);
    appRunsAgain(r, app);
  });

  it("flash Start fresh: a failed erase puts no app back over half the data", async () => {
    const r = await rig();
    const d = r.driver();
    await r.backup(d);
    r.fb.dfus = [];
    r.fb.loseWrites = 1000; // every WRITE_SECTOR is lost
    const e = await failure(
      flash(d, { image: r.images.app, role: "companion", keepData: false }, r.session, r.ctx().ctx),
    );
    expect(e.code).toBe("E_INTERRUPTED");
    expect(e.message).toContain("so the app was not put back");
    expect(e.message).toContain("Run Install again to finish, or use Restore");
    expect(e.message).toContain("Your session backup has what was there.");
    expect(r.fb.runsMaint()).toBe(true);
    // Nor by anything that runs next in this tab.
    r.fb.loseWrites = 0;
    await r.backup(d);
    expect(r.dfuNames()).toEqual(["maint"]);
  });

  it("flash Start fresh without a backup: says that there is none, and what still helps", async () => {
    const r = await rig();
    r.fb.loseWrites = 1000;
    const fresh = { image: r.images.app, role: null, keepData: false, skipBackup: true };
    const e = await failure(flash(r.driver(), fresh, r.session, r.ctx().ctx));
    expect(e.code).toBe("E_INTERRUPTED");
    expect(e.message).toContain(
      "The board is waiting in the maint tool. Run Install again to finish. This run made no backup. If you have a backup file of this node, you can use Restore with it instead.",
    );
    expect(e.message).not.toContain("session backup");
  });

  it("restore: a Stop before the first data write puts the app back, nothing written", async () => {
    const r = await rig();
    const archive = await r.backup(r.driver());
    r.fb.regions.get(2)?.fill(0x11, 0, 8192);
    const app = r.fb.appArea.slice();
    r.fb.requests = [];
    const t = abortWhen(r, (p) => p.step.endsWith("(comparing)") && p.done > 0);
    const e = await failure(
      restore(
        r.driver(),
        { archive, passphrase: PASS, mode: "data-only", app: "keep", cloneIdentity: false },
        r.session,
        t.ctx,
      ),
    );
    expect(e.code).toBe("E_ABORTED");
    expect(e.message).toContain("Nothing in the data was changed");
    expect(writes(r)).toBe(0);
    appRunsAgain(r, app);
  });

  it("restore: a Stop after a partial data write stays in maint with the finish-restore advice", async () => {
    const r = await rig();
    const archive = await r.backup(r.driver());
    r.fb.regions.get(1)?.fill(0x11, 0, 8192);
    r.fb.regions.get(2)?.fill(0x11, 0, 8192);
    const t = abortWhen(r, (p) => p.step === "Writing bond.bin" && p.done >= 1);
    const e = await failure(
      restore(
        r.driver(),
        { archive, passphrase: PASS, mode: "data-only", app: "keep", cloneIdentity: false },
        r.session,
        t.ctx,
      ),
    );
    expect(e).toBeInstanceOf(DeviceError);
    expect((e as DeviceError).state).toBe("in-maint");
    expect(e.message).toContain("finish the restore, or use Install.");
    expect(t.logs.some((l) => l.text.includes("so none was put back"))).toBe(true);
    expect(r.fb.now).toBe("maint");
    expect(JSON.parse(journal() ?? "null")).toMatchObject({ op: "restore", step: "write" });
  });
});

describe("R8: the put-back after a saved backup", () => {
  it("warns instead of failing the backup when the app cannot be put back", async () => {
    const r = await rig();
    const d = r.driver();
    const reset = d.reset.bind(d);
    let calls = 0;
    d.reset = (ctx) => {
      calls++;
      return calls === 1 ? Promise.reject(new Error("port gone")) : reset(ctx);
    };
    const t = r.ctx();
    const saved: string[] = [];
    const b = await backup(
      d,
      {
        passphrase: PASS,
        save: (n) => {
          saved.push(n);
          return Promise.resolve();
        },
      },
      r.session,
      t.ctx,
    );
    expect(saved).toHaveLength(1);
    expect(b.savedSha256).not.toBeNull();
    expect(calls).toBe(1); // once: no second put-back on top
    expect(t.logs.some((l) => l.level === "warn" && l.text.includes("could not be put back"))).toBe(
      true,
    );
  });
});
