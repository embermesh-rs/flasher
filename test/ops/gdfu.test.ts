// A GDFU bootloader update through the same run as OTAFIX's, on the simulated board. em-web's GDFU
// rules are faked (test/ops/fake-gdfu.ts) and everything else is real. With an em-web that has the
// rules (EM_WEB_DIR), the fake is held to them and the runs go through them too.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useFastClock } from "../fast-clock";
import { argon2idRaw } from "../../src/backup/kdf-core";
import { GDFU_RISK_TEXT, noAppText } from "../../src/drivers/nrf52/hints";
import { DeviceError, type DataChoice } from "../../src/drivers/types";
import { OpError } from "../../src/ops/common";
import { setOpsDeps } from "../../src/ops/deps";
import {
  otafixFinish,
  otafixResumable,
  otafixUpdate,
  type OtafixFinishRequestNrf,
} from "../../src/ops/otafix";
import { journalRead, journalWrite, type JournalEntry } from "../../src/ops/session";
import * as realEm from "../../src/wasm/em";
import type { GdfuChecks } from "../../src/wasm/types";
import { fakeGdfu } from "./fake-gdfu";
import { GDFU_PIN, NrfRig, RAK, SD, STOCK_ID, infoText } from "./nrf-rig";
import { PASS, journal, useOps } from "./setup";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

useOps();
useFastClock();

/** The node was left without an app, so each retry asks which data to use: go on. */
const HAND: DataChoice = { from: "hand" };

beforeEach(() => {
  setOpsDeps({ envelope: { kdf: argon2idRaw }, em: { ...realEm, gdfu: fakeGdfu } });
});

const real = realEm.gdfu;
const useReal = (): void => {
  setOpsDeps({ envelope: { kdf: argon2idRaw }, em: realEm });
};

async function rig(o: ConstructorParameters<typeof NrfRig>[0] = {}): Promise<NrfRig> {
  const r = new NrfRig({ gdfu: true, ...o });
  await r.sign();
  return r;
}

/** A node that already has this GDFU version. */
const sameVersion = (): Promise<NrfRig> =>
  rig({ bootVersion: GDFU_PIN.version, bootBoardId: GDFU_PIN.boardId });

function request(r: NrfRig, o: Partial<OtafixFinishRequestNrf> = {}): OtafixFinishRequestNrf {
  return {
    updater: r.images.updater,
    wipe: r.images.wipe,
    install: r.images.app,
    after: "restore",
    passphrase: PASS,
    save: () => Promise.resolve(),
    ...o,
  };
}

const update = (r: NrfRig, o: Partial<OtafixFinishRequestNrf> = {}): Promise<void> =>
  otafixUpdate(r.driver(), request(r, o), r.session, r.ctx().ctx);
const finish = (r: NrfRig, o: Partial<OtafixFinishRequestNrf> = {}): Promise<void> =>
  otafixFinish(r.driver(), request(r, o), r.session, r.ctx().ctx);

async function failure(p: Promise<unknown>): Promise<OpError | DeviceError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof OpError || e instanceof DeviceError) return e;
    throw e;
  }
  throw new Error("expected a failure");
}

/** Stop a GDFU run at the double-press, then bring the board back into its bootloader. */
async function stoppedRun(r: NrfRig): Promise<OpError | DeviceError> {
  r.closeTap = true;
  const e = await failure(update(r));
  r.closeTap = false;
  r.inBle = false;
  r.fb.doubleTap();
  return e;
}

