// An install that takes and saves its own backup (`FlashRequest.backupFirst`): one confirm, and
// nothing written before the backup is read and saved. On each chip.
import { describe, expect, it, vi } from "vitest";
import { useFastClock } from "../fast-clock";
import { parseBackup } from "../../src/backup/archive";
import { argon2idRaw } from "../../src/backup/kdf-core";
import { localImage } from "../../src/catalog/manifest";
import { Nrf54 } from "../../src/drivers/nrf54/driver";
import { DeviceError, type RunCtx } from "../../src/drivers/types";
import { opsDeps } from "../../src/ops/deps";
import { backup } from "../../src/ops/backup";
import { flash } from "../../src/ops/flash";
import { otafixFinish, otafixUpdate, type OtafixRequestNrf } from "../../src/ops/otafix";
import { newSession } from "../../src/ops/session";
import type { BackupFirst, FlashRequest, ImageSource } from "../../src/ops/types";
import { boards } from "../../src/wasm/em";
import { currentUf2 } from "../drivers/nrf52/fake-nrf";
import { emImage } from "../drivers/nrf52/images";
import { FakeProbe, FakeTarget } from "../drivers/nrf54/fake-dap";
import { hexOf, pattern } from "../drivers/nrf54/helpers";
import { BOARD, BONDS, LFS, appImage } from "./esp-image";
import { foreignMerged } from "./esp-image-foreign";
import { FakeEsp, MAC, board as boardInfo, makeCtx } from "./fake-driver";
import { NrfRig, startsWith } from "./nrf-rig";
import { PASS, foreignFlash, journal, oursFlash, useOps } from "./setup";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

useOps();
useFastClock();

const local = (bytes: Uint8Array, name = "other.bin"): ImageSource => localImage(name, bytes, true);
/** Whole images: `toEqual` takes seconds on 8 MB. */
const same = (a: Uint8Array | undefined, b: Uint8Array): boolean =>
  a !== undefined && Buffer.compare(a, b) === 0;
const blank = (b: Uint8Array | undefined): boolean => b?.every((x) => x === 0xff) ?? false;

/** A save callback that keeps what it was given; `onSave` runs first and may reject. */
function saver(onSave: () => Promise<void> | void = () => undefined): BackupFirst & {
  files: { name: string; copy: Uint8Array; given: Uint8Array }[];
} {
  const files: { name: string; copy: Uint8Array; given: Uint8Array }[] = [];
  return {
    files,
    passphrase: PASS,
    save: async (name: string, bytes: Uint8Array): Promise<void> => {
      files.push({ name, copy: bytes.slice(), given: bytes });
      await onSave();
    },
  };
}
const closed = (): Promise<void> => Promise.reject(new DOMException("closed", "AbortError"));

/** `ctx` stopped by `ac` once a progress report starts with `step` (and has done something). */
function stopAt(ctx: RunCtx, ac: AbortController, step: string): RunCtx {
  return {
    ...ctx,
    progress: (p) => {
      ctx.progress(p);
      if (p.step.startsWith(step) && p.done > 0) ac.abort();
    },
  };
}

const TOOL_TEXT =
  "A small tool runs in place of the app while the page reads the node. Your data is not changed, and the new firmware is not installed, until the file is saved. Keep it plugged in.";

function expectOneFullConfirm(titles: string[], body: string, erase: boolean, nrf = false): void {
  expect(titles).toEqual(["Install firmware"]);
  expect(body).toContain("Install an unverified file: ");
  expect(body).toContain("is not from a signed release");
  expect(body).toContain("Board not confirmed: ");
  expect(body).toContain("Back up first: ");
  // Reading an nRF52840 sends a tool over its app, so there the plain promise would be untrue.
  const untouched = "Nothing is written to the node before that file is saved.";
  expect(body.includes(untouched)).toBe(!nrf);
  expect(body.includes(TOOL_TEXT)).toBe(nrf);
  expect(body.includes("Erase contacts and identity: ")).toBe(erase);
}

