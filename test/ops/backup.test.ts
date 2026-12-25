import { describe, expect, it, vi } from "vitest";
import { parseBackup } from "../../src/backup/archive";
import { DeviceError } from "../../src/drivers/types";
import { opsDeps } from "../../src/ops/deps";
import { OpError } from "../../src/ops/common";
import { backup } from "../../src/ops/backup";
import { newSession, sha256Hex } from "../../src/ops/session";
import { makeCtx, MAC } from "./fake-driver";
import { PASS, journal, oursFlash, useOps } from "./setup";

useOps();

describe("backup", () => {
  it("reads twice, seals, saves, and records the saved hash", async () => {
    const d = oursFlash();
    const t = makeCtx();
    const s = newSession();
    const saved: { name: string; bytes: Uint8Array }[] = [];
    const b = await backup(
      d,
      {
        passphrase: PASS,
        save: (name, bytes) => {
          saved.push({ name, bytes: bytes.slice() });
          return Promise.resolve();
        },
      },
      s,
      t.ctx,
    );
    expect(d.calls[0]).toBe("identify");
    expect(t.ui.titles()[0]).toBe("Back up this device");
    expect(d.reads).toBe(2);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.name).toMatch(/-aabb01-.*\.embackup$/);
    expect(b.savedSha256).toBe(await sha256Hex(saved[0]?.bytes ?? new Uint8Array()));
    expect(s.current("xiao-esp32s3", MAC)).toBe(b);
    expect(d.wrote()).toBe(false);
    expect(journal()).toBeNull();
    const deps = opsDeps();
    const back = await parseBackup(
      deps.em,
      "xiao-esp32s3",
      saved[0]?.bytes ?? new Uint8Array(),
      PASS,
      deps.envelope,
    );
    expect(back.files.get("lfs.bin")).toEqual(b.files.get("lfs.bin"));
    expect(back.files.get("full.bin")).toEqual(d.flash);
  });

  it("ends the read step before the save dialog opens, and logs the name it chose", async () => {
    const d = oursFlash();
    const t = makeCtx();
    const events: string[] = [];
    t.ctx.endStep = () => events.push("end step");
    t.ctx.progress = (p) => events.push(`progress ${p.step}`);
    await backup(
      d,
      {
        passphrase: PASS,
        save: () => {
          events.push("save dialog");
          return Promise.resolve("my-own-name.embackup");
        },
      },
      newSession(),
      t.ctx,
    );
    expect(events.indexOf("end step")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("end step")).toBeLessThan(events.indexOf("save dialog"));
    const saved = t.logs.find((l) => l.text.startsWith("Saved "));
    expect(saved?.text).toMatch(/^Saved my-own-name\.embackup, sha256 [0-9a-f]{64}$/);
    expect(t.logs.at(-1)?.text).toContain("Disconnect, or press RST, to start it");
  });

  it("refuses when the two reads differ and keeps nothing", async () => {
    const d = oursFlash();
    d.corruptReadNumber = 2;
    const s = newSession();
    const save = vi.fn(() => Promise.resolve());
    await expect(backup(d, { passphrase: PASS, save }, s, makeCtx().ctx)).rejects.toMatchObject({
      code: "E_UNSTABLE_READ",
    });
    expect(s.backups).toHaveLength(0);
    expect(save).not.toHaveBeenCalled();
  });

  it("asks for explicit consent to a plain tar and shows the warning", async () => {
    const d = oursFlash();
    const t = makeCtx();
    const saved: string[] = [];
    await backup(
      d,
      { passphrase: null, save: (n) => (saved.push(n), Promise.resolve()) },
      newSession(),
      t.ctx,
    );
    expect(t.ui.asked[1]?.body).toContain("an unencrypted backup contains this node's private key");
    expect(saved[0]).toMatch(/-PLAINTEXT\.tar$/);
  });

  it("stops without reading when the plain tar is declined", async () => {
    const d = oursFlash();
    const t = makeCtx();
    t.ui.decline = ["without a passphrase"];
    await expect(
      backup(d, { passphrase: null, save: () => Promise.resolve() }, newSession(), t.ctx),
    ).rejects.toMatchObject({ code: "E_CANCELLED" });
    expect(d.reads).toBe(0);
  });

  it("stops when the user declines the identity facts", async () => {
    const d = oursFlash();
    const t = makeCtx();
    t.ui.decline = ["Back up"];
    await expect(
      backup(d, { passphrase: PASS, save: () => Promise.resolve() }, newSession(), t.ctx),
    ).rejects.toBeInstanceOf(OpError);
    expect(d.calls).toEqual(["identify"]);
  });

  it("keeps the session backup when saving fails", async () => {
    const d = oursFlash();
    const s = newSession();
    await expect(
      backup(
        d,
        { passphrase: null, save: () => Promise.reject<undefined>(new Error("disk full")) },
        s,
        makeCtx().ctx,
      ),
    ).rejects.toThrow("disk full");
    expect(s.current("xiao-esp32s3", MAC)?.savedSha256).toBeNull();
  });

  it("rejects a weak passphrase before saving", async () => {
    const save = vi.fn(() => Promise.resolve());
    await expect(
      backup(oursFlash(), { passphrase: "short", save }, newSession(), makeCtx().ctx),
    ).rejects.toThrow();
    expect(save).not.toHaveBeenCalled();
  });

  it("surfaces a read failure and leaves the device alone", async () => {
    const d = oursFlash();
    d.failOn = { method: "read", error: new DeviceError("ESP_READ_FAILED", "untouched", "no") };
    await expect(
      backup(d, { passphrase: PASS, save: () => Promise.resolve() }, newSession(), makeCtx().ctx),
    ).rejects.toMatchObject({ code: "ESP_READ_FAILED" });
    expect(d.wrote()).toBe(false);
    expect(journal()).toBeNull();
  });

  it("honours abort between steps", async () => {
    const d = oursFlash();
    const t = makeCtx();
    t.ac.abort();
    await expect(
      backup(d, { passphrase: PASS, save: () => Promise.resolve() }, newSession(), t.ctx),
    ).rejects.toMatchObject({ code: "E_ABORTED" });
    expect(d.reads).toBe(0);
  });
});
