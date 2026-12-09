// The operations on an nRF54L15: the real Nrf54 driver in front of the fake SWD target.
import { describe, expect, it, vi } from "vitest";
import { localImage, type VerifiedImage } from "../../src/catalog/manifest";
import { Nrf54 } from "../../src/drivers/nrf54/driver";
import { DeviceError } from "../../src/drivers/types";
import { backup } from "../../src/ops/backup";
import { OpError } from "../../src/ops/common";
import { erase } from "../../src/ops/erase";
import { flash } from "../../src/ops/flash";
import { recover } from "../../src/ops/recover";
import { restore } from "../../src/ops/restore";
import { newSession, type MemorySession } from "../../src/ops/session";
import { boards } from "../../src/wasm/em";
import type { BoardInfo } from "../../src/wasm/types";
import { FakeProbe, FakeTarget } from "../drivers/nrf54/fake-dap";
import { hexOf, pattern } from "../drivers/nrf54/helpers";
import { makeCtx } from "./fake-driver";
import { PASS, journal, useOps } from "./setup";
import { verified } from "./verified";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

useOps();

const BOARD = "xiao-nrf54l15";
const BOND = 0x14_a000;
const BOND_LEN = 0x4000;
const LFS = 0x14_e000;
const LFS_LEN = 0x1_7000;
const FULL_LEN = 0x16_5000;
const DEVICE = "0123456789ABCDEF"; // the fake target's FICR DEVICEID

function info(): BoardInfo {
  const b = boards().find((x) => x.name === BOARD);
  if (b === undefined) throw new Error("board missing");
  return b;
}

/** A node with an app, bonds and /lfs the tests can recognise. */
function target(seed = 1): FakeTarget {
  const t = new FakeTarget();
  t.rram.set(pattern(0x3000, seed), 0);
  t.rram.set(pattern(BOND_LEN, seed + 10), BOND);
  t.rram.set(pattern(LFS_LEN, seed + 20), LFS);
  return t;
}

function driver(t: FakeTarget): Nrf54 {
  const probe = new FakeProbe(t);
  return new Nrf54(info(), {
    getDevice: () => Promise.resolve(probe),
    timing: { pollMs: 1, eraseAllTimeoutMs: 50 },
    sleep: () => Promise.resolve(),
  });
}

const slice = (b: Uint8Array, addr: number, len: number): Uint8Array => b.slice(addr, addr + len);

/** A plain-tar backup of `t` and the session that holds it. */
async function archiveOf(t: FakeTarget): Promise<{ bytes: Uint8Array; session: MemorySession }> {
  const session = newSession();
  const saved: Uint8Array[] = [];
  await backup(
    driver(t),
    {
      passphrase: null,
      save: (_n, b) => {
        saved.push(b.slice());
        return Promise.resolve();
      },
    },
    session,
    makeCtx().ctx,
  );
  const bytes = saved[0];
  if (bytes === undefined) throw new Error("nothing saved");
  return { bytes, session };
}

const APP_SPAN = { addr: 0, data: pattern(0x1800, 99) };
const RELEASE_HEX = hexOf([APP_SPAN]);

async function release(
  over: { board?: string | null; kind?: string; bytes?: Uint8Array } = {},
): Promise<VerifiedImage> {
  const [img] = await verified([
    {
      path: "xiao-nrf54l15_companion.hex",
      bytes: over.bytes ?? RELEASE_HEX,
      kind: over.kind ?? "nrf54-hex",
      board: over.board === undefined ? BOARD : over.board,
      role: "companion",
    },
  ]);
  if (img === undefined) throw new Error("no image");
  return img;
}