describe("backupFirst on ESP32-S3", () => {
  const full = (first?: BackupFirst): FlashRequest => ({
    image: local(foreignMerged()),
    role: null,
    keepData: false,
    ...(first === undefined ? {} : { backupFirst: first }),
  });

  it("full image: one confirm, the backup saved before any write, the data windows blanked", async () => {
    const d = oursFlash();
    const before = d.flash.slice();
    const s = newSession();
    const t = makeCtx();
    const wroteAtSave: boolean[] = [];
    const first = saver(() => {
      wroteAtSave.push(d.wrote());
    });
    await flash(d, full(first), s, t.ctx);

    expect(d.calls).toEqual(["identify", "read", "read", "install", "writeData", "reset"]);
    expect(wroteAtSave).toEqual([false]);
    const body = t.ui.asked[0]?.body ?? "";
    expectOneFullConfirm(t.ui.titles(), body, true);
    expect(body).toContain("Replace the bootloader: ");
    // em-web's warnings, word for word.
    const { warnings } = opsDeps().em.checkForeign(BOARD, foreignMerged());
    expect(warnings.length).toBeGreaterThan(0);
    for (const w of warnings) expect(body).toContain(w.detail);
    expect(body).not.toContain("UNVERIFIED");

    expect(blank(d.flash.slice(BONDS.addr, BONDS.addr + BONDS.len))).toBe(true);
    expect(blank(d.flash.slice(LFS.addr, LFS.addr + LFS.len))).toBe(true);
    const b = s.current(BOARD, MAC);
    expect(same(b?.files.get("full.bin"), before)).toBe(true);
    expect(b?.savedSha256).toMatch(/^[0-9a-f]{64}$/);
    // The file is sealed, opens with the passphrase, and the buffer handed out is wiped after.
    const file = first.files[0];
    if (file === undefined) throw new Error("nothing saved");
    expect(file.name).toMatch(/\.embackup$/);
    expect(file.given.every((x) => x === 0)).toBe(true);
    const back = await parseBackup(opsDeps().em, BOARD, file.copy, PASS, { kdf: argon2idRaw });
    expect(same(back.files.get("full.bin"), before)).toBe(true);
    expect(journal()).toBeNull();
  });

  /** A node with a partition table of its own, and data where EmberMesh has its windows. */
  function otherNode(): FakeEsp {
    const d = new FakeEsp(foreignMerged(0x44));
    d.flash.fill(0xa1, BONDS.addr, BONDS.addr + BONDS.len);
    d.flash.fill(0xa2, LFS.addr, LFS.addr + LFS.len);
    return d;
  }
  const APP = appImage(0x77);
  const appOnly = { image: local(APP), role: null, keepData: true };

  it("app only, keeping data: writes the app slot and otadata, and nothing else", async () => {
    const d = otherNode();
    const want = d.flash.slice();
    want.set(APP, 0x10000);
    want.fill(0xff, 0xe000, 0x10000);
    const t = makeCtx();
    await flash(d, { ...appOnly, backupFirst: saver() }, newSession(), t.ctx);
    expect(d.calls).toEqual(["identify", "read", "read", "install", "reset"]);
    expect(same(d.flash, want)).toBe(true);
    expectOneFullConfirm(t.ui.titles(), t.ui.asked[0]?.body ?? "", false);
  });

  it("without backupFirst, each install still needs a session backup", async () => {
    for (const [d, r] of [
      [otherNode(), appOnly],
      [oursFlash(), full()],
      [foreignFlash(), full()],
    ] as const) {
      const t = makeCtx();
      await expect(flash(d, r, newSession(), t.ctx)).rejects.toMatchObject({ code: "E_NO_BACKUP" });
      expect(d.calls).toEqual(["identify"]);
      expect(t.ui.titles()).toEqual([]);
    }
  });

  it("goes by the newest backup in the tab only when that very one is accepted", async () => {
    const d = oursFlash();
    const s = newSession();
    await backup(
      d,
      { passphrase: PASS, save: () => Promise.resolve("a.embackup") },
      s,
      makeCtx().ctx,
    );
    const newest = s.current(BOARD, MAC);
    expect(newest?.savedName).toBe("a.embackup");
    const before = d.flash.slice();
    const asked: unknown[] = [];
    const t = makeCtx();
    const answer = (yes: boolean) => ({
      ...full(),
      accepts: (b: unknown) => {
        asked.push(b);
        return yes;
      },
    });
    await expect(flash(d, answer(false), s, t.ctx)).rejects.toMatchObject({ code: "E_NO_BACKUP" });
    expect(asked).toEqual([newest]);
    expect(t.ui.titles()).toEqual([]);
    expect(same(d.flash, before)).toBe(true);
    await flash(d, answer(true), s, makeCtx().ctx);
    expect(same(d.flash, before)).toBe(false);
  });

  it("refuses a bad file before anything is read or asked", async () => {
    for (const [bytes, keepData, code] of [
      [new Uint8Array(4096).fill(7), false, "E_REFUSED"],
      [foreignMerged(), true, "E_PLAN_OVERWRITES_DATA"],
    ] as const) {
      const d = oursFlash();
      const t = makeCtx();
      const first = saver();
      await expect(
        flash(
          d,
          { image: local(bytes), role: null, keepData, backupFirst: first },
          newSession(),
          t.ctx,
        ),
      ).rejects.toMatchObject({ code });
      expect(d.reads).toBe(0);
      expect(t.ui.titles()).toEqual([]);
      expect(first.files).toEqual([]);
    }
  });

  it("refuses a request without a usable passphrase, or with skipBackup, before the node is touched", async () => {
    for (const over of [
      { backupFirst: { ...saver(), passphrase: "" } },
      { backupFirst: { ...saver(), passphrase: "too short" } },
      // An untyped caller: null would mean a plaintext backup.
      { backupFirst: { ...saver(), passphrase: null as never } },
      { backupFirst: saver(), skipBackup: true },
    ]) {
      const d = oursFlash();
      const t = makeCtx();
      await expect(flash(d, { ...full(), ...over }, newSession(), t.ctx)).rejects.toMatchObject({
        code: "E_BAD_REQUEST",
      });
      expect(d.calls).toEqual([]);
      expect(t.ui.titles()).toEqual([]);
    }
  });

  it("writes nothing when the confirm is declined, the read differs or the save fails", async () => {
    const cases: [(d: FakeEsp, t: ReturnType<typeof makeCtx>) => BackupFirst, object, number][] = [
      [(_d, t) => ((t.ui.decline = ["Install"]), saver()), { code: "E_CANCELLED" }, 0],
      [(d) => ((d.corruptReadNumber = 2), saver()), { code: "E_UNSTABLE_READ" }, 0],
      [() => saver(closed), { name: "AbortError" }, 1],
    ];
    for (const [setUp, error, kept] of cases) {
      const d = oursFlash();
      const before = d.flash.slice();
      const t = makeCtx();
      const s = newSession();
      const first = setUp(d, t);
      await expect(flash(d, full(first), s, t.ctx)).rejects.toMatchObject(error);
      expect(d.wrote()).toBe(false);
      expect(same(d.flash, before)).toBe(true);
      expect(s.backups).toHaveLength(kept);
      expect(s.backups.every((b) => b.savedSha256 === null)).toBe(true);
      expect(journal()).toBeNull();
    }
  });

  it("wipes the sealed bytes when the save fails, and says that the node waits", async () => {
    const d = oursFlash();
    const t = makeCtx();
    const first = saver(closed);
    await expect(flash(d, full(first), newSession(), t.ctx)).rejects.toThrow();
    expect(first.files[0]?.given.every((x) => x === 0)).toBe(true);
    // As after Back up: not restarted, so its data stays as backed up.
    expect(d.calls).not.toContain("reset");
    expect(t.logs.at(-1)?.text).toContain("Disconnect to start it");
  });

  it("behind a USB-UART bridge, starts the app after a save that was closed", async () => {
    for (const how of ["closed", "stopped once saved"]) {
      const d = new FakeEsp(oursFlash().flash, { ...boardInfo(), usb: "uart-bridge" });
      let started = 0;
      const t = makeCtx();
      const first = saver(() => {
        if (how === "closed") return closed();
        t.ac.abort();
      });
      const driver = Object.assign(d, {
        startApp: () => {
          started++;
          return Promise.resolve();
        },
      });
      await expect(flash(driver, full(first), newSession(), t.ctx), how).rejects.toThrow();
      expect(d.wrote()).toBe(false);
      // A saved backup serves the next try only while the node does not run.
      expect(started).toBe(how === "closed" ? 1 : 0);
      expect(t.logs.at(-1)?.text).toContain(
        how === "closed"
          ? "does not start its firmware by itself, press RST"
          : "Disconnect to start",
      );
    }
  });

  it("says that the node's keys go only where it runs EmberMesh", async () => {
    for (const [d, ember] of [
      [oursFlash(), true],
      [foreignFlash(), false],
    ] as const) {
      const t = makeCtx();
      await flash(d, full(saver()), newSession(), t.ctx);
      const body = t.ui.asked[0]?.body ?? "";
      expect(body.includes("erases the node's keys and contacts")).toBe(ember);
      expect(body.includes("other firmware saved elsewhere may stay in the flash")).toBe(!ember);
    }
  });

  it("a Stop during the reads or the save writes nothing", async () => {
    for (const during of ["read", "save"]) {
      const d = oursFlash();
      const t = makeCtx();
      const read = d.read.bind(d);
      if (during === "read") {
        d.read = (f) => {
          t.ac.abort();
          return read(f);
        };
      }
      const first = saver(() => {
        if (during === "save") t.ac.abort();
      });
      await expect(flash(d, full(first), newSession(), t.ctx), during).rejects.toMatchObject({
        code: "E_ABORTED",
      });
      expect(first.files).toHaveLength(during === "save" ? 1 : 0);
      expect(d.wrote()).toBe(false);
      expect(journal()).toBeNull();
    }
  });

  it("app only: after a write that broke off, the backup in the tab serves the next try", async () => {
    const d = otherNode();
    const s = newSession();
    const install = d.install.bind(d);
    d.install = () => {
      d.flash.fill(0, 0x10000, 0x10100); // part of the app
      return Promise.reject(new DeviceError("SERIAL_LOST", "interrupted", "Install: gone."));
    };
    await expect(
      flash(d, { ...appOnly, backupFirst: saver() }, s, makeCtx().ctx),
    ).rejects.toMatchObject({ code: "SERIAL_LOST" });
    expect(JSON.parse(journal() ?? "{}")).toMatchObject({ op: "flash", step: "install" });
    d.install = install;
    await flash(d, appOnly, s, makeCtx().ctx);
    expect(d.flash.slice(0x10000, 0x10000 + APP.length)).toEqual(APP);
    expect(journal()).toBeNull();
  });

  it("full image: the same, as long as the new partition table is not on yet", async () => {
    const d = oursFlash();
    const s = newSession();
    d.failOn = {
      method: "install",
      error: new DeviceError("SERIAL_LOST", "interrupted", "Install: gone."),
    };
    await expect(flash(d, full(saver()), s, makeCtx().ctx)).rejects.toMatchObject({
      code: "SERIAL_LOST",
    });
    await flash(d, full(), s, makeCtx().ctx);
    expect(blank(d.flash.slice(LFS.addr, LFS.addr + LFS.len))).toBe(true);
  });

  it("full image: once the new table is on, the old backup is refused and a new one is needed", async () => {
    const d = oursFlash();
    const s = newSession();
    // The image is on; blanking the data windows fails.
    d.failOn = {
      method: "writeData",
      error: new DeviceError("SERIAL_LOST", "interrupted", "Write: gone."),
    };
    await expect(flash(d, full(saver()), s, makeCtx().ctx)).rejects.toMatchObject({
      code: "SERIAL_LOST",
    });
    await expect(flash(d, full(), s, makeCtx().ctx)).rejects.toMatchObject({
      code: "E_NO_BACKUP",
    });
    await flash(d, full(saver()), s, makeCtx().ctx);
    expect(d.calls.at(-1)).toBe("reset");
  });
});

