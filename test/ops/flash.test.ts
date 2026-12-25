import { describe, expect, it, vi } from "vitest";
import { localImage, type VerifiedImage } from "../../src/catalog/manifest";
import { DeviceError } from "../../src/drivers/types";
import { OpError } from "../../src/ops/common";
import { opsDeps, setOpsDeps } from "../../src/ops/deps";
import { flash } from "../../src/ops/flash";
import { makeBackup, newSession } from "../../src/ops/session";
import { BOARD, BONDS, LFS, appImage, mergedImage } from "./esp-image";
import { foreignMerged, foreignTable } from "./esp-image-foreign";
import { FakeEsp, MAC, makeCtx } from "./fake-driver";
import { archiveOf, foreignFlash, journal, oursFlash, useOps } from "./setup";
import { verified } from "./verified";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

useOps();

const NEW_APP = appImage(0x77);
const MERGED = mergedImage(NEW_APP, 0x33);

async function release(
  over: { board?: string | null; kind?: string; role?: string | null } = {},
): Promise<VerifiedImage> {
  const [img] = await verified([
    {
      path: "xiao_esp32s3_companion-merged.bin",
      bytes: MERGED,
      kind: over.kind ?? "esp-merged",
      board: over.board === undefined ? BOARD : over.board,
      role: over.role === undefined ? "companion" : over.role,
    },
  ]);
  if (img === undefined) throw new Error("no image");
  return img;
}

async function ota(role: string, bytes = new Uint8Array(200)): Promise<VerifiedImage> {
  const [img] = await verified([{ path: "x.ota", bytes, kind: "esp-ota", board: BOARD, role }]);
  if (img === undefined) throw new Error("no image");
  return img;
}

async function withBackup(d: FakeEsp): Promise<ReturnType<typeof newSession>> {
  return (await archiveOf(d)).session;
}