describe("backup on nRF54L15", () => {
  it("reads lfs, bond and full twice, keeps them in the session, saves, restarts the node", async () => {
    const t = target();
    const d = driver(t);
    const s = newSession();
    const tc = makeCtx();
    const saved: string[] = [];
    const b = await backup(
      d,
      { passphrase: PASS, save: (n) => (saved.push(n), Promise.resolve()) },
      s,
      tc.ctx,
    );
    expect(b.deviceId).toBe(DEVICE);
    expect([...b.files.keys()].sort()).toEqual(["bond.bin", "full.bin", "lfs.bin"]);
    expect(b.files.get("bond.bin")).toEqual(slice(t.rram, BOND, BOND_LEN));
    expect(b.files.get("full.bin")).toEqual(slice(t.rram, 0, FULL_LEN));
    expect(saved).toHaveLength(1);
    expect(s.current(BOARD, DEVICE)).toBe(b);
    expect(t.log.sysResets).toBe(1);
    expect(t.log.commits).toBe(0);
    expect(journal()).toBeNull();
  });

  it("refuses a locked chip: no device id, nothing read", async () => {
    const t = target();
    t.locked = true;
    await expect(
      backup(
        driver(t),
        { passphrase: PASS, save: () => Promise.resolve() },
        newSession(),
        makeCtx().ctx,
      ),
    ).rejects.toMatchObject({ code: "E_NO_DEVICE_ID" });
  });
});