describe("nRF52 GDFU update", () => {
  it("runs the whole update and says LoRa, never Bluetooth update mode", async () => {
    const r = await rig();
    const before = r.regions();
    await update(r);
    expect(r.dfuNames()).toEqual(["maint", "updater", "maint", "wipe", "maint", "release-app"]);
    expect(r.regions()).toEqual(before);
    expect(r.fb.now).toBe("app");
    expect(journal()).toBeNull();
    expect(r.bodies[0]).toContain("915 MHz");
    expect(r.bodies[0]).toContain("LoRa radio");
    expect(r.taps[0]?.body).toContain(noAppText(RAK, "gdfu"));
    expect(r.taps[0]?.body).not.toContain("Bluetooth");
    expect(r.taps[0]?.body).not.toContain("OTAFIX");
  });

  it.each([
    ["another Board-ID", infoText("0.6.1", "Other", "RAK4631", SD), "E_GDFU_BOARD"],
    ["no SoftDevice line", infoText("0.6.1", GDFU_PIN.boardId), "E_GDFU_SD"],
    [
      "a newer GDFU",
      infoText("gdfu-2027.1.0", GDFU_PIN.boardId, "RAK4631", SD),
      "E_GDFU_NOT_NEWER",
    ],
    [
      "the same version",
      infoText(GDFU_PIN.version, GDFU_PIN.boardId, "RAK4631", SD),
      "E_GDFU_NOT_NEWER",
    ],
    ["an unreadable GDFU", infoText("gdfu-x", GDFU_PIN.boardId, "RAK4631", SD), "E_GDFU_VERSION"],
  ])("refuses %s before anything is written", async (_name, text, code) => {
    const r = await rig();
    r.fb.infoText = text;
    const e = await failure(update(r));
    expect(e.code).toBe("E_BOOTLOADER");
    expect(e.message).toContain(code);
    expect(r.dfuNames()).not.toContain("updater");
    expect(r.wipes).toBe(0);
  });

  it("reinstall lets the same version through, but not a newer one", async () => {
    const r = await sameVersion();
    await update(r, { reinstall: true });
    expect(r.updates).toBe(1);
    expect(r.fb.now).toBe("app");

    const newer = await rig({ bootVersion: "gdfu-2027.1.0", bootBoardId: GDFU_PIN.boardId });
    const e = await failure(update(newer, { reinstall: true }));
    expect(e.message).toContain("E_GDFU_NOT_NEWER");
    expect(newer.updates).toBe(0);
  });

  /** The line a run logs once the new bootloader's drive is read. */
  async function installedLine(r: NrfRig, o: Partial<OtafixFinishRequestNrf> = {}) {
    const t = r.ctx();
    await otafixUpdate(r.driver(), request(r, o), r.session, t.ctx);
    return t.logs.find((l) => l.text.startsWith("Bootloader is now"));
  }

  it("says after an upgrade that the drive cannot confirm the band", async () => {
    const line = await installedLine(await rig());
    expect(line?.level).toBe("info");
    expect(line?.text).toContain("the 915 MHz build that was sent cannot be confirmed");
    expect(line?.text).not.toContain("Reinstall");
  });

  it("warns after a same-version reinstall and says what to do", async () => {
    const line = await installedLine(await sameVersion(), { reinstall: true });
    expect(line?.level).toBe("warn");
    expect(line?.text).toContain("the 915 MHz build that was sent cannot be confirmed");
    expect(line?.text).toContain('run "Reinstall to change the radio band" again');
  });

  it("is refused with an em-web that has no GDFU rules", async () => {
    setOpsDeps({ envelope: { kdf: argon2idRaw }, em: { ...realEm, gdfu: null } });
    const r = await rig();
    const e = await failure(update(r));
    expect(e.code).toBe("E_UNSUPPORTED");
    expect(r.dfuNames()).toEqual([]);
  });

  it("refuses before the wipe when another board is picked after the update", async () => {
    const r = await rig();
    const before = r.regions();
    const become = r.fb.become.bind(r.fb);
    r.fb.become = (p) => {
      if (r.updates > 0)
        r.fb.deviceId = Uint8Array.of(0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54, 0x32, 0x10);
      become(p);
    };
    const e = await failure(update(r));
    expect(e.code).toBe("E_DEVICE_MISMATCH");
    expect(r.wipes).toBe(0);
    expect(r.regions()).toEqual(before);
    expect(journalRead()).toMatchObject({ boot: "gdfu", step: "check device" });
  });
});

