import { describe, expect, it, vi } from "vitest";
import { localImage, type VerifiedImage } from "../../src/catalog/manifest";
import { DeviceError } from "../../src/drivers/types";
import { boards, boardText, packArchive } from "../../src/wasm/em";
import { restore } from "../../src/ops/restore";
import { newSession } from "../../src/ops/session";
import { BOARD, BONDS, LFS, appImage, mergedImage } from "./esp-image";
import { MAC, makeCtx } from "./fake-driver";
import { PASS, archiveOf, foreignFlash, journal, oursFlash, useOps } from "./setup";
import { verified } from "./verified";
import type { RestoreRequest } from "../../src/ops/types";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

useOps();

const req = (archive: Uint8Array, over: Partial<RestoreRequest> = {}): RestoreRequest => ({
  archive,
  passphrase: null,
  mode: "full",
  app: "backup",
  cloneIdentity: false,
  ...over,
});

const slice = (d: Uint8Array, r: { addr: number; len: number }): Uint8Array =>
  d.slice(r.addr, r.addr + r.len);

describe("restore", () => {
  it("full: warns about a plain tar, takes a safety backup, writes full.bin, verifies, resets", async () => {
    const src = oursFlash(5);
    const { bytes } = await archiveOf(src);
    const d = oursFlash(9); // same device, different contents
    d.flash.fill(0x00, 0x400000, 0x400100);
    const s = newSession();
    const t = makeCtx();
    const before = d.flash.slice();
    await restore(d, req(bytes), s, t.ctx);
    expect(d.flash).toEqual(src.flash);
    expect(t.ui.titles()).toEqual(["Restore a backup", "Unencrypted backup", "Restore now?"]);
    expect(t.ui.asked[1]?.body).toContain("unauthenticated");
    expect(s.current(BOARD, MAC)?.files.get("full.bin")).toEqual(before);
    // writeData verifies what it wrote: no second full read after it.
    expect(d.calls).toEqual(["identify", "read", "read", "writeData", "reset"]);
    expect(journal()).toBeNull();
  });

  it("a board that does not restart after it is a warning, not a failure", async () => {
    const { bytes, session } = await archiveOf(oursFlash(5));
    for (const b of session.backups) b.forFinish = true;
    const d = oursFlash(9);
    d.failOn = {
      method: "reset",
      error: new DeviceError("ESP_RESET_FAILED", "interrupted", "Reset: no answer."),
    };
    const t = makeCtx();
    await restore(d, req(bytes), session, t.ctx);
    expect(journal()).toBeNull();
    expect(session.backups.some((b) => b.forFinish === true)).toBe(false);
    const warn = t.logs.filter((l) => l.level === "warn").map((l) => l.text);
    expect(warn.at(-1)).toContain("Restored and checked, but the board did not restart. Press RST");
  });

  it("data-only: writes bond then lfs only and leaves the app", async () => {
    const src = oursFlash(5);
    const { bytes } = await archiveOf(src);
    const d = oursFlash(9, appImage(0x44));
    const app = d.flash.slice(0x10000, 0x10400);
    await restore(d, req(bytes, { mode: "data-only", app: "keep" }), newSession(), makeCtx().ctx);
    expect(slice(d.flash, BONDS)).toEqual(slice(src.flash, BONDS));
    expect(slice(d.flash, LFS)).toEqual(slice(src.flash, LFS));
    expect(d.flash.slice(0x10000, 0x10400)).toEqual(app);
  });

  it("data-only refuses a foreign table", async () => {
    const { bytes } = await archiveOf(oursFlash());
    const d = foreignFlash();
    await expect(
      restore(d, req(bytes, { mode: "data-only", app: "keep" }), newSession(), makeCtx().ctx),
    ).rejects.toMatchObject({ code: "E_FOREIGN_TABLE" });
    expect(d.wrote()).toBe(false);
  });

  it("data-only can install a verified release afterwards", async () => {
    const { bytes } = await archiveOf(oursFlash(5));
    const merged = mergedImage(appImage(0x66), 0x31);
    const [img] = await verified([
      { path: "m.bin", bytes: merged, kind: "esp-merged", board: BOARD, role: "companion" },
    ]);
    const d = oursFlash(9);
    await restore(
      d,
      req(bytes, { mode: "data-only", app: img as VerifiedImage }),
      newSession(),
      makeCtx().ctx,
    );
    expect(d.calls).toEqual(["identify", "read", "read", "writeData", "install", "reset"]);
    expect(d.flash.slice(0x10000, 0x10000 + 4)).toEqual(appImage(0x66).slice(0, 4));
  });

  it("installs a local app image after the data, behind its own confirms", async () => {
    const { bytes } = await archiveOf(oursFlash(5));
    const d = oursFlash(9);
    const t = makeCtx();
    const merged = mergedImage(appImage(0x66), 0x31);
    await restore(
      d,
      req(bytes, { mode: "data-only", app: localImage("x.bin", merged, true) }),
      newSession(),
      t.ctx,
    );
    expect(t.ui.titles()).toContain("Install an unverified file");
    expect(d.calls.indexOf("install")).toBeGreaterThan(d.calls.indexOf("writeData"));
  });

  it("refuses a local app image the rules refuse, before any write", async () => {
    const { bytes } = await archiveOf(oursFlash(5));
    const d = oursFlash(9);
    await expect(
      restore(
        d,
        req(bytes, { mode: "data-only", app: localImage("x", new Uint8Array(4096), true) }),
        newSession(),
        makeCtx().ctx,
      ),
    ).rejects.toMatchObject({ code: "E_REFUSED" });
    expect(d.wrote()).toBe(false);
  });

  it("refuses an app choice that contradicts the mode", async () => {
    const { bytes } = await archiveOf(oursFlash());
    for (const over of [
      { mode: "full", app: "keep" },
      { mode: "data-only", app: "backup" },
    ] as const) {
      const d = oursFlash();
      await expect(restore(d, req(bytes, over), newSession(), makeCtx().ctx)).rejects.toMatchObject(
        {
          code: "E_BAD_REQUEST",
        },
      );
      expect(d.wrote()).toBe(false);
    }
  });

  it("refuses another device unless cloning, then needs the typed CLONE", async () => {
    const { bytes } = await archiveOf(oursFlash(5));
    const other = oursFlash(9);
    other.mac = "AABBCCDDEEFF";
    await expect(restore(other, req(bytes), newSession(), makeCtx().ctx)).rejects.toMatchObject({
      code: "E_DEVICE_MISMATCH",
    });
    expect(other.wrote()).toBe(false);

    const t = makeCtx();
    await restore(other, req(bytes, { cloneIdentity: true }), newSession(), t.ctx);
    expect(t.ui.asked.find((a) => a.typed === "CLONE")).toBeDefined();
    expect(other.flash.slice(LFS.addr, LFS.addr + 64)).toEqual(
      oursFlash(5).flash.slice(LFS.addr, LFS.addr + 64),
    );
  });

  it("does not clone when the typed confirm is declined", async () => {
    const { bytes } = await archiveOf(oursFlash(5));
    const other = oursFlash(9);
    other.mac = "AABBCCDDEEFF";
    const t = makeCtx();
    t.ui.decline = ["Copy another node"];
    await expect(
      restore(other, req(bytes, { cloneIdentity: true }), newSession(), t.ctx),
    ).rejects.toMatchObject({ code: "E_CANCELLED" });
    expect(other.wrote()).toBe(false);
  });

  it("refuses a backup of another board", async () => {
    const rak = boards().find((b) => b.name === "rak3112");
    if (rak === undefined) throw new Error("board");
    const files: Record<string, Uint8Array> = {
      "board.txt": new TextEncoder().encode(boardText("rak3112", "test", MAC)),
    };
    for (const f of rak.backupFiles) files[f.name] = new Uint8Array(f.size);
    const tar = packArchive("rak3112", files);
    const d = oursFlash();
    await expect(restore(d, req(tar), newSession(), makeCtx().ctx)).rejects.toBeDefined();
    expect(d.wrote()).toBe(false);
  });

  it("refuses garbage and an unconfirmed plain tar", async () => {
    const d = oursFlash();
    await expect(
      restore(d, req(new Uint8Array(2048).fill(1)), newSession(), makeCtx().ctx),
    ).rejects.toBeDefined();
    const { bytes } = await archiveOf(oursFlash());
    const t = makeCtx();
    t.ui.decline = ["Unencrypted"];
    await expect(restore(d, req(bytes), newSession(), t.ctx)).rejects.toMatchObject({
      code: "E_CANCELLED",
    });
    expect(d.wrote()).toBe(false);
  });

  it("refuses an encrypted backup without or with the wrong passphrase", async () => {
    const { bytes } = await archiveOf(oursFlash(), PASS);
    const d = oursFlash();
    await expect(restore(d, req(bytes), newSession(), makeCtx().ctx)).rejects.toMatchObject({
      code: "E_PASSPHRASE_REQUIRED",
    });
    await expect(
      restore(d, req(bytes, { passphrase: "not the right one" }), newSession(), makeCtx().ctx),
    ).rejects.toBeDefined();
    expect(d.wrote()).toBe(false);
  });

  it("restores from an encrypted backup without the plain-tar warning", async () => {
    const { bytes } = await archiveOf(oursFlash(5), PASS);
    const d = oursFlash(9);
    const t = makeCtx();
    await restore(d, req(bytes, { passphrase: PASS }), newSession(), t.ctx);
    expect(t.ui.titles()).not.toContain("Unencrypted backup");
    expect(slice(d.flash, LFS)).toEqual(slice(oursFlash(5).flash, LFS));
  });

  it("reports a failed verification as interrupted and keeps the journal", async () => {
    const { bytes } = await archiveOf(oursFlash(5));
    const d = oursFlash(9);
    d.dropWrites = true;
    const t = makeCtx();
    const err = await restore(d, req(bytes), newSession(), t.ctx).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "VERIFY_FAILED", state: "interrupted" });
    expect(err instanceof Error ? err.message : "").toContain("Recover");
    expect(JSON.parse(journal() ?? "{}")).toMatchObject({ op: "restore", step: "write" });
  });

  it("honours abort before the first write", async () => {
    const { bytes } = await archiveOf(oursFlash(5));
    const d = oursFlash(9);
    const t = makeCtx();
    t.ui.confirm = (r) => {
      t.ui.asked.push(r);
      if (r.title === "Restore now?") t.ac.abort();
      return Promise.resolve(true);
    };
    await expect(restore(d, req(bytes), newSession(), t.ctx)).rejects.toMatchObject({
      code: "E_ABORTED",
    });
    expect(d.wrote()).toBe(false);
  });
});
