// A bootloader Board-ID em-web does not know: a typed word before any write, and release images
// only. Through the real driver and em-web on the simulated board.
import { describe, expect, it, vi } from "vitest";
import { useFastClock } from "../fast-clock";
import { nrfBoardHints } from "../../src/drivers/nrf52/hints";
import { OpError } from "../../src/ops/common";
import { erase } from "../../src/ops/erase";
import { flash } from "../../src/ops/flash";
import { otafixFinish, otafixUpdate } from "../../src/ops/otafix";
import { restore } from "../../src/ops/restore";
import type { ImageSource } from "../../src/ops/types";
import { NrfRig, RAK, STOCK_ID } from "./nrf-rig";
import { PASS, useOps } from "./setup";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

useOps();
useFastClock();

const UNKNOWN_ID = "Some-Unlisted-Board-v1";

async function rig(bootBoardId = UNKNOWN_ID): Promise<NrfRig> {
  const r = new NrfRig({ bootBoardId, model: bootBoardId === STOCK_ID ? "RAK4631" : "Unlisted" });
  await r.sign();
  return r;
}

const localFile: ImageSource = {
  verified: false,
  name: "mine.uf2",
  bytes: new Uint8Array(512),
  acknowledged: true,
};

function install(r: NrfRig, image: ImageSource = r.images.app): Promise<void> {
  return flash(r.driver(), { image, role: "companion", keepData: true }, r.session, r.ctx().ctx);
}

async function code(p: Promise<unknown>): Promise<string> {
  const e: unknown = await p.then(
    () => null,
    (x: unknown) => x,
  );
  if (!(e instanceof OpError)) throw new Error("expected an OpError");
  return e.code;
}