describe("flash, verified image", () => {
  it("installs the app, blanks otadata, then boot and table, resets; keeps data without a backup", async () => {
    const d = oursFlash();
    const t = makeCtx();
    const bonds = d.flash.slice(BONDS.addr, BONDS.addr + BONDS.len);
    const lfs = d.flash.slice(LFS.addr, LFS.addr + LFS.len);
    d.flash.fill(0x55, 0xd000, 0xf000);
    await flash(d, { image: await release(), role: null, keepData: true }, newSession(), t.ctx);
    expect(d.calls).toEqual(["identify", "install", "reset"]);
    expect(t.ui.titles()[0]).toBe("Install firmware");
    const img = d.installed[0];
    if (img?.kind !== "esp") throw new Error("kind");
    // The partition table last: it is what makes the node EmberMesh's.
    expect(img.writes.map((w) => [w.addr, w.data.length])).toEqual([
      [0x10000, NEW_APP.length],
      [0xd000, 0x2000],
      [0, 0x9000],
    ]);
    expect(img.blankOtadata).toBeNull();
    expect(d.flash.slice(0x10000, 0x10000 + NEW_APP.length)).toEqual(NEW_APP);
    expect(d.flash.slice(0xd000, 0xf000).every((b) => b === 0xff)).toBe(true);
    expect(d.flash.slice(BONDS.addr, BONDS.addr + BONDS.len)).toEqual(bonds);
    expect(d.flash.slice(LFS.addr, LFS.addr + LFS.len)).toEqual(lfs);
    expect(journal()).toBeNull();
  });

  it("a board that does not restart after it is a warning, not a failure", async () => {
    const d = oursFlash();
    d.failOn = {
      method: "reset",
      error: new DeviceError("ESP_RESET_FAILED", "interrupted", "Reset: no answer."),
    };
    const t = makeCtx();
    await flash(d, { image: await release(), role: null, keepData: true }, newSession(), t.ctx);
    expect(journal()).toBeNull();
    const warn = t.logs.filter((l) => l.level === "warn").map((l) => l.text);
    expect(warn.at(-1)).toContain(
      "Installed and checked, but the board did not restart. Press RST",
    );
  });

  it("a Stop during the restart does not make it an interrupted write", async () => {
    const d = oursFlash();
    const t = makeCtx();
    d.reset = () => {
      t.ac.abort();
      return Promise.reject(new DeviceError("SERIAL_ABORTED", "interrupted", "Cancelled."));
    };
    await flash(d, { image: await release(), role: null, keepData: true }, newSession(), t.ctx);
    expect(journal()).toBeNull();
  });

  it("says to press RST when a Stop ended the wait for the restart", async () => {
    const d = oursFlash();
    const t = makeCtx();
    d.reset = () => {
      t.ac.abort();
      return Promise.resolve();
    };
    await flash(d, { image: await release(), role: null, keepData: true }, newSession(), t.ctx);
    expect(t.logs.at(-1)).toMatchObject({ level: "warn" });
    expect(t.logs.at(-1)?.text).toContain("press RST");
  });

  it("behind a USB-UART bridge a failed reset still fails the run", async () => {
    const t = makeCtx();
    const base = oursFlash();
    const d = new FakeEsp(base.flash, { ...base.board, usb: "uart-bridge" });
    d.failOn = {
      method: "reset",
      error: new DeviceError("ESP_RESET_FAILED", "interrupted", "Reset: no answer."),
    };
    await expect(
      flash(d, { image: await release(), role: null, keepData: true }, newSession(), t.ctx),
    ).rejects.toMatchObject({ code: "ESP_RESET_FAILED" });
  });

  it("takes the app from a verified .ota body when the release has one", async () => {
    const d = oursFlash();
    const body = appImage(0x99);
    const pkg = new Uint8Array(160 + body.length);
    pkg.set(body, 160);
    const verifyOta = vi.fn(() => ({
      board: BOARD,
      role: "companion",
      version: "1.0.0",
      bodyOffset: 160 as const,
      bodyLen: body.length,
    }));
    setOpsDeps({ em: { ...opsDeps().em, verifyOta } });
    await flash(
      d,
      { image: await release(), role: null, keepData: true, ota: await ota("companion", pkg) },
      newSession(),
      makeCtx().ctx,
    );
    expect(verifyOta).toHaveBeenCalledWith(pkg, BOARD, "companion", opsDeps().otaPubkey);
    expect(d.flash.slice(0x10000, 0x10000 + body.length)).toEqual(body);
  });

  it("refuses an OTA package that does not verify, before any write", async () => {
    const d = oursFlash();
    setOpsDeps({
      em: {
        ...opsDeps().em,
        verifyOta: () => {
          throw Object.assign(new Error("bad signature"), { code: "E_OTA_SIG" });
        },
      },
    });
    await expect(
      flash(
        d,
        { image: await release(), role: null, keepData: true, ota: await ota("companion") },
        newSession(),
        makeCtx().ctx,
      ),
    ).rejects.toMatchObject({ code: "E_BAD_IMAGE" });
    expect(d.wrote()).toBe(false);
  });

  it("refuses an OTA package for another role", async () => {
    const d = oursFlash();
    await expect(
      flash(
        d,
        { image: await release(), role: null, keepData: true, ota: await ota("repeater") },
        newSession(),
        makeCtx().ctx,
      ),
    ).rejects.toMatchObject({ code: "E_BAD_IMAGE" });
    expect(d.wrote()).toBe(false);
  });

  it("requires a backup when the node is not EmberMesh", async () => {
    const d = foreignFlash();
    await expect(
      flash(d, { image: await release(), role: null, keepData: true }, newSession(), makeCtx().ctx),
    ).rejects.toMatchObject({ code: "E_NO_BACKUP" });
    expect(d.wrote()).toBe(false);
  });

  it("requires a backup of this device for keepData=false", async () => {
    const d = oursFlash();
    const s = newSession();
    s.add(makeBackup(BOARD, "AAAAAAAAAAAA", new Map()));
    expect(MAC).not.toBe("AAAAAAAAAAAA");
    await expect(
      flash(d, { image: await release(), role: null, keepData: false }, s, makeCtx().ctx),
    ).rejects.toMatchObject({ code: "E_NO_BACKUP" });
    expect(d.wrote()).toBe(false);
  });

  it("installs over a foreign node once backed up, then erases bond and lfs for keepData=false", async () => {
    const d = foreignFlash();
    const s = await withBackup(d);
    const t = makeCtx();
    await flash(d, { image: await release(), role: null, keepData: false }, s, t.ctx);
    expect(d.calls.slice(-3)).toEqual(["install", "eraseData", "reset"]);
    expect(d.flash.slice(BONDS.addr, BONDS.addr + BONDS.len).every((b) => b === 0xff)).toBe(true);
    expect(d.flash.slice(LFS.addr, LFS.addr + LFS.len).every((b) => b === 0xff)).toBe(true);
    expect(t.ui.titles()).toEqual(["Install firmware"]);
    expect(t.ui.asked[0]?.body).toContain("Erase contacts and identity");
  });

  it("refuses a release image for another board or kind", async () => {
    const s = newSession();
    const a = oursFlash();
    await expect(
      flash(
        a,
        { image: await release({ board: "rak3112" }), role: null, keepData: true },
        s,
        makeCtx().ctx,
      ),
    ).rejects.toMatchObject({ code: "E_BOARD_MISMATCH" });
    await expect(
      flash(
        a,
        { image: await release({ kind: "esp-ota" }), role: null, keepData: true },
        s,
        makeCtx().ctx,
      ),
    ).rejects.toMatchObject({ code: "E_BAD_IMAGE" });
    expect(a.wrote()).toBe(false);
  });

  it("stops when the user declines the identity facts", async () => {
    const d = oursFlash();
    const t = makeCtx();
    t.ui.decline = ["Install"];
    await expect(
      flash(d, { image: await release(), role: null, keepData: true }, newSession(), t.ctx),
    ).rejects.toMatchObject({ code: "E_CANCELLED" });
    expect(d.calls).toEqual(["identify"]);
  });

  it("honours abort before the first write", async () => {
    const d = oursFlash();
    const t = makeCtx();
    t.ac.abort();
    await expect(
      flash(d, { image: await release(), role: null, keepData: true }, newSession(), t.ctx),
    ).rejects.toBeInstanceOf(OpError);
    expect(d.wrote()).toBe(false);
  });

  it("reports an interrupted install with the device state and what to do", async () => {
    const d = oursFlash();
    d.failOn = {
      method: "install",
      error: new DeviceError("ESP_INSTALL_FAILED", "interrupted", "Install failed: verify"),
    };
    const t = makeCtx();
    const err = await flash(
      d,
      { image: await release(), role: null, keepData: true },
      newSession(),
      t.ctx,
    ).catch((e: unknown) => e);
    if (!(err instanceof DeviceError)) throw new Error("expected a DeviceError");
    expect(err.state).toBe("interrupted");
    expect(err.code).toBe("ESP_INSTALL_FAILED");
    expect(err.message).toMatch(/may not start.*Recover/);
    // Reported once, by the caller, from the thrown error: the run does not log it as well.
    expect(t.logs.some((l) => l.level === "error")).toBe(false);
    expect(JSON.parse(journal() ?? "{}")).toEqual({ op: "flash", board: BOARD, step: "install" });
  });

  it("leaves no journal behind when it fails before writing", async () => {
    const d = oursFlash();
    d.failOn = { method: "identify", error: new DeviceError("X", "untouched", "no port") };
    await expect(
      flash(d, { image: await release(), role: null, keepData: true }, newSession(), makeCtx().ctx),
    ).rejects.toMatchObject({ code: "X" });
    expect(journal()).toBeNull();
  });
});