describe("resuming a stopped bootloader update", () => {
  it("journals GDFU, and finishes it with GDFU's own check", async () => {
    const r = await rig();
    const e = await stoppedRun(r);
    expect(e.code).toBe("E_OTAFIX_PAUSED");
    expect(e.message).toContain("over the LoRa radio");
    expect(e.message).not.toContain("Bluetooth");
    const entry = journalRead();
    expect(entry).toMatchObject({ op: "otafix", boot: "gdfu" });
    expect(otafixResumable(entry, RAK, null, "gdfu")).toBe(true);
    expect(otafixResumable(entry, RAK, null, "otafix")).toBe(false);
    await finish(r);
    expect(r.wipes).toBe(1);
    expect(r.fb.now).toBe("app");
    expect(journal()).toBeNull();
  });

  it("does not finish a GDFU run as OTAFIX", async () => {
    const r = await rig();
    await stoppedRun(r);
    const other = new NrfRig();
    await other.sign();
    const e = await failure(finish(r, { updater: other.images.updater }));
    expect(e.code).toBe("E_REFUSED");
    expect(e.message).toContain("installing GDFU");
    expect(r.wipes).toBe(0);
  });

  it.each([
    ["an OTAFIX run", { op: "otafix", board: RAK, step: "updater" }],
    ["an entry from before GDFU", { op: "otafix", board: RAK, step: "double-press reset" }],
  ] satisfies [string, JournalEntry][])("does not finish %s as GDFU", async (_name, entry) => {
    const r = await sameVersion();
    r.fb.appArea.fill(0xff);
    r.fb.doubleTap();
    journalWrite(entry);
    expect(otafixResumable(journalRead(), RAK, null, "otafix")).toBe(true);
    expect(otafixResumable(journalRead(), RAK, null, "gdfu")).toBe(false);
    const e = await failure(finish(r));
    expect(e.code).toBe("E_REFUSED");
    expect(e.message).toContain("installing OTAFIX");
    expect(r.wipes).toBe(0);
  });

  /** A reinstall cut off while the updater was being sent. */
  async function cutOffReinstall(r: NrfRig): Promise<void> {
    const d = r.driver();
    const install = d.install.bind(d);
    d.install = (img, ctx) =>
      img.kind === "nrf-dfu" && img.label === "bootloader"
        ? Promise.reject(new DeviceError("DFU_FAILED", "interrupted", "cut off"))
        : install(img, ctx);
    await failure(otafixUpdate(d, request(r, { reinstall: true }), r.session, r.ctx().ctx));
  }

  it("cannot finish a reinstall whose updater was not fully sent", async () => {
    const r = await sameVersion();
    await cutOffReinstall(r);
    const entry = journalRead();
    expect(entry).toMatchObject({ boot: "gdfu", step: "updater", unsent: true });
    expect(otafixResumable(entry, RAK)).toBe(false);
    const e = await failure(finish(r));
    expect(e.code).toBe("E_REFUSED");
    expect(r.wipes).toBe(0);
  });

  it("keeps the unsent marker when a retry is cancelled before any write", async () => {
    const r = await sameVersion();
    await cutOffReinstall(r);
    const entry = journalRead();
    r.decline = ["Keep it on USB power"];
    r.fb.dataAnswers = [HAND];
    await failure(update(r, { reinstall: true }));
    expect(journalRead()).toEqual(entry);
    expect(otafixResumable(journalRead(), RAK)).toBe(false);
    expect((await failure(finish(r))).code).toBe("E_REFUSED");
    expect(r.updates).toBe(0);
    expect(r.wipes).toBe(0);
  });

  it("carries the unsent marker while a retry takes its backup", async () => {
    const r = await sameVersion();
    await cutOffReinstall(r);
    const o = request(r, { reinstall: true });
    const save = o.save;
    if (save === undefined) throw new Error("the request saves no backup");
    let during: ReturnType<typeof journalRead> = null;
    o.save = (...a: Parameters<typeof save>) => {
      during = journalRead();
      return save(...a);
    };
    r.fb.dataAnswers = [HAND];
    await otafixUpdate(r.driver(), o, r.session, r.ctx().ctx);
    expect(during).toMatchObject({ step: "save backup", unsent: true });
  });

  it("clears the unsent marker once a retry succeeds", async () => {
    const r = await sameVersion();
    await cutOffReinstall(r);
    r.fb.dataAnswers = [HAND];
    await update(r, { reinstall: true });
    expect(r.updates).toBe(1);
    expect(journal()).toBeNull();
  });

  it("still clears an entry without the marker when a run is cancelled", async () => {
    const r = await rig();
    journalWrite({ op: "otafix", board: RAK, step: "wipe", boot: "gdfu" });
    r.decline = ["Keep it on USB power"];
    await failure(update(r));
    expect(journal()).toBeNull();
  });

  it("can finish a reinstall once the updater was sent", async () => {
    const r = await sameVersion();
    r.closeTap = true;
    await failure(update(r, { reinstall: true }));
    expect(journalRead()?.unsent).toBeUndefined();
    expect(otafixResumable(journalRead(), RAK, null, "gdfu")).toBe(true);
  });

  it("does not read a journal that names a bootloader it does not know", () => {
    sessionStorage.setItem(
      "embermesh.journal",
      JSON.stringify({ op: "otafix", board: RAK, step: "wipe", boot: "other" }),
    );
    expect(journalRead()).toBeNull();
  });
});