describe("flash on nRF54L15", () => {
  it("installs a release HEX keeping data, after a session backup", async () => {
    const t = target();
    const { session } = await archiveOf(t);
    const before = t.rram.slice();
    const d = driver(t);
    const tc = makeCtx();
    await flash(d, { image: await release(), role: "companion", keepData: true }, session, tc.ctx);
    expect(slice(t.rram, 0, 0x1800)).toEqual(APP_SPAN.data);
    // The rest of the touched sector is padded with 0xFF; the data windows are untouched.
    expect(t.rram.slice(0x1800, 0x2000).every((x) => x === 0xff)).toBe(true);
    expect(slice(t.rram, 0x2000, 0x1000)).toEqual(slice(before, 0x2000, 0x1000));
    expect(slice(t.rram, BOND, BOND_LEN)).toEqual(slice(before, BOND, BOND_LEN));
    expect(slice(t.rram, LFS, LFS_LEN)).toEqual(slice(before, LFS, LFS_LEN));
    expect(tc.ui.titles()).toEqual(["Install firmware"]);
    expect(t.log.sysResets).toBe(2); // the backup's and the flash's
    expect(journal()).toBeNull();
  });

  it("requires a backup even for a verified release with keepData (Addendum 10)", async () => {
    const t = target();
    const before = t.rram.slice();
    const err = await flash(
      driver(t),
      { image: await release(), role: "companion", keepData: true },
      newSession(),
      makeCtx().ctx,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpError);
    expect((err as OpError).code).toBe("E_NO_BACKUP");
    expect(t.rram).toEqual(before);
  });

  it("Start fresh erases bond and lfs after the install, with a confirm", async () => {
    const t = target();
    const { session } = await archiveOf(t);
    const tc = makeCtx();
    await flash(
      driver(t),
      { image: await release(), role: "companion", keepData: false },
      session,
      tc.ctx,
    );
    expect(slice(t.rram, 0, 0x1800)).toEqual(APP_SPAN.data);
    expect(slice(t.rram, BOND, BOND_LEN).every((x) => x === 0xff)).toBe(true);
    expect(slice(t.rram, LFS, LFS_LEN).every((x) => x === 0xff)).toBe(true);
    expect(tc.ui.titles()).toEqual(["Install firmware"]);
    expect(tc.ui.asked[0]?.body).toContain("Erase contacts and identity");
  });

  it("refuses an image of another kind or board before writing", async () => {
    const t = target();
    const { session } = await archiveOf(t);
    const before = t.rram.slice();
    for (const over of [{ kind: "esp-merged" }, { board: "heltec-t1" }]) {
      await expect(
        flash(
          driver(t),
          { image: await release(over), role: "companion", keepData: true },
          session,
          makeCtx().ctx,
        ),
      ).rejects.toBeInstanceOf(OpError);
    }
    expect(t.rram).toEqual(before);
  });

  it("refuses a release HEX that reaches a data window while keeping data", async () => {
    const t = target();
    const { session } = await archiveOf(t);
    const before = t.rram.slice();
    const hex = hexOf([APP_SPAN, { addr: BOND, data: pattern(64, 5) }]);
    await expect(
      flash(
        driver(t),
        { image: await release({ bytes: hex }), role: "companion", keepData: true },
        session,
        makeCtx().ctx,
      ),
    ).rejects.toMatchObject({ code: "E_PLAN_OVERWRITES_DATA" });
    expect(t.rram).toEqual(before);
  });

  it("refuses a locked chip and says why", async () => {
    const t = target();
    t.locked = true;
    await expect(
      flash(
        driver(t),
        { image: await release(), role: "companion", keepData: true },
        newSession(),
        makeCtx().ctx,
      ),
    ).rejects.toMatchObject({ code: "E_NO_DEVICE_ID" });
  });

  describe("a local HEX file", () => {
    const local = (bytes: Uint8Array) => localImage("mine.hex", bytes, true);

    it("is checked by em-web, confirmed as unverified, then installed", async () => {
      const t = target();
      const { session } = await archiveOf(t);
      const tc = makeCtx();
      await flash(
        driver(t),
        { image: local(RELEASE_HEX), role: null, keepData: true },
        session,
        tc.ctx,
      );
      expect(slice(t.rram, 0, 0x1800)).toEqual(APP_SPAN.data);
      expect(tc.ui.titles()).toEqual(["Install firmware"]);
      expect(tc.ui.asked[0]?.body).toContain("Install an unverified file");
    });

    it("overlapping a data window is refused while keeping data", async () => {
      const t = target();
      const { session } = await archiveOf(t);
      const before = t.rram.slice();
      const hex = hexOf([APP_SPAN, { addr: LFS, data: pattern(32, 8) }]);
      const tc = makeCtx();
      const err = await flash(
        driver(t),
        { image: local(hex), role: null, keepData: true },
        session,
        tc.ctx,
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OpError);
      // em-web itself refuses a HEX that reaches the data windows; the ops refuse before any write.
      expect((err as OpError).code).toBe("E_REFUSED");
      expect(t.rram).toEqual(before);
      expect(tc.ui.titles()).toEqual([]);
    });

    it("overlapping a data window is still refused with Start fresh: the driver only writes the app area", async () => {
      const t = target();
      const { session } = await archiveOf(t);
      const before = t.rram.slice();
      const hex = hexOf([APP_SPAN, { addr: LFS, data: pattern(32, 8) }]);
      await expect(
        flash(
          driver(t),
          { image: local(hex), role: null, keepData: false },
          session,
          makeCtx().ctx,
        ),
      ).rejects.toBeInstanceOf(OpError);
      expect(t.rram).toEqual(before);
    });

    it("not acknowledged is refused; garbage is refused", async () => {
      const t = target();
      const { session } = await archiveOf(t);
      await expect(
        flash(
          driver(t),
          {
            image: {
              verified: false,
              name: "x.hex",
              bytes: RELEASE_HEX,
              acknowledged: false as never,
            },
            role: null,
            keepData: true,
          },
          session,
          makeCtx().ctx,
        ),
      ).rejects.toMatchObject({ code: "E_NOT_ACKNOWLEDGED" });
      await expect(
        flash(
          driver(t),
          { image: local(new TextEncoder().encode("not a hex file")), role: null, keepData: true },
          session,
          makeCtx().ctx,
        ),
      ).rejects.toBeInstanceOf(OpError);
    });
  });
});