describe("flash, local image", () => {
  it("refuses an image that was not acknowledged", async () => {
    const d = oursFlash();
    const s = await withBackup(d);
    const bad = { verified: false as const, name: "mine.bin", bytes: MERGED, acknowledged: false };
    await expect(
      // @ts-expect-error acknowledged must be true; an untyped caller could still pass false
      flash(d, { image: bad, role: null, keepData: true }, s, makeCtx().ctx),
    ).rejects.toMatchObject({ code: "E_NOT_ACKNOWLEDGED" });
    expect(d.wrote()).toBe(false);
  });

  it("requires a session backup even for an EmberMesh node", async () => {
    const d = oursFlash();
    await expect(
      flash(
        d,
        { image: localImage("mine.bin", MERGED, true), role: null, keepData: true },
        newSession(),
        makeCtx().ctx,
      ),
    ).rejects.toMatchObject({ code: "E_NO_BACKUP" });
    expect(d.wrote()).toBe(false);
  });

  it("installs a local EmberMesh merged image like a release: boot, app slot, otadata; data kept", async () => {
    const d = oursFlash();
    const s = await withBackup(d);
    const t = makeCtx();
    const bonds = d.flash.slice(BONDS.addr, BONDS.addr + BONDS.len);
    const lfs = d.flash.slice(LFS.addr, LFS.addr + LFS.len);
    await flash(
      d,
      { image: localImage("mine.bin", MERGED, true), role: null, keepData: true },
      s,
      t.ctx,
    );
    // One confirm: the facts and the unverified file together.
    expect(t.ui.titles()).toEqual(["Install firmware"]);
    expect(t.ui.asked[0]?.body).toContain("Install an unverified file");
    expect(t.ui.asked[0]?.body).toContain("not from a signed release");
    expect(d.installed).toHaveLength(1);
    expect(d.flash.slice(0x10000, 0x10000 + NEW_APP.length)).toEqual(NEW_APP);
    expect(d.flash.slice(BONDS.addr, BONDS.addr + BONDS.len)).toEqual(bonds);
    expect(d.flash.slice(LFS.addr, LFS.addr + LFS.len)).toEqual(lfs);
  });

  it("writes nothing when a confirm is declined", async () => {
    const d = oursFlash();
    const s = await withBackup(d);
    const t = makeCtx();
    t.ui.decline = ["Install firmware"];
    await expect(
      flash(
        d,
        { image: localImage("mine.bin", MERGED, true), role: null, keepData: true },
        s,
        t.ctx,
      ),
    ).rejects.toMatchObject({ code: "E_CANCELLED" });
    expect(d.wrote()).toBe(false);
  });

  it("refuses a foreign merged image spanning the whole flash while keeping data (regression)", async () => {
    const d = oursFlash();
    const s = await withBackup(d);
    const t = makeCtx();
    const e = await flash(
      d,
      { image: localImage("vendor-full.bin", foreignMerged(), true), role: null, keepData: true },
      s,
      t.ctx,
    ).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: "E_PLAN_OVERWRITES_DATA" });
    expect((e as Error).message).toContain("Start fresh");
    expect((e as Error).message).toContain("W_OVERWRITES_DATA");
    expect(d.wrote()).toBe(false);
    // Refused before anything is asked.
    expect(t.ui.titles()).toEqual([]);
  });

  it("installs that foreign image only with Start fresh, after its confirms", async () => {
    const d = oursFlash();
    const s = await withBackup(d);
    const t = makeCtx();
    await flash(
      d,
      { image: localImage("vendor-full.bin", foreignMerged(), true), role: null, keepData: false },
      s,
      t.ctx,
    );
    // One confirm listing the facts and everything the user agrees to.
    expect(t.ui.titles()).toEqual(["Install firmware"]);
    const body = t.ui.asked[0]?.body ?? "";
    for (const part of [
      "Install an unverified file",
      "Replace the bootloader",
      "Board not confirmed",
      "Erase contacts and identity",
    ]) {
      expect(body).toContain(part);
    }
    expect(d.installed).toHaveLength(1);
  });

  it("refuses a plan that writes into the data at once: no backup asked for, nothing read", async () => {
    const d = oursFlash();
    const t = makeCtx();
    const e = await flash(
      d,
      { image: localImage("vendor-full.bin", foreignMerged(), true), role: null, keepData: true },
      newSession(), // no backup yet: the plan refusal still comes first
      t.ctx,
    ).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: "E_PLAN_OVERWRITES_DATA" });
    expect(d.reads).toBe(0);
    // Refused before the device is even identified (on an nRF52 that restarts it and asks for ports).
    expect(d.calls).toEqual([]);
    expect(t.ui.titles()).toEqual([]);
  });

  it("refuses data-overwriting plans with E_PLAN_OVERWRITES_DATA, not E_NO_BACKUP, whatever the session holds", async () => {
    for (const s of [newSession(), await withBackup(oursFlash())]) {
      const d = oursFlash();
      const t = makeCtx();
      const e = await flash(
        d,
        { image: localImage("vendor-full.bin", foreignMerged(), true), role: null, keepData: true },
        s,
        t.ctx,
      ).catch((x: unknown) => x);
      expect(e).toMatchObject({ code: "E_PLAN_OVERWRITES_DATA" });
      expect(t.ui.titles()).toEqual([]);
      expect(d.wrote()).toBe(false);
    }
  });

  it("says the session backup is the only copy only when it was not saved to a file", async () => {
    const d = oursFlash();
    const s = await withBackup(d);
    expect(s.backups[0]?.savedSha256).not.toBeNull();
    const saved = makeCtx();
    await flash(
      d,
      { image: localImage("vendor-full.bin", foreignMerged(), true), role: null, keepData: false },
      s,
      saved.ctx,
    );
    expect(saved.ui.asked[0]?.body).toContain("Your session backup was saved to a file");
    expect(saved.ui.asked[0]?.body).not.toContain("only copy");

    const d2 = oursFlash();
    const s2 = await withBackup(d2);
    const first = s2.backups[0];
    if (first === undefined) throw new Error("no backup");
    first.savedSha256 = null;
    const unsaved = makeCtx();
    await flash(
      d2,
      { image: localImage("vendor-full.bin", foreignMerged(), true), role: null, keepData: false },
      s2,
      unsaved.ctx,
    );
    expect(unsaved.ui.asked[0]?.body).toContain("Your session backup is the only copy");
  });

  it("refuses an unverified install keeping data without a backup, before any confirm", async () => {
    const d = oursFlash();
    const t = makeCtx();
    const e = await flash(
      d,
      { image: localImage("mine.bin", MERGED, true), role: null, keepData: true },
      newSession(),
      t.ctx,
    ).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: "E_NO_BACKUP" });
    expect(d.calls).toEqual(["identify"]);
    expect(t.ui.titles()).toEqual([]);
    expect(d.wrote()).toBe(false);
  });

  it("asks for the backup only after the plan checks pass, and before any confirm", async () => {
    const d = oursFlash();
    const t = makeCtx();
    const e = await flash(
      d,
      { image: localImage("vendor-full.bin", foreignMerged(), true), role: null, keepData: false },
      newSession(),
      t.ctx,
    ).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: "E_NO_BACKUP" });
    expect(d.reads).toBe(0);
    // Regression: no confirm before the refusal (the bench saw it after the facts confirm).
    expect(t.ui.titles()).toEqual([]);
  });

  it("Start fresh keeps what a foreign plan writes into a data window and blanks the rest", async () => {
    const d = oursFlash();
    const s = await withBackup(d);
    const image = foreignMerged();
    image.fill(0x5a, LFS.addr, LFS.addr + 0x1000); // the vendor's filesystem reaches into /lfs
    await flash(
      d,
      { image: localImage("vendor-full.bin", image, true), role: null, keepData: false },
      s,
      makeCtx().ctx,
    );
    const lfs = d.flash.subarray(LFS.addr, LFS.addr + LFS.len);
    expect(lfs.subarray(0, 0x1000).every((b) => b === 0x5a)).toBe(true);
    expect(lfs.subarray(0x1000).every((b) => b === 0xff)).toBe(true);
    expect(d.flash.subarray(BONDS.addr, BONDS.addr + BONDS.len).every((b) => b === 0xff)).toBe(
      true,
    );
    // Both windows are inside the plan: written as "blank but the plan's bytes", not erased.
    // The read before the install compares the backup with the node.
    expect(d.calls.slice(d.calls.lastIndexOf("identify"))).toEqual([
      "identify",
      "read",
      "install",
      "writeData",
      "reset",
    ]);
  });

  it("refuses a file the rules refuse", async () => {
    const d = oursFlash();
    const s = await withBackup(d);
    const junk = new Uint8Array(4096).fill(7);
    await expect(
      flash(
        d,
        { image: localImage("junk.bin", junk, true), role: null, keepData: true },
        s,
        makeCtx().ctx,
      ),
    ).rejects.toMatchObject({ code: "E_REFUSED" });
    expect(d.wrote()).toBe(false);
  });

  describe("new node: install without a backup", () => {
    it("installs over a foreign node with no backup after one confirm that says what is at risk", async () => {
      const d = foreignFlash();
      const t = makeCtx();
      await flash(
        d,
        { image: await release(), role: null, keepData: true, skipBackup: true },
        newSession(),
        t.ctx,
      );
      expect(d.calls.slice(-2)).toEqual(["install", "reset"]);
      expect(t.ui.titles()).toEqual(["Install firmware"]);
      const body = t.ui.asked[0]?.body ?? "";
      expect(body).toContain(
        "Anything on this node now, including any identity, contacts and settings, will not be saved and may be lost.",
      );
    });

    it("Start fresh without a backup says there is no backup, not that the session backup is the copy", async () => {
      const d = foreignFlash();
      const t = makeCtx();
      await flash(
        d,
        { image: await release(), role: null, keepData: false, skipBackup: true },
        newSession(),
        t.ctx,
      );
      const body = t.ui.asked[0]?.body ?? "";
      expect(body).toContain("There is no backup.");
      expect(body).not.toContain("session backup");
    });

    it("on a node with no firmware, the confirm says there is nothing to back up", async () => {
      const d = foreignFlash();
      d.flash.fill(0xff);
      const t = makeCtx();
      await flash(
        d,
        { image: await release(), role: null, keepData: true, skipBackup: true },
        newSession(),
        t.ctx,
      );
      expect(t.ui.titles()).toEqual(["Install firmware"]);
      expect(t.ui.asked[0]?.body).toContain(
        "This node has no firmware, so there's nothing to back up.",
      );
    });

    it("a node with no firmware and kept data needs no backup, and the log says so", async () => {
      const d = foreignFlash();
      d.flash.fill(0xff);
      const t = makeCtx();
      await flash(d, { image: await release(), role: null, keepData: true }, newSession(), t.ctx);
      expect(d.calls.slice(-2)).toEqual(["install", "reset"]);
      expect(t.logs).toContainEqual({
        level: "info",
        text: "No firmware on the node, and its data is kept: no backup needed.",
      });
    });

    it("a node with no firmware still needs a backup or the box for Start fresh", async () => {
      const d = foreignFlash();
      d.flash.fill(0xff);
      await expect(
        flash(
          d,
          { image: await release(), role: null, keepData: false },
          newSession(),
          makeCtx().ctx,
        ),
      ).rejects.toMatchObject({ code: "E_NO_BACKUP" });
      expect(d.wrote()).toBe(false);
    });

    it("without the flag a backup is still required, and a declined confirm writes nothing", async () => {
      const d = foreignFlash();
      await expect(
        flash(
          d,
          { image: await release(), role: null, keepData: true, skipBackup: false },
          newSession(),
          makeCtx().ctx,
        ),
      ).rejects.toMatchObject({ code: "E_NO_BACKUP" });
      const t = makeCtx();
      t.ui.decline = ["Install firmware"];
      await expect(
        flash(
          d,
          { image: await release(), role: null, keepData: true, skipBackup: true },
          newSession(),
          t.ctx,
        ),
      ).rejects.toMatchObject({ code: "E_CANCELLED" });
      expect(d.wrote()).toBe(false);
    });

    it("still refuses a whole-flash plan that keeps identity", async () => {
      const d = oursFlash();
      const t = makeCtx();
      const e = await flash(
        d,
        {
          image: localImage("vendor-full.bin", foreignMerged(), true),
          role: null,
          keepData: true,
          skipBackup: true,
        },
        newSession(),
        t.ctx,
      ).catch((x: unknown) => x);
      expect(e).toMatchObject({ code: "E_PLAN_OVERWRITES_DATA" });
      expect(d.wrote()).toBe(false);
    });
  });
});

