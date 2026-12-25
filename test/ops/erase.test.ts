import { describe, expect, it, vi } from "vitest";
import { DeviceError } from "../../src/drivers/types";
import { erase } from "../../src/ops/erase";
import { newSession } from "../../src/ops/session";
import { BOARD, BONDS, LFS } from "./esp-image";
import { MAC, makeCtx } from "./fake-driver";
import { PASS, journal, oursFlash, useOps } from "./setup";

useOps();

const blank = (d: Uint8Array, r: { addr: number; len: number }): boolean =>
  d.slice(r.addr, r.addr + r.len).every((b) => b === 0xff);

describe("erase", () => {
  it("takes a session backup first, then erases and resets", async () => {
    const d = oursFlash();
    const before = d.flash.slice(LFS.addr, LFS.addr + LFS.len);
    const s = newSession();
    const t = makeCtx();
    await erase(d, { files: ["lfs.bin", "bond.bin"] }, s, t.ctx);
    expect(d.calls).toEqual(["identify", "read", "read", "eraseData", "reset"]);
    expect(blank(d.flash, LFS)).toBe(true);
    expect(blank(d.flash, BONDS)).toBe(true);
    expect(s.current(BOARD, MAC)?.files.get("lfs.bin")).toEqual(before);
    expect(t.ui.asked.at(-1)?.typed).toBe("ERASE");
    expect(journal()).toBeNull();
  });

  it("a board that does not restart after it is a warning, not a failure", async () => {
    const d = oursFlash();
    d.failOn = {
      method: "reset",
      error: new DeviceError("ESP_RESET_FAILED", "interrupted", "Reset: no answer."),
    };
    const t = makeCtx();
    await erase(d, { files: ["bond.bin"] }, newSession(), t.ctx);
    expect(journal()).toBeNull();
    const warn = t.logs.filter((l) => l.level === "warn").map((l) => l.text);
    expect(warn.at(-1)).toContain("Erased and checked, but the board did not restart. Press RST");
  });

  it("does not erase when the typed confirm is declined (the backup stays)", async () => {
    const d = oursFlash();
    const s = newSession();
    const t = makeCtx();
    t.ui.decline = ["Erase now"];
    await expect(erase(d, { files: ["lfs.bin"] }, s, t.ctx)).rejects.toMatchObject({
      code: "E_CANCELLED",
    });
    expect(d.wrote()).toBe(false);
    expect(s.current(BOARD, MAC)).not.toBeNull();
  });

  it("offers to save the safety backup when given a way to", async () => {
    const d = oursFlash();
    const save = vi.fn(() => Promise.resolve());
    const t = makeCtx();
    // No passphrase: a plaintext save, only after the plaintext warning.
    await erase(d, { files: ["lfs.bin"], passphrase: null, save }, newSession(), t.ctx);
    expect(t.ui.titles()).toContain("Save without a passphrase?");
    expect(save).toHaveBeenCalledTimes(1);
    expect((save.mock.calls[0] as unknown as [string])[0]).toContain("PLAINTEXT");
    save.mockClear();
    const n = makeCtx();
    n.ui.decline = ["Save without a passphrase"];
    await expect(
      erase(oursFlash(), { files: ["lfs.bin"], passphrase: null, save }, newSession(), n.ctx),
    ).rejects.toMatchObject({ code: "E_CANCELLED" });
    expect(save).not.toHaveBeenCalled();
    const s = newSession();
    await erase(oursFlash(), { files: ["lfs.bin"], passphrase: PASS, save }, s, makeCtx().ctx);
    expect(save).toHaveBeenCalledTimes(1);
    expect(s.current(BOARD, MAC)?.savedSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("does not save when the offer is declined", async () => {
    const save = vi.fn(() => Promise.resolve());
    const t = makeCtx();
    t.ui.decline = ["Save the safety backup"];
    await erase(oursFlash(), { files: ["lfs.bin"], passphrase: PASS, save }, newSession(), t.ctx);
    expect(save).not.toHaveBeenCalled();
  });

  it("refuses files that cannot be erased alone, and an empty list", async () => {
    const d = oursFlash();
    await expect(
      erase(d, { files: ["full.bin"] }, newSession(), makeCtx().ctx),
    ).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
    });
    await expect(
      erase(d, { files: ["ext.bin"] }, newSession(), makeCtx().ctx),
    ).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
    });
    await expect(erase(d, { files: [] }, newSession(), makeCtx().ctx)).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
    });
    expect(d.calls).toEqual([]);
  });

  it("does not erase when the backup reads are unstable", async () => {
    const d = oursFlash();
    d.corruptReadNumber = 2;
    await expect(
      erase(d, { files: ["lfs.bin"] }, newSession(), makeCtx().ctx),
    ).rejects.toMatchObject({
      code: "E_UNSTABLE_READ",
    });
    expect(d.wrote()).toBe(false);
  });

  it("surfaces a device error after the erase began", async () => {
    const d = oursFlash();
    d.failOn = {
      method: "eraseData",
      error: new DeviceError("ESP_ERASE_FAILED", "interrupted", "boom"),
    };
    const err = await erase(d, { files: ["lfs.bin"] }, newSession(), makeCtx().ctx).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ code: "ESP_ERASE_FAILED", state: "interrupted" });
    expect(JSON.parse(journal() ?? "{}")).toMatchObject({ op: "erase", step: "erase" });
  });

  it("honours abort before writing", async () => {
    const d = oursFlash();
    const t = makeCtx();
    t.ui.confirm = (r) => {
      t.ui.asked.push(r);
      if (r.typed !== undefined) t.ac.abort();
      return Promise.resolve(true);
    };
    await expect(erase(d, { files: ["lfs.bin"] }, newSession(), t.ctx)).rejects.toMatchObject({
      code: "E_ABORTED",
    });
    expect(d.wrote()).toBe(false);
  });
});