describe("restore on nRF54L15", () => {
  it("full: takes a safety backup, writes full.bin, verifies, resets", async () => {
    const src = target(3);
    const { bytes } = await archiveOf(src);
    const t = target(4); // same device, other contents
    const before = t.rram.slice();
    const s = newSession();
    await restore(
      driver(t),
      { archive: bytes, passphrase: null, mode: "full", app: "backup", cloneIdentity: false },
      s,
      makeCtx().ctx,
    );
    expect(slice(t.rram, 0, FULL_LEN)).toEqual(slice(src.rram, 0, FULL_LEN));
    expect(s.current(BOARD, DEVICE)?.files.get("full.bin")).toEqual(slice(before, 0, FULL_LEN));
    expect(t.log.sysResets).toBe(1);
  });

  it("data-only: writes bond then lfs and leaves the app", async () => {
    const src = target(3);
    const { bytes } = await archiveOf(src);
    const t = target(4);
    const app = slice(t.rram, 0, 0x3000);
    await restore(
      driver(t),
      { archive: bytes, passphrase: null, mode: "data-only", app: "keep", cloneIdentity: false },
      newSession(),
      makeCtx().ctx,
    );
    expect(slice(t.rram, BOND, BOND_LEN)).toEqual(slice(src.rram, BOND, BOND_LEN));
    expect(slice(t.rram, LFS, LFS_LEN)).toEqual(slice(src.rram, LFS, LFS_LEN));
    expect(slice(t.rram, 0, 0x3000)).toEqual(app);
  });

  it("data-only with a release HEX installs it after the data", async () => {
    const { bytes } = await archiveOf(target(3));
    const t = target(4);
    await restore(
      driver(t),
      {
        archive: bytes,
        passphrase: null,
        mode: "data-only",
        app: await release(),
        cloneIdentity: false,
      },
      newSession(),
      makeCtx().ctx,
    );
    expect(slice(t.rram, 0, 0x1800)).toEqual(APP_SPAN.data);
  });

  it("refuses another device's backup without the clone option, writing nothing", async () => {
    const other = target(3);
    other.deviceId = [1, 2];
    const { bytes } = await archiveOf(other);
    const t = target(4);
    const before = t.rram.slice();
    await expect(
      restore(
        driver(t),
        { archive: bytes, passphrase: null, mode: "full", app: "backup", cloneIdentity: false },
        newSession(),
        makeCtx().ctx,
      ),
    ).rejects.toMatchObject({ code: "E_DEVICE_MISMATCH" });
    expect(t.rram).toEqual(before);
  });

  it("refuses a locked chip and points at Recover", async () => {
    const { bytes } = await archiveOf(target());
    const t = target();
    t.locked = true;
    await expect(
      restore(
        driver(t),
        { archive: bytes, passphrase: null, mode: "full", app: "backup", cloneIdentity: false },
        newSession(),
        makeCtx().ctx,
      ),
    ).rejects.toThrow(/Recover/);
  });
});

describe("erase on nRF54L15", () => {
  it("takes a safety backup, types ERASE, blanks the chosen file, resets", async () => {
    const t = target();
    const s = newSession();
    const tc = makeCtx();
    const lfs = slice(t.rram, LFS, LFS_LEN);
    const bond = slice(t.rram, BOND, BOND_LEN);
    await erase(driver(t), { files: ["lfs.bin"] }, s, tc.ctx);
    expect(slice(t.rram, LFS, LFS_LEN).every((x) => x === 0xff)).toBe(true);
    expect(slice(t.rram, BOND, BOND_LEN)).toEqual(bond);
    expect(s.current(BOARD, DEVICE)?.files.get("lfs.bin")).toEqual(lfs);
    expect(tc.ui.asked.at(-1)).toMatchObject({ title: "Erase now?", typed: "ERASE" });
    expect(t.log.sysResets).toBe(1);
  });

  it("refuses a file the board does not have", async () => {
    const t = target();
    await expect(
      erase(driver(t), { files: ["ext.bin"] }, newSession(), makeCtx().ctx),
    ).rejects.toMatchObject({ code: "E_BAD_REQUEST" });
  });
});