const matching = (re: RegExp): unknown => expect.stringMatching(re);

describe("the session backup must be of the node as it is now", () => {
  const req = async (image: "release" | "local", keepData: boolean) => ({
    image: image === "local" ? localImage("mine.bin", MERGED, true) : await release(),
    role: null,
    keepData,
  });

  it("a node that wrote its bond store or /lfs since is asked to back up again, before any confirm", async () => {
    for (const at of [BONDS.addr + 5, LFS.addr + LFS.len - 1]) {
      for (const [make, image, keep] of [
        [oursFlash, "release", false],
        [oursFlash, "local", true],
        [foreignFlash, "release", true],
      ] as const) {
        const d = make();
        const s = await withBackup(d);
        d.flash[at] = (d.flash[at] ?? 0) ^ 1;
        const t = makeCtx();
        await expect(flash(d, await req(image, keep), s, t.ctx)).rejects.toMatchObject({
          code: "E_NO_BACKUP",
          message: matching(/older than what is on the node.*Back up this device again/),
        });
        expect(d.wrote()).toBe(false);
        expect(t.ui.asked).toEqual([]);
        // A fresh backup is all it takes.
        const again = await archiveOf(d);
        await flash(d, await req(image, keep), again.session, makeCtx().ctx);
        expect(d.wrote()).toBe(true);
      }
    }
  });

  it("another partition table since the backup is refused without reading the data", async () => {
    const d = foreignFlash();
    const s = await withBackup(d);
    d.flash[0x8004] = 0x55;
    const reads = d.reads;
    await expect(flash(d, await req("release", true), s, makeCtx().ctx)).rejects.toMatchObject({
      code: "E_NO_BACKUP",
    });
    expect(d.reads).toBe(reads);
  });

  it("zeroes what it read, also when it differs", async () => {
    const d = oursFlash();
    const s = await withBackup(d);
    const seen: Uint8Array[] = [];
    const read = d.read.bind(d);
    d.read = async (f) => {
      const got = await read(f);
      seen.push(...got.values());
      return got;
    };
    d.flash[LFS.addr] = (d.flash[LFS.addr] ?? 0) ^ 1;
    await expect(flash(d, await req("release", false), s, makeCtx().ctx)).rejects.toThrow();
    expect(seen).toHaveLength(2);
    expect(seen.every((b) => b.every((x) => x === 0))).toBe(true);
  });

  it("a release that keeps data on an EmberMesh node relies on no backup: nothing is compared", async () => {
    const d = oursFlash();
    const s = await withBackup(d);
    d.flash[LFS.addr] = (d.flash[LFS.addr] ?? 0) ^ 1;
    await flash(d, await req("release", true), s, makeCtx().ctx);
    expect(d.calls.slice(-3)).toEqual(["identify", "install", "reset"]);
  });

  it("judges a local file by the node's own table, not the backup's", async () => {
    const d = oursFlash();
    d.flash.set(foreignTable(), 0x8000);
    const s = await withBackup(d);
    const now = d.flash.slice(0x8000, 0x9000);
    const tables: (Uint8Array | undefined)[] = [];
    const em = opsDeps().em;
    setOpsDeps({
      em: {
        ...em,
        checkForeign: (b, image, table) => {
          tables.push(table);
          return em.checkForeign(b, image, table);
        },
      },
    });
    s.backups[0]?.files.get("full.bin")?.fill(0, 0x8000, 0x9000);
    await expect(
      flash(
        d,
        { image: localImage("app.bin", NEW_APP, true), role: null, keepData: true },
        s,
        makeCtx().ctx,
      ),
    ).rejects.toMatchObject({ code: "E_NO_BACKUP" });
    expect(tables).toEqual([undefined, now]);
    expect(d.wrote()).toBe(false);
  });
});
