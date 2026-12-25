import { describe, expect, it } from "vitest";
import { recover } from "../../src/ops/recover";
import { newSession } from "../../src/ops/session";
import { FakeEsp, makeCtx } from "./fake-driver";
import { archiveOf, journal, oursFlash, useOps } from "./setup";
import { DeviceError } from "../../src/drivers/types";
import { boards, boardText, packArchive } from "../../src/wasm/em";
import { BOARD } from "./esp-image";

useOps();

describe("recover", () => {
  it("erases the chip, writes full.bin (no pre-read, no second full read), resets", async () => {
    const src = oursFlash(5);
    const { bytes } = await archiveOf(src);
    const bricked = new FakeEsp(new Uint8Array(src.flash.length).fill(0x13));
    const t = makeCtx();
    await recover(bricked, { archive: bytes, passphrase: null }, newSession(), t.ctx);
    expect(bricked.flash).toEqual(src.flash);
    // writeData verifies what it writes; the chip was just erased, so it skips the pre-read.
    expect(bricked.calls).toEqual(["identify", "eraseChip", "writeData", "reset"]);
    expect(bricked.writeOptions).toEqual([{ skipPreRead: true }]);
    expect(t.ui.asked.at(-1)?.typed).toBe("RECOVER");
    expect(t.ui.titles()).toContain("Unencrypted backup");
    expect(journal()).toBeNull();
  });

  it("a board that does not restart after it is a warning, not a failure", async () => {
    const d = oursFlash(5);
    const { bytes } = await archiveOf(d);
    d.failOn = {
      method: "reset",
      error: new DeviceError("ESP_RESET_FAILED", "interrupted", "Reset: no answer."),
    };
    const t = makeCtx();
    await recover(d, { archive: bytes, passphrase: null }, newSession(), t.ctx);
    expect(journal()).toBeNull();
    const warn = t.logs.filter((l) => l.level === "warn").map((l) => l.text);
    expect(warn.at(-1)).toContain(
      "Recovered and checked, but the board did not restart. Press RST",
    );
  });

  it("refuses a backup from another device before erasing anything", async () => {
    const { bytes } = await archiveOf(oursFlash(5));
    const other = oursFlash(9);
    other.mac = "AABBCCDDEEFF";
    await expect(
      recover(other, { archive: bytes, passphrase: null }, newSession(), makeCtx().ctx),
    ).rejects.toMatchObject({ code: "E_DEVICE_MISMATCH" });
    expect(other.wrote()).toBe(false);
  });

  it("refuses a backup without a complete full.bin", async () => {
    const b = boards().find((x) => x.name === BOARD);
    if (b === undefined) throw new Error("board");
    const files: Record<string, Uint8Array> = {
      "board.txt": new TextEncoder().encode(boardText(BOARD, "t", "3CDC75AABB01")),
    };
    for (const f of b.backupFiles)
      if (f.name !== "full.bin") files[f.name] = new Uint8Array(f.size);
    const d = oursFlash();
    await expect(
      recover(
        d,
        { archive: packArchive(BOARD, files), passphrase: null },
        newSession(),
        makeCtx().ctx,
      ),
    ).rejects.toMatchObject({ code: "E_BAD_BACKUP" });
    expect(d.wrote()).toBe(false);
  });

  it("does nothing when the typed confirm is declined", async () => {
    const { bytes } = await archiveOf(oursFlash(5));
    const d = oursFlash(9);
    const t = makeCtx();
    t.ui.decline = ["Erase the whole chip"];
    await expect(
      recover(d, { archive: bytes, passphrase: null }, newSession(), t.ctx),
    ).rejects.toMatchObject({ code: "E_CANCELLED" });
    expect(d.wrote()).toBe(false);
  });

  it("says what to do when the write fails after the erase", async () => {
    const { bytes } = await archiveOf(oursFlash(5));
    const d = oursFlash(5);
    d.failOn = {
      method: "writeData",
      error: new DeviceError("ESP_WRITE_FAILED", "interrupted", "lost"),
    };
    const err = await recover(
      d,
      { archive: bytes, passphrase: null },
      newSession(),
      makeCtx().ctx,
    ).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "ESP_WRITE_FAILED", state: "interrupted" });
    expect(JSON.parse(journal() ?? "{}")).toMatchObject({ op: "recover", step: "write" });
  });

  it("fails verification when the chip does not hold what was written", async () => {
    const { bytes } = await archiveOf(oursFlash(5));
    const d = oursFlash(5);
    d.dropWrites = true;
    await expect(
      recover(d, { archive: bytes, passphrase: null }, newSession(), makeCtx().ctx),
    ).rejects.toMatchObject({ code: "VERIFY_FAILED", state: "interrupted" });
  });
});