describe("replacing one bootloader with another", () => {
  const onGdfu = async (): Promise<NrfRig> => {
    const r = new NrfRig();
    await r.sign();
    r.fb.infoText = infoText(GDFU_PIN.version, GDFU_PIN.boardId, "RAK4631", SD);
    return r;
  };

  it("stops before any write when OTAFIX was not chosen on a GDFU node", async () => {
    const r = await onGdfu();
    const e = await failure(update(r));
    expect(e.code).toBe("E_REFUSED");
    expect(e.message).toContain("Choose OTAFIX or GDFU");
    expect(r.bodies).toEqual([]);
    expect(r.dfuNames()).toEqual([]);
    expect(journal()).toBeNull();
  });

  it("says in the confirm which updates stop working", async () => {
    const back = await onGdfu();
    back.decline = ["Update the bootloader"];
    await failure(update(back, { replaceGdfu: true }));
    expect(back.bodies[0]).toContain("LoRa radio updates stop working");

    const forth = await rig();
    forth.decline = ["Update the bootloader"];
    await failure(update(forth));
    expect(forth.bodies[0]).toContain("Bluetooth updates stop working");
    expect(forth.bodies[0]).toContain(GDFU_RISK_TEXT);
  });

  it.skipIf(real === null)("goes back to OTAFIX with em-web's own otafixCheck", async () => {
    useReal();
    const r = await onGdfu();
    const before = r.regions();
    await update(r, { replaceGdfu: true });
    expect(r.updates).toBe(1);
    expect(r.regions()).toEqual(before);
    expect(r.fb.now).toBe("app");
  });

  it.skipIf(real === null)("goes to GDFU and back with em-web's own rules", async () => {
    useReal();
    const r = await rig();
    await update(r);
    expect(r.updates).toBe(1);
    expect(r.fb.now).toBe("app");
  });

  it("takes the package for the Board-ID identify reads (XIAO and XIAO Sense)", async () => {
    const r = await rig();
    const plain = r.images.updater;
    await r.sign({ boardId: "Other-Board", replacesBoardIds: [] });
    const other = r.images.updater;
    await update(r, { updater: other, otherUpdaters: [plain] });
    expect(r.updates).toBe(1);
  });

  it("refuses when the drive differs from the one the choices were made for", async () => {
    const r = await rig();
    const d = r.driver();
    await d.identify(r.ctx().ctx);
    r.fb.infoText = infoText("0.6.0", STOCK_ID, "RAK4631", SD);
    const e = await failure(otafixUpdate(d, request(r), r.session, r.ctx().ctx));
    expect(e.message).toContain("differs from the one read before");
    expect(r.dfuNames()).toEqual([]);
  });
});

/** The rules' answer: the plan, or the code of the refusal. */
function answer(f: () => unknown): unknown {
  try {
    return f() ?? "ok";
  } catch (e) {
    return e instanceof Error && "code" in e ? e.code : e;
  }
}