describe("a bootloader Board-ID the page does not know", () => {
  it("is in the identity only when unknown", async () => {
    const r = await rig();
    expect((await r.driver().identify(r.ctx().ctx)).unknownBootloader).toBe(UNKNOWN_ID);
    const known = await rig(STOCK_ID);
    const id = await known.driver().identify(known.ctx().ctx);
    expect("unknownBootloader" in id).toBe(false);
  });

  it("needs a typed word before an erase, and declining writes nothing", async () => {
    const r = await rig();
    r.decline = ["Erase data"];
    expect(await code(erase(r.driver(), { files: ["lfs.bin"] }, r.session, r.ctx().ctx))).toBe(
      "E_CANCELLED",
    );
    expect(r.confirms).toEqual([{ title: "Erase data", typed: "UNKNOWN" }]);
    expect(r.bodies[0]).toContain(`Board-ID ("${UNKNOWN_ID}")`);
    expect(r.bodies[0]).toContain("nothing has been written");
    expect(r.bodies[0]).toContain(
      `The board then stays in its bootloader; to start its app again, press ${nrfBoardHints(RAK).reset ?? ""} once.`,
    );
    expect(r.fb.dfus).toEqual([]);
  });

  it("says the data may be incomplete when a restore was cut short, maint still running", async () => {
    const r = await rig();
    const d = r.driver();
    const archive = await r.backup(d);
    r.fb.regions.get(1)?.fill(0x11, 0, 8192);
    r.fb.regions.get(2)?.fill(0x11, 0, 8192);
    const request = {
      archive,
      passphrase: PASS,
      mode: "data-only",
      app: "keep",
      cloneIdentity: false,
    } as const;
    const stop = new AbortController();
    const t = r.ctx(stop.signal).ctx;
    const ctx = {
      ...t,
      progress: (p: Parameters<typeof t.progress>[0]) => {
        if (p.step === "Writing bond.bin" && p.done >= 1) stop.abort();
      },
    };
    await expect(restore(d, request, r.session, ctx)).rejects.toThrow("finish the restore");
    expect(d.mode).toBe("maint");

    // The same connection again, and a new one (the page was reloaded).
    for (const again of [d, r.driver()]) {
      r.confirms.length = 0;
      r.bodies.length = 0;
      r.decline = ["Restore a backup"];
      expect(await code(restore(again, request, r.session, r.ctx().ctx))).toBe("E_CANCELLED");
      expect(r.confirms).toEqual([{ title: "Restore a backup", typed: "UNKNOWN" }]);
      expect(r.bodies[0]).toContain("this run has written nothing yet");
      expect(r.bodies[0]).toContain("may be incomplete until a restore finishes");
      expect(r.bodies[0]).not.toContain("nothing has been written");
    }
  });

  it("needs a typed word before a backup", async () => {
    const r = await rig();
    r.decline = ["Back up"];
    await expect(r.backup(r.driver())).rejects.toThrow(OpError);
    expect(r.confirms).toEqual([{ title: "Back up this device", typed: "UNKNOWN" }]);
    expect(r.fb.dfus).toEqual([]);
  });

  it("needs a typed word before an install, in the one confirm", async () => {
    const r = await rig();
    r.fb.appArea.fill(0xff);
    r.fb.dataAnswers = [{ from: "hand" }];
    r.decline = ["Install firmware"];
    expect(await code(install(r))).toBe("E_CANCELLED");
    expect(r.confirms).toEqual([{ title: "Install firmware", typed: "UNKNOWN" }]);
    expect(r.bodies[0]).toContain(UNKNOWN_ID);
    expect(r.fb.dfus).toEqual([]);
  });

  it("installs a release image once confirmed", async () => {
    const r = await rig();
    r.fb.appArea.fill(0xff);
    r.fb.dataAnswers = [{ from: "hand" }];
    await install(r);
    expect(r.dfuNames()).toEqual(["release-app"]);
  });

  it("asks for no word with a known Board-ID", async () => {
    const r = await rig(STOCK_ID);
    r.fb.appArea.fill(0xff);
    r.fb.dataAnswers = [{ from: "hand" }];
    r.decline = ["Install firmware"];
    await code(install(r));
    r.decline = ["Erase data"];
    await code(erase(r.driver(), { files: ["lfs.bin"] }, r.session, r.ctx().ctx));
    expect(r.confirms.filter((c) => c.typed !== undefined)).toEqual([]);
    expect(r.confirms.map((c) => c.title)).toContain("Erase data");
    expect(r.bodies.join()).not.toContain("does not know this bootloader");
  });

  it("refuses a local file to install before asking anything", async () => {
    const r = await rig();
    r.fb.appArea.fill(0xff);
    expect(await code(install(r, localFile))).toBe("E_BOOTLOADER");
    expect(r.confirms).toEqual([]);
    expect(r.fb.dfus).toEqual([]);
  });

  it("refuses a local file as a restore's app before asking anything", async () => {
    const r = await rig();
    const archive = await r.backup(r.driver());
    r.confirms.length = 0;
    const sent = r.fb.dfus.length;
    const p = restore(
      r.driver(),
      { archive, passphrase: PASS, mode: "data-only", app: localFile, cloneIdentity: false },
      r.session,
      r.ctx().ctx,
    );
    expect(await code(p)).toBe("E_BOOTLOADER");
    expect(r.confirms).toEqual([]);
    expect(r.fb.dfus).toHaveLength(sent);
  });

  it.each([
    ["update", otafixUpdate],
    ["finish", otafixFinish],
  ])(
    "refuses a local file as the app of a bootloader %s before asking anything",
    async (_n, op) => {
      const r = await rig();
      const p = op(
        r.driver(),
        {
          updater: r.images.updater,
          wipe: r.images.wipe,
          install: localFile,
          after: "restore",
          passphrase: PASS,
          save: () => Promise.resolve(),
        },
        r.session,
        r.ctx().ctx,
      );
      expect(await code(p)).toBe("E_BOOTLOADER");
      expect(r.confirms).toEqual([]);
      expect(r.fb.dfus).toEqual([]);
    },
  );

  it("restores the node's own saved app, but not another node's", async () => {
    const a = await rig();
    const archive = await a.backup(a.driver());
    const request = {
      archive,
      passphrase: PASS,
      mode: "data-only",
      app: "backup",
      cloneIdentity: true,
    } as const;

    await restore(a.driver(), request, a.session, a.ctx().ctx);

    const other = await rig();
    other.fb.deviceId = Uint8Array.from([9, 9, 9, 9, 9, 9, 9, 9]);
    const before = other.regions();
    const app = other.fb.appArea.slice();
    expect(await code(restore(other.driver(), request, other.session, other.ctx().ctx))).toBe(
      "E_BOOTLOADER",
    );
    expect(other.regions()).toEqual(before);
    expect(other.fb.appArea).toEqual(app);
  });
});