describe("recover on nRF54L15", () => {
  it("from a locked chip: ERASEALL, compare the id, write full.bin, reset", async () => {
    const src = target(3);
    const { bytes } = await archiveOf(src);
    const t = target(4);
    t.locked = true;
    const tc = makeCtx();
    await recover(driver(t), { archive: bytes, passphrase: null }, newSession(), tc.ctx);
    expect(t.locked).toBe(false);
    expect(t.log.eraseAllStarts).toBe(1);
    expect(slice(t.rram, 0, FULL_LEN)).toEqual(slice(src.rram, 0, FULL_LEN));
    expect(tc.ui.asked.at(-1)).toMatchObject({ typed: "RECOVER" });
    expect(tc.ui.asked.at(-1)?.body).toContain("locked");
    expect(journal()).toBeNull();
  });

  it("from a locked chip of another device: erases, then refuses to write", async () => {
    const other = target(3);
    other.deviceId = [1, 2];
    const { bytes } = await archiveOf(other);
    const t = target(4);
    t.locked = true;
    const err = await recover(
      driver(t),
      { archive: bytes, passphrase: null },
      newSession(),
      makeCtx().ctx,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpError);
    expect((err as OpError).code).toBe("E_DEVICE_MISMATCH");
    expect(t.log.eraseAllStarts).toBe(1);
    expect(t.rram.every((x) => x === 0xff)).toBe(true);
  });

  it("from an unlocked chip of another device: refused before the erase", async () => {
    const other = target(3);
    other.deviceId = [1, 2];
    const { bytes } = await archiveOf(other);
    const t = target(4);
    const before = t.rram.slice();
    await expect(
      recover(driver(t), { archive: bytes, passphrase: null }, newSession(), makeCtx().ctx),
    ).rejects.toMatchObject({ code: "E_DEVICE_MISMATCH" });
    expect(t.log.eraseAllStarts).toBe(0);
    expect(t.rram).toEqual(before);
  });

  it("an unlocked chip that will not start is erased and rewritten", async () => {
    const src = target(3);
    const { bytes } = await archiveOf(src);
    const t = target(4);
    await recover(driver(t), { archive: bytes, passphrase: null }, newSession(), makeCtx().ctx);
    expect(t.log.eraseAllStarts).toBe(1);
    expect(slice(t.rram, 0, FULL_LEN)).toEqual(slice(src.rram, 0, FULL_LEN));
  });

  it("declining the typed confirm leaves the chip alone", async () => {
    const { bytes } = await archiveOf(target(3));
    const t = target(4);
    t.locked = true;
    const tc = makeCtx();
    tc.ui.decline = ["Erase the whole chip"];
    await expect(
      recover(driver(t), { archive: bytes, passphrase: null }, newSession(), tc.ctx),
    ).rejects.toMatchObject({ code: "E_CANCELLED" });
    expect(t.log.eraseAllStarts).toBe(0);
    expect(t.locked).toBe(true);
  });

  it("with erase protection on, identify's error stops it before anything is erased", async () => {
    const { bytes } = await archiveOf(target(3));
    const t = target(4);
    t.locked = true;
    t.eraseProtect = true;
    const err = await recover(
      driver(t),
      { archive: bytes, passphrase: null },
      newSession(),
      makeCtx().ctx,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeviceError);
    expect((err as DeviceError).code).toBe("NRF54_ERASEPROTECT");
    expect(t.log.eraseAllStarts).toBe(0);
  });

  it("refuses a file that is not a backup before the erase", async () => {
    const t = target(4);
    t.locked = true;
    await expect(
      recover(
        driver(t),
        { archive: new Uint8Array(10), passphrase: null },
        newSession(),
        makeCtx().ctx,
      ),
    ).rejects.toBeDefined();
    expect(t.log.eraseAllStarts).toBe(0);
  });
});