describe("backupFirst on nRF52840", () => {
  async function rig(): Promise<NrfRig> {
    const r = new NrfRig();
    await r.sign();
    return r;
  }
  const appBytes = (r: NrfRig): Uint8Array => emImage(r.fb.board.app.addr, 8192, 3);
  const uf2 = (r: NrfRig, base = r.fb.board.app.addr): ImageSource =>
    local(currentUf2(appBytes(r), base), "other.uf2");
  const writes = (r: NrfRig): number => r.fb.requests.filter((q) => q.cmd === 3).length;
  const fresh = (r: NrfRig, first?: BackupFirst): FlashRequest => ({
    image: uf2(r),
    role: null,
    keepData: false,
    ...(first === undefined ? {} : { backupFirst: first }),
  });
  function appBack(r: NrfRig, original: Uint8Array): void {
    expect(r.fb.now).toBe("app");
    expect(r.fb.runsMaint()).toBe(false);
    expect(startsWith(r.fb.appArea, original.subarray(0, 50_000))).toBe(true);
  }

  it("keeps the bootloader: one confirm, backup saved, then data erased and the app sent", async () => {
    const r = await rig();
    const before = r.regions();
    const info = r.fb.infoText;
    const atSave: [number, string[]][] = [];
    const first = saver(() => {
      atSave.push([writes(r), r.dfuNames()]);
    });
    await flash(r.driver(), fresh(r, first), r.session, r.ctx().ctx);
    expectOneFullConfirm(
      r.confirms.map((c) => c.title),
      r.bodies[0] ?? "",
      true,
      true,
    );
    expect(r.bodies[0]).toContain("may erase, reformat or misread the data");
    expect(r.bodies[0]).not.toContain("UNVERIFIED");
    // Only the maint tool had run when the file was saved.
    expect(atSave).toEqual([[0, ["maint"]]]);
    expect(r.dfuNames()).toEqual(["maint", "app"]);
    for (const reg of r.fb.regions.values()) expect(blank(reg)).toBe(true);
    expect(startsWith(r.fb.appArea, appBytes(r))).toBe(true);
    expect(r.fb.infoText).toBe(info);
    expect(r.session.backups[0]?.files.get("lfs.bin")).toEqual(before.get(2));
    expect(first.files[0]?.name).toMatch(/^rak3401-1w-.*\.embackup$/);
    expect(journal()).toBeNull();
  });

  it("names and announces an unverified backup", async () => {
    const r = await rig();
    r.fb.appArea.fill(0xff); // no app: nothing proves that the data is complete
    r.fb.doubleTap();
    r.fb.serial.granted.add(r.fb.bootPort);
    const t = r.ctx();
    const first = saver();
    await flash(r.driver(), fresh(r, first), r.session, t.ctx);
    // The first question is identify's own: the board was found in its bootloader.
    expect(r.confirms.map((c) => c.title)).toEqual([
      "Is the board in its bootloader?",
      "Install firmware",
    ]);
    expect(r.bodies[1]).toContain("The backup will be UNVERIFIED");
    expect(r.bodies[1]).toContain("The node has no app.");
    expect(r.bodies[1]).toContain("The backup saved first is UNVERIFIED");
    expect(first.files[0]?.name).toMatch(/^UNVERIFIED-/);
    expect(t.logs.some((l) => l.level === "warn" && l.text.includes("is UNVERIFIED"))).toBe(true);
    expect(r.session.backups[0]?.unverified).toBe("blank");
    expect(startsWith(r.fb.appArea, appBytes(r))).toBe(true);
  });

  it("refuses to keep data, before the node is touched", async () => {
    const r = await rig();
    await expect(
      flash(r.driver(), { ...fresh(r, saver()), keepData: true }, r.session, r.ctx().ctx),
    ).rejects.toMatchObject({ code: "E_BAD_REQUEST" });
    expect(r.fb.touches).toBe(0);
    expect(r.confirms).toEqual([]);
  });

  it("refuses a bad file before the maint tool runs, and needs a backup without backupFirst", async () => {
    for (const code of ["E_REFUSED", "E_NO_BACKUP"]) {
      const r = await rig();
      const req =
        code === "E_REFUSED" ? { ...fresh(r, saver()), image: uf2(r, 0x27000) } : fresh(r);
      await expect(flash(r.driver(), req, r.session, r.ctx().ctx)).rejects.toMatchObject({ code });
      expect(r.fb.dfus).toEqual([]);
      expect(r.fb.requests).toEqual([]);
      expect(r.confirms).toEqual([]);
    }
  });

  it("a save that is closed, or a Stop during the reads or the save, puts the app back", async () => {
    for (const how of ["closed", "stop reading", "stop saving"]) {
      const r = await rig();
      const app = r.fb.appArea.slice();
      const before = r.regions();
      const ac = new AbortController();
      const base = r.ctx(ac.signal).ctx;
      const ctx = how === "stop reading" ? stopAt(base, ac, "Reading") : base;
      const first = saver(() => {
        if (how === "closed") return closed();
        ac.abort();
      });
      await expect(flash(r.driver(), fresh(r, first), r.session, ctx), how).rejects.toThrow();
      expect(writes(r)).toBe(0);
      expect(r.regions()).toEqual(before);
      expect(r.dfuNames()).toEqual(["maint", "app"]);
      appBack(r, app);
      expect(journal()).toBeNull();
    }
  });

  it("asks again about the backup that the device id leads to, before it erases", async () => {
    const r = await rig();
    const app = r.fb.appArea.slice();
    const before = r.regions();
    await flash(r.driver(), fresh(r, saver(closed)), r.session, r.ctx().ctx).catch(() => undefined);
    const mine = r.session.backups[0];
    if (mine === undefined) throw new Error("no backup");
    // The newest with the same app is another node's.
    const other = { ...mine, deviceId: "0011223344556677", savedSha256: "00" };
    r.session.backups.push(other);
    const asked: unknown[] = [];
    const accepts = (b: unknown): boolean => {
      asked.push(b);
      return b === other;
    };
    const run = flash(r.driver(), { ...fresh(r), accepts }, r.session, r.ctx().ctx);
    await expect(run).rejects.toMatchObject({ code: "E_NO_BACKUP" });
    expect(asked).toHaveLength(2);
    expect(asked[1] === mine).toBe(true);
    expect(r.regions()).toEqual(before);
    appBack(r, app);
  });

  it("after a Stop during the erase, the backup in the tab serves the next try", async () => {
    const r = await rig();
    const before = r.regions();
    const d = r.driver();
    const ac = new AbortController();
    const ctx = stopAt(r.ctx(ac.signal).ctx, ac, "Erasing lfs.bin");
    await expect(flash(d, fresh(r, saver()), r.session, ctx)).rejects.toMatchObject({
      code: "E_ABORTED",
    });
    expect(writes(r)).toBeGreaterThan(0);
    // No app over half the data.
    expect(r.fb.runsMaint()).toBe(true);
    await flash(d, fresh(r), r.session, r.ctx().ctx);
    expect(startsWith(r.fb.appArea, appBytes(r))).toBe(true);
    for (const reg of r.fb.regions.values()) expect(blank(reg)).toBe(true);
    expect(r.session.backups[0]?.files.get("lfs.bin")).toEqual(before.get(2));
  });

  it("on a new connection after that, a new backup is needed; it does not replace the good one", async () => {
    const r = await rig();
    const before = r.regions();
    const ac = new AbortController();
    const ctx = stopAt(r.ctx(ac.signal).ctx, ac, "Erasing lfs.bin");
    await expect(flash(r.driver(), fresh(r, saver()), r.session, ctx)).rejects.toThrow();
    // The app that the backup is found by is gone, and no device id is known yet.
    await expect(flash(r.driver(), fresh(r), r.session, r.ctx().ctx)).rejects.toMatchObject({
      code: "E_NO_BACKUP",
    });
    await flash(r.driver(), fresh(r, saver()), r.session, r.ctx().ctx);
    expect(startsWith(r.fb.appArea, appBytes(r))).toBe(true);
    expect(r.session.backups.map((x) => x.unverified)).toEqual([undefined, "maint"]);
    expect(r.session.backups[0]?.files.get("lfs.bin")).toEqual(before.get(2));
  });

  describe("a new bootloader with a local app (otafixUpdate)", () => {
    const update = (r: NrfRig, first = saver()): OtafixRequestNrf => ({
      updater: r.images.updater,
      wipe: r.images.wipe,
      install: uf2(r),
      after: "fresh",
      passphrase: first.passphrase,
      save: first.save,
    });

    it("saves the backup, updates, wipes and installs the file, its questions in one confirm", async () => {
      const r = await rig();
      const first = saver(() => {
        expect(r.dfuNames()).toEqual(["maint"]);
      });
      await otafixUpdate(r.driver(), update(r, first), r.session, r.ctx().ctx);
      expect(first.files).toHaveLength(1);
      expect(r.confirms.map((c) => c.title)).toEqual([
        "Update the bootloader",
        "Install an unverified file",
        "Keep it on USB power",
      ]);
      expect(r.bodies[1]).toMatch(/^other\.uf2 is not from a signed release/);
      expect(r.bodies[1]).toContain("may erase, reformat or misread the data");
      expect(r.bodies[1]).toContain("Board not confirmed: The file does not say");
      expect(r.dfuNames()).toEqual(["maint", "updater", "maint", "wipe", "maint", "app"]);
      expect(startsWith(r.fb.appArea, appBytes(r))).toBe(true);
      for (const reg of r.fb.regions.values()) expect(blank(reg)).toBe(true);
      expect(journal()).toBeNull();
    });

    it("refuses to save without saying how, before the node is touched", async () => {
      const r = await rig();
      const unsaid = update(r);
      delete unsaid.passphrase;
      for (const op of [otafixUpdate, otafixFinish]) {
        await expect(op(r.driver(), unsaid, r.session, r.ctx().ctx)).rejects.toMatchObject({
          code: "E_BAD_REQUEST",
        });
      }
      expect(r.fb.touches).toBe(0);
      expect(r.confirms).toEqual([]);
    });

    it("refuses a bad file, and stops at a closed save or a declined question, before the updater", async () => {
      const r = await rig();
      const app = r.fb.appArea.slice();
      const before = r.regions();
      const run = (o: OtafixRequestNrf): Promise<void> =>
        otafixUpdate(r.driver(), o, r.session, r.ctx().ctx);
      await expect(run({ ...update(r), install: uf2(r, 0x27000) })).rejects.toMatchObject({
        code: "E_REFUSED",
      });
      r.decline = ["Install an unverified file"];
      await expect(run(update(r))).rejects.toMatchObject({ code: "E_CANCELLED" });
      expect(r.fb.dfus).toEqual([]);
      r.decline = [];
      await expect(run(update(r, saver(closed)))).rejects.toThrow("closed");
      expect(r.updates).toBe(0);
      expect(r.regions()).toEqual(before);
      appBack(r, app);
    });

    it("on a node that is wiped already, a finish names the file the stopped run went by", async () => {
      const r = await rig();
      r.closeTap = true;
      await expect(
        otafixUpdate(r.driver(), update(r), r.session, r.ctx().ctx),
      ).rejects.toMatchObject({ code: "E_OTAFIX_PAUSED" });
      r.closeTap = false;
      r.inBle = false;
      r.fb.doubleTap();
      const { board, deviceId } = r.session.backups[0] ?? { board: "", deviceId: "" };
      r.session.backups = [];
      r.session.fileForFinish = { board, deviceId, name: "opened.embackup" };
      for (const reg of r.fb.regions.values()) reg.fill(0xff);
      const again = saver();
      const by: (string | null)[] = [];
      const goesBy = (name: string | null): void => void by.push(name);
      await otafixFinish(r.driver(), { ...update(r, again), goesBy }, r.session, r.ctx().ctx);
      expect(again.files).toEqual([]);
      expect(by).toEqual(["opened.embackup"]);
    });

    it("a run paused at the double-press is finished with the same file", async () => {
      const r = await rig();
      r.closeTap = true;
      const first = saver();
      await expect(
        otafixUpdate(r.driver(), update(r, first), r.session, r.ctx().ctx),
      ).rejects.toMatchObject({ code: "E_OTAFIX_PAUSED" });
      expect(r.wipes).toBe(0);
      r.closeTap = false;
      r.inBle = false;
      r.fb.doubleTap();
      const again = saver();
      const by: (string | null)[] = [];
      const goesBy = (name: string | null): void => void by.push(name);
      await otafixFinish(r.driver(), { ...update(r, again), goesBy }, r.session, r.ctx().ctx);
      // It saves no new file, and says which one it went by.
      expect(again.files).toEqual([]);
      expect(by).toEqual([first.files[0]?.name]);
      expect(r.updates).toBe(1);
      expect(startsWith(r.fb.appArea, appBytes(r))).toBe(true);
      for (const reg of r.fb.regions.values()) expect(blank(reg)).toBe(true);
      expect(journal()).toBeNull();
    });
  });
});