describe.skipIf(real === null)("the fake GDFU rules against em-web's", () => {
  const V = GDFU_PIN.version;
  const id = GDFU_PIN.boardId;
  const pin = { ...GDFU_PIN, softdevice: "S140 6.1.1", replacesBoardIds: [STOCK_ID] };
  const text = (version: string, boardId = id, sd: string | undefined = SD): string =>
    infoText(version, boardId, "RAK4631", sd);
  const cases: [string, string, string, object][] = [
    ["stock", RAK, text("0.6.1", STOCK_ID), pin],
    ["OTAFIX", RAK, text("0.9.2-OTAFIX2.3-BP1.4"), pin],
    ["no SoftDevice", RAK, infoText("0.6.1", id), pin],
    ["another SoftDevice", RAK, text("0.6.1", id, "S140 version 7.3.0"), pin],
    ["another Board-ID", RAK, text("0.6.1", "Other"), pin],
    ["another board", "xiao-esp32s3", text("0.6.1"), pin],
    ["the wrong app base", "xiao-nrf52840", text("0.6.1"), pin],
    ["another name", RAK, text("0.6.1"), { ...pin, name: "OTAFIX" }],
    ["a dirty pin", RAK, text("0.6.1"), { ...pin, version: `${V}-dirty` }],
    ["unreadable stock", RAK, text("abc"), pin],
    ["unreadable replaced stock", RAK, text("abc", STOCK_ID), pin],
    ["same", RAK, text(V), pin],
    ["a candidate", RAK, text("gdfu-2026.12.3-rc1-em1"), pin],
    ["older", RAK, text("gdfu-2026.12.3"), pin],
    ["newer", RAK, text("gdfu-2026.12.3-em2"), pin],
    ["unreadable GDFU", RAK, text("gdfu-2026.12"), pin],
  ];
  // Development builds. An em-web from before `+text` could be read answers these differently.
  const buildCases: typeof cases = [
    ["same, dirty", RAK, text(`${V}-dirty`), pin],
    ["same, with build text", RAK, text(`${V}+wdt.80070bf8`), pin],
    ["older, with build text", RAK, text("gdfu-2026.12.3+wdt.80070bf8"), pin],
    ["empty build text", RAK, text(`${V}+`), pin],
    ["a pin with build text", RAK, text("0.6.1"), { ...pin, version: `${V}+wdt` }],
  ];
  const readsBuildText = (): boolean =>
    real !== null &&
    answer(() => real.gdfuCheck(RAK, text("gdfu-2026.12.3+x"), JSON.stringify(pin), false)) !==
      "E_GDFU_VERSION";

  const agree = (_name: string, board: string, info: string, p: object): void => {
    for (const reinstall of [false, true]) {
      const ask = (r: GdfuChecks): unknown =>
        answer(() => r.gdfuCheck(board, info, JSON.stringify(p), reinstall));
      if (real !== null) expect(ask(fakeGdfu)).toEqual(ask(real));
    }
    const after = (r: GdfuChecks): unknown =>
      answer(() => {
        r.gdfuAfterCheck(info, JSON.stringify(p));
      });
    if (real !== null) expect(after(fakeGdfu)).toEqual(after(real));
  };
  it.each(cases)("agree on %s", agree);
  it.each(buildCases)("agree on %s", (...c) => {
    // Asked here, not above: em-web is not loaded yet while the tests are collected.
    if (readsBuildText()) agree(...c);
  });
});

describe("the fake GDFU rules", () => {
  it.each(["gdfu-2026.1.0", "0.9.2-OTAFIX2.3-BP1.4"])(
    "count replaced Board-IDs for stock bootloaders only, not %s",
    (version) => {
      const info = infoText(version, STOCK_ID, "RAK4631", SD);
      const pin = JSON.stringify({ ...GDFU_PIN, softdevice: "S140 6.1.1" });
      expect(answer(() => fakeGdfu.gdfuCheck(RAK, info, pin, false))).toBe("E_GDFU_BOARD");
    },
  );
});