describe("backupFirst on nRF54L15", () => {
  const NAME = "xiao-nrf54l15";
  const DATA = { addr: 0x14_a000, len: 0x1_b000 }; // bond store and /lfs
  const APP = pattern(0x1800, 99);

  function target(): FakeTarget {
    const t = new FakeTarget();
    t.rram.set(pattern(0x3000, 1), 0);
    t.rram.set(pattern(DATA.len, 11), DATA.addr);
    return t;
  }
  function driver(t: FakeTarget): Nrf54 {
    const info = boards().find((b) => b.name === NAME);
    if (info === undefined) throw new Error("board missing");
    const probe = new FakeProbe(t);
    return new Nrf54(info, {
      getDevice: () => Promise.resolve(probe),
      timing: { pollMs: 1, eraseAllTimeoutMs: 50 },
      sleep: () => Promise.resolve(),
    });
  }
  const req = (first?: BackupFirst, keepData = false): FlashRequest => ({
    image: local(hexOf([{ addr: 0, data: APP }]), "other.hex"),
    role: null,
    keepData,
    ...(first === undefined ? {} : { backupFirst: first }),
  });
  const data = (b: Uint8Array): Uint8Array => b.slice(DATA.addr, DATA.addr + DATA.len);

  it("one confirm, the backup saved before any write, then the app on and the data erased", async () => {
    const t = target();
    const before = t.rram.slice();
    const s = newSession();
    const tc = makeCtx();
    const commits: number[] = [];
    await flash(driver(t), req(saver(() => void commits.push(t.log.commits))), s, tc.ctx);
    expect(commits).toEqual([0]);
    expectOneFullConfirm(tc.ui.titles(), tc.ui.asked[0]?.body ?? "", true);
    expect(t.rram.slice(0, APP.length)).toEqual(APP);
    expect(blank(data(t.rram))).toBe(true);
    expect(same(s.backups[0]?.files.get("full.bin"), before.slice(0, 0x16_5000))).toBe(true);
    expect(t.log.sysResets).toBe(1);
  });

  it("can keep the data", async () => {
    const t = target();
    const before = data(t.rram);
    const tc = makeCtx();
    await flash(driver(t), req(saver(), true), newSession(), tc.ctx);
    expect(data(t.rram)).toEqual(before);
    expectOneFullConfirm(tc.ui.titles(), tc.ui.asked[0]?.body ?? "", false);
  });

  it("needs a session backup without it, and refuses a bad file before the core is halted", async () => {
    const t = target();
    for (const [r, code] of [
      [req(), "E_NO_BACKUP"],
      [{ ...req(saver()), image: local(new TextEncoder().encode("junk")) }, "E_REFUSED"],
    ] as const) {
      const tc = makeCtx();
      await expect(flash(driver(t), r, newSession(), tc.ctx)).rejects.toMatchObject({ code });
      expect(tc.ui.titles()).toEqual([]);
    }
    expect(t.log.dhcsrWrites).toEqual([]);
  });

  it("a save that is closed, or a Stop during the reads or the save, restarts the node unchanged", async () => {
    for (const how of ["closed", "stop reading", "stop saving"]) {
      const t = target();
      const before = t.rram.slice();
      const tc = makeCtx();
      const ctx = how === "stop reading" ? stopAt(tc.ctx, tc.ac, "Reading") : tc.ctx;
      const first = saver(() => {
        if (how === "closed") return closed();
        tc.ac.abort();
      });
      await expect(flash(driver(t), req(first), newSession(), ctx), how).rejects.toThrow();
      expect(t.log.commits).toBe(0);
      expect(same(t.rram, before)).toBe(true);
      expect(t.log.sysResets).toBe(1);
      expect(journal()).toBeNull();
    }
  });

  it("after a Stop during the write, the backup in the tab serves the next try", async () => {
    const t = target();
    const s = newSession();
    const tc = makeCtx();
    const ctx = stopAt(tc.ctx, tc.ac, "Writing the firmware");
    await expect(flash(driver(t), req(saver()), s, ctx)).rejects.toThrow();
    expect(s.backups).toHaveLength(1);
    await flash(driver(t), req(), s, makeCtx().ctx);
    expect(t.rram.slice(0, APP.length)).toEqual(APP);
    expect(blank(data(t.rram))).toBe(true);
  });
});
