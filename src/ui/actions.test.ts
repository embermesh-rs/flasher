import { describe, expect, it } from "vitest";
import type { Release, VerifiedImage } from "../catalog/manifest";
import type { ManifestFile } from "../catalog/types";
import type { DeviceDriver, RunCtx } from "../drivers/types";
import { OpError } from "../ops/common";
import { makeBackup, newSession } from "../ops/session";
import type { SessionBackup } from "../ops/types";
import { runAction, runTitle, type ActionInput, type Ops } from "./actions";
import { initialState, type UiBoard, type UiState } from "./state";
import { setOtafixEnabled } from "../catalog/policy";

// OTAFIX is switched off in the shipped site; these tests cover the flow itself.
setOtafixEnabled(true);

function entry(kind: string, role: string, board = "xiao-esp32s3"): ManifestFile {
  return { path: `${board}-${role}.${kind}`, size: 1, sha256: "0".repeat(64), kind, board, role };
}
const FILES = [
  entry("esp-merged", "companion"),
  entry("esp-ota", "companion"),
  entry("esp-merged", "repeater"),
  entry("esp-ota", "repeater"),
  entry("nrf-dfu", "companion", "xiao-nrf52840"),
];

/** Stands in for a VerifiedImage: only `Release.fetchVerified` makes real ones. */
function fakeVerified(e: ManifestFile): VerifiedImage {
  return { verified: true, entry: e, bytes: new Uint8Array([1]) } as unknown as VerifiedImage;
}
function fakeRelease(files: ManifestFile[] = FILES): { release: Release; fetched: string[] } {
  const fetched: string[] = [];
  const release = {
    tag: "v9",
    manifest: { files },
    fetchVerified: (e: ManifestFile) => {
      fetched.push(e.path);
      return Promise.resolve(fakeVerified(e));
    },
  } as unknown as Release;
  return { release, fetched };
}

function board(chip: UiBoard["chip"], id: string): UiBoard {
  return {
    id,
    name: id,
    maker: "x",
    chip,
    status: "ok",
    via: "",
    idKind: "MAC",
    deviceId: "AABBCCDDEEFF",
    firmware: "",
    bootloader: "",
    flash: "8 MB",
    otafix: "na",
    regions: [
      { id: "app", name: "app", start: 0, end: 10, kind: "app" },
      { id: "bonds", name: "b", start: 10, end: 11, kind: "data" },
      { id: "lfs", name: "l", start: 11, end: 12, kind: "data" },
    ],
    ext: null,
    tabs: [],
    roles: ["companion", "repeater"],
    defaultRole: "companion",
    images: {},
    otafixImage: null,
  };
}

interface Call {
  op: string;
  req: unknown;
}
function fakeOps(calls: Call[]): Ops {
  const rec =
    (op: string) =>
    (_d: DeviceDriver, req: unknown): Promise<void> => {
      calls.push({ op, req });
      return Promise.resolve();
    };
  return {
    flash: rec("flash"),
    restore: rec("restore"),
    erase: rec("erase"),
    recover: rec("recover"),
    otafix: rec("otafix"),
    otafixFinish: rec("otafixFinish"),
    backup: async (_d, req) => {
      calls.push({ op: "backup", req });
      await req.save("b.embackup", new Uint8Array(5));
      const b: SessionBackup = {
        board: "xiao-esp32s3",
        deviceId: "AABBCCDDEEFF",
        files: new Map(),
        savedSha256: "ab".repeat(32),
      };
      return b;
    },
  };
}

const ctx = { signal: new AbortController().signal, log: () => undefined } as unknown as RunCtx;
const driver = {} as unknown as DeviceDriver;

function input(
  s: Partial<UiState>,
  b = board("ESP32-S3", "xiao-esp32s3"),
  rel?: Release,
): ActionInput {
  return {
    board: b,
    state: { ...initialState(b.id), ...s },
    release: rel ?? fakeRelease().release,
    driver,
    session: newSession(),
    ctx,
    save: () => Promise.resolve(),
  };
}

describe("install", () => {
  it("fetches the esp-merged and esp-ota entries of the chosen role and keeps data", async () => {
    const calls: Call[] = [];
    const { release, fetched } = fakeRelease();
    await runAction("install", input({ role: "repeater" }, undefined, release), fakeOps(calls));
    expect(fetched).toEqual(["xiao-esp32s3-repeater.esp-merged", "xiao-esp32s3-repeater.esp-ota"]);
    const req = calls[0]?.req as { role: string; keepData: boolean; ota: { entry: ManifestFile } };
    expect(calls[0]?.op).toBe("flash");
    expect(req.role).toBe("repeater");
    expect(req.keepData).toBe(true);
    expect(req.ota.entry.kind).toBe("esp-ota");
  });

  it("passes the new-node box as skipBackup only when it is offered and ticked", async () => {
    const calls: Call[] = [];
    const esp = board("ESP32-S3", "xiao-esp32s3");
    // A running EmberMesh node keeps its data without a backup: the box is not offered.
    await runAction(
      "install",
      input({ newNode: true }, { ...esp, firmware: "EmberMesh" }),
      fakeOps(calls),
    );
    await runAction(
      "install",
      input({ newNode: true }, { ...esp, firmware: "Unknown" }),
      fakeOps(calls),
    );
    await runAction("install", input({}, { ...esp, firmware: "Unknown" }), fakeOps(calls));
    await runAction(
      "install",
      input({}, { ...esp, firmware: "Nothing installed (blank)" }),
      fakeOps(calls),
    );
    const skips = calls.map((c) => (c.req as { skipBackup: boolean }).skipBackup);
    expect(skips).toEqual([false, true, false, false]);
  });

  it("uses the default role and passes start fresh as keepData false", async () => {
    const calls: Call[] = [];
    await runAction("install", input({ keep: false }), fakeOps(calls));
    const req = calls[0]?.req as { role: string; keepData: boolean };
    expect(req).toMatchObject({ role: "companion", keepData: false });
  });

  it("fetches the nrf-dfu entry on nRF52", async () => {
    const calls: Call[] = [];
    const { release, fetched } = fakeRelease();
    await runAction(
      "install",
      input({}, board("nRF52840", "xiao-nrf52840"), release),
      fakeOps(calls),
    );
    expect(fetched).toEqual(["xiao-nrf52840-companion.nrf-dfu"]);
  });

  it("refuses before calling the op when the release lacks the role", async () => {
    const calls: Call[] = [];
    const { release } = fakeRelease([entry("esp-merged", "companion")]);
    await expect(
      runAction("install", input({}, undefined, release), fakeOps(calls)),
    ).rejects.toMatchObject({ code: "E_BAD_IMAGE" });
    expect(calls).toEqual([]);
  });

  it("refuses without a loaded release", async () => {
    const i = { ...input({}), release: null };
    await expect(runAction("install", i, fakeOps([]))).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
    });
  });

  it("sends a local file as an unverified, acknowledged image with no OTA", async () => {
    const calls: Call[] = [];
    const bytes = new Uint8Array([9, 9]);
    await runAction(
      "install",
      input({ src: "local", local: { name: "mine.bin", bytes }, localAck: true }),
      fakeOps(calls),
    );
    expect(calls[0]?.req).toMatchObject({
      image: { verified: false, name: "mine.bin", acknowledged: true, bytes },
      role: null,
      ota: null,
    });
  });

  it("will not send a local file that was not acknowledged", async () => {
    const calls: Call[] = [];
    const local = { name: "mine.bin", bytes: new Uint8Array(1) };
    await expect(
      runAction("install", input({ src: "local", local, localAck: false }), fakeOps(calls)),
    ).rejects.toMatchObject({ code: "E_NOT_ACKNOWLEDGED" });
    await expect(
      runAction("install", input({ src: "local", local: null, localAck: true }), fakeOps(calls)),
    ).rejects.toBeInstanceOf(OpError);
    expect(calls).toEqual([]);
  });
});

describe("backup", () => {
  it("passes the passphrase, or null when unencrypted, and reports the saved file", async () => {
    const calls: Call[] = [];
    const r = await runAction("backup", input({ enc: true, pw1: "correct horse" }), fakeOps(calls));
    expect(calls[0]?.req).toMatchObject({ passphrase: "correct horse" });
    expect(r.backup).toMatchObject({
      boardId: "xiao-esp32s3",
      name: "b.embackup",
      enc: true,
      hash: "ab".repeat(32),
      viaBootloader: false,
    });
    expect(r.wrote).toBe(false);
    await runAction("backup", input({ enc: false }), fakeOps(calls));
    expect(calls[1]?.req).toMatchObject({ passphrase: null });
  });
});

describe("backup, saved under another name", () => {
  it("reports the name the save dialog returned, not the suggested one", async () => {
    const i = {
      ...input({ enc: true, pw1: "correct horse" }),
      save: () => Promise.resolve("mine.embackup"),
    };
    const r = await runAction("backup", i, fakeOps([]));
    expect(r.backup?.name).toBe("mine.embackup");
  });
});

describe("backup, save callback", () => {
  it("hands the chosen name back to the op, so its log names the saved file", async () => {
    let returned: unknown;
    const ops: Ops = {
      ...fakeOps([]),
      backup: async (_d, req) => {
        returned = await req.save("suggested.embackup", new Uint8Array(5));
        return {
          board: "xiao-esp32s3",
          deviceId: "AABBCCDDEEFF",
          files: new Map(),
          savedSha256: "ab".repeat(32),
        };
      },
    };
    const i = { ...input({}), save: () => Promise.resolve("mine.embackup") };
    await runAction("backup", i, ops);
    expect(returned).toBe("mine.embackup");
  });
});

describe("restore and recover", () => {
  const bytes = new Uint8Array([1, 2]);
  const bk = {
    name: "x.embackup",
    from: "A",
    same: true,
    full: true,
    content: "",
    bytes,
    encrypted: true,
  };

  it("a full ESP restore writes the backup's app too and passes the passphrase", async () => {
    const calls: Call[] = [];
    await runAction("restore", input({ bk, rpass: "pw pw pw pw pw" }), fakeOps(calls));
    expect(calls[0]).toEqual({
      op: "restore",
      req: {
        archive: bytes,
        passphrase: "pw pw pw pw pw",
        mode: "full",
        app: "backup",
        cloneIdentity: false,
        name: bk.name,
      },
    });
  });

  it("a data-only ESP restore keeps the app; clone is passed through", async () => {
    const calls: Call[] = [];
    await runAction(
      "restore",
      input({ bk: { ...bk, full: false, encrypted: false }, clone: true }),
      fakeOps(calls),
    );
    expect(calls[0]?.req).toMatchObject({
      mode: "data-only",
      app: "keep",
      passphrase: null,
      cloneIdentity: true,
    });
  });

  it("an nRF restore is data-only", async () => {
    const calls: Call[] = [];
    await runAction("restore", input({ bk }, board("nRF52840", "xiao-nrf52840")), fakeOps(calls));
    expect(calls[0]?.req).toMatchObject({ mode: "data-only", app: "keep" });
  });

  it("an nRF restore puts the backup's app back when Everything is chosen and it has one", async () => {
    const calls: Call[] = [];
    const nrf = board("nRF52840", "xiao-nrf52840");
    await runAction("restore", input({ bk: { ...bk, hasApp: true } }, nrf), fakeOps(calls));
    expect(calls[0]?.req).toMatchObject({ mode: "data-only", app: "backup" });
    // Data only keeps the node's app, and a backup without app.bin cannot put one back.
    await runAction(
      "restore",
      input({ bk: { ...bk, hasApp: true, full: false } }, nrf),
      fakeOps(calls),
    );
    expect(calls[1]?.req).toMatchObject({ app: "keep" });
    await runAction("restore", input({ bk: { ...bk, hasApp: false } }, nrf), fakeOps(calls));
    expect(calls[2]?.req).toMatchObject({ app: "keep" });
  });

  it("refuses without a chosen file", async () => {
    const calls: Call[] = [];
    await expect(runAction("restore", input({}), fakeOps(calls))).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
    });
    await expect(
      runAction("recover", input({ bk: { ...bk, bytes: undefined } }), fakeOps(calls)),
    ).rejects.toMatchObject({ code: "E_BAD_REQUEST" });
    expect(calls).toEqual([]);
  });

  it("recover sends the archive and passphrase", async () => {
    const calls: Call[] = [];
    await runAction("recover", input({ bk, rpass: "secret secret" }), fakeOps(calls));
    expect(calls[0]).toEqual({
      op: "recover",
      req: { archive: bytes, passphrase: "secret secret" },
    });
  });
});

describe("erase", () => {
  it("maps the choices to files the board has", async () => {
    const calls: Call[] = [];
    await runAction(
      "erase",
      input({ wipe: { bonds: true, lfs: false, ext: true } }),
      fakeOps(calls),
    );
    expect(calls[0]?.req).toEqual({ files: ["bond.bin"] });
  });

  it("passes the save callback and passphrase only when asked", async () => {
    const calls: Call[] = [];
    await runAction("erase", input({ saveSafety: true, pw1: "long enough pass" }), fakeOps(calls));
    expect(calls[0]?.req).toMatchObject({ passphrase: "long enough pass" });
    expect(typeof (calls[0]?.req as { save: unknown }).save).toBe("function");
  });
});

describe("bootloader", () => {
  const NRF = "rak3401-1w";
  const pin = (boardId: string, replaces: string[]): ManifestFile => ({
    ...entry("otafix-dfu", "", NRF),
    path: `tools/${NRF}_update-${boardId}.zip`,
    role: null,
    bootloader: {
      name: "OTAFIX",
      version: "0.9.2-OTAFIX2.3-BP1.4",
      boardId,
      replacesBoardIds: replaces,
      softdevice: "S140 6.1.1",
      upstreamUrl: "https://example.invalid/u.uf2",
      upstreamSha256: "a".repeat(64),
    },
  });
  const files = [
    pin("RAK4631-R", ["WisBlock-RAK4631-Board"]),
    { ...entry("wipe-dfu", "", NRF), path: "tools/wipe.zip", role: null },
    entry("nrf-dfu", "companion", NRF),
    entry("nrf-dfu", "repeater", NRF),
  ];
  const nrfDriver = { board: { chip: "nRF52840" } } as unknown as DeviceDriver;
  const nrfInput = (st: Partial<UiState>, rel: Release): ActionInput => ({
    ...input(st, nrfBoard(), rel),
    driver: nrfDriver,
  });
  const nrfBoard = (): UiBoard => ({ ...board("nRF52840", NRF), roles: ["companion", "repeater"] });

  describe("GDFU", () => {
    const gdfu = (band: string): ManifestFile => ({
      ...pin("RAK4631-R", []),
      kind: "gdfu-dfu",
      path: `tools/gdfu-${band}.zip`,
      bootloader: {
        name: "GDFU",
        version: "gdfu-2026.12.3-em1",
        boardId: "RAK4631-R",
        softdevice: "S140 6.1.1",
        upstreamUrl: "https://example.invalid/u.uf2",
        upstreamSha256: "a".repeat(64),
        band,
      },
    });
    const all = [...files, gdfu("433"), gdfu("915")];
    const chosen = (st: Partial<UiState>, finish = false): [ActionInput, string[]] => {
      const { release, fetched } = fakeRelease(all);
      const i = nrfInput({ bootChoice: "gdfu", blSave: false, ...st }, release);
      i.board = { ...i.board, gdfu: { packages: {}, tested: false, installed: false, finish } };
      return [i, fetched];
    };

    it("fetches the chosen band's package and passes reinstall", async () => {
      const calls: Call[] = [];
      const [i, fetched] = chosen({ blBand: "915", blAck: true, blReinstall: true });
      await runAction("bootloader", i, fakeOps(calls));
      expect(fetched[0]).toBe("tools/gdfu-915.zip");
      expect(calls[0]?.op).toBe("otafix");
      expect((calls[0]?.req as Record<string, unknown>)["reinstall"]).toBe(true);
    });

    it("needs a band, and the acknowledgement on an untested board", async () => {
      const [noBand] = chosen({ blAck: true });
      await expect(runAction("bootloader", noBand, fakeOps([]))).rejects.toMatchObject({
        code: "E_BAD_REQUEST",
      });
      const [noAck] = chosen({ blBand: "915" });
      await expect(runAction("bootloader", noAck, fakeOps([]))).rejects.toMatchObject({
        code: "E_NOT_ACKNOWLEDGED",
      });
    });

    it("fetches every Board-ID's package of the band, for the run to pick from", async () => {
      const sense = gdfu("915");
      const other: ManifestFile = {
        ...sense,
        path: "tools/gdfu-915-sense.zip",
        ...(sense.bootloader && { bootloader: { ...sense.bootloader, boardId: "Other" } }),
      };
      const { release, fetched } = fakeRelease([...all, other]);
      const calls: Call[] = [];
      const [i] = chosen({ blBand: "915", blAck: true });
      await runAction("bootloader", { ...i, release }, fakeOps(calls));
      expect(fetched.slice(0, 2)).toEqual(["tools/gdfu-915.zip", "tools/gdfu-915-sense.zip"]);
      expect((calls[0]?.req as Record<string, unknown>)["otherUpdaters"]).toHaveLength(1);
    });

    it("says OTAFIX may replace GDFU only when the person chose it", async () => {
      const asked = async (bootChoice: UiState["bootChoice"]): Promise<unknown> => {
        const calls: Call[] = [];
        const [i] = chosen({ bootChoice });
        i.board = { ...i.board, gdfu: null };
        await runAction("bootloader", i, fakeOps(calls));
        return (calls[0]?.req as Record<string, unknown>)["replaceGdfu"];
      };
      expect(await asked(null)).toBeUndefined();
      expect(await asked("otafix")).toBe(true);
    });

    it("finishes without a band", async () => {
      const calls: Call[] = [];
      const [i, fetched] = chosen({}, true);
      await runAction("bootloader", i, fakeOps(calls));
      expect(calls[0]?.op).toBe("otafixFinish");
      expect(fetched[0]).toBe("tools/gdfu-433.zip");
    });
  });

  it("is for nRF52840 boards only", async () => {
    await expect(runAction("bootloader", input({}), fakeOps([]))).rejects.toMatchObject({
      code: "E_UNSUPPORTED",
    });
  });

  it("fetches the updater, wipe tool and chosen app, and passes the after choice", async () => {
    const calls: Call[] = [];
    const { release, fetched } = fakeRelease(files);
    const out = await runAction(
      "bootloader",
      nrfInput({ blFw: "repeater", blAfter: "restore", blSave: false }, release),
      fakeOps(calls),
    );
    expect(fetched).toEqual([files[0]?.path, "tools/wipe.zip", `${NRF}-repeater.nrf-dfu`]);
    const req = calls[0]?.req as Record<string, unknown>;
    expect(calls[0]?.op).toBe("otafix");
    expect(req["after"]).toBe("restore");
    expect((req["install"] as { entry: ManifestFile }).entry.role).toBe("repeater");
    expect(req["save"]).toBeUndefined();
    expect(out.wrote).toBe(true);
  });

  it('"No firmware" installs nothing and starts fresh; a save carries the passphrase', async () => {
    const calls: Call[] = [];
    const { release } = fakeRelease(files);
    await runAction(
      "bootloader",
      nrfInput({ blFw: "none", blAfter: "restore", blSave: true, enc: true, pw1: "pw" }, release),
      fakeOps(calls),
    );
    const req = calls[0]?.req as Record<string, unknown>;
    expect(req["install"]).toBeNull();
    expect(req["after"]).toBe("fresh");
    expect(req["passphrase"]).toBe("pw");
    expect(typeof req["save"]).toBe("function");
  });

  it("finishes a stopped update instead when the board says so", async () => {
    const calls: Call[] = [];
    const { release, fetched } = fakeRelease(files);
    await runAction(
      "bootloader",
      {
        ...nrfInput({ blFw: "companion", blAfter: "restore", blSave: false }, release),
        board: { ...nrfBoard(), otafix: "current", otafixFinish: true },
      },
      fakeOps(calls),
    );
    expect(calls.map((c) => c.op)).toEqual(["otafixFinish"]);
    expect(fetched).toEqual([files[0]?.path, "tools/wipe.zip", `${NRF}-companion.nrf-dfu`]);
    expect((calls[0]?.req as Record<string, unknown>)["after"]).toBe("restore");
  });

  it.each([["first.embackup"], [null], [undefined]])(
    "says which earlier backup a finish went by: %s",
    async (name) => {
      const ops: Ops = {
        ...fakeOps([]),
        otafixFinish: (_d, r) => {
          if (name !== undefined) r.goesBy?.(name);
          return Promise.resolve();
        },
      };
      const out = await runAction(
        "bootloader",
        {
          ...nrfInput({ blFw: "companion", blSave: false }, fakeRelease(files).release),
          board: { ...nrfBoard(), otafix: "current", otafixFinish: true },
        },
        ops,
      );
      expect(out.backup).toBeNull();
      expect(out.earlier).toBe(name);
    },
  );

  it("on a board offered no new update: finishes, but does not start one", async () => {
    setOtafixEnabled(false);
    try {
      // A board that is not in the frozen list and has no page, so otafixEnabled says no.
      const untested = "heltec-t114";
      const own = files.map((f) => ({ ...f, board: untested }));
      const at = (finish: boolean, rel: Release, ops: Call[]): Promise<unknown> =>
        runAction(
          "bootloader",
          {
            ...nrfInput({ blFw: "none", blSave: false }, rel),
            board: {
              ...nrfBoard(),
              id: untested,
              otafix: finish ? "current" : "na",
              otafixFinish: finish,
            },
          },
          fakeOps(ops),
        );
      const calls: Call[] = [];
      const none = fakeRelease(own);
      await expect(at(false, none.release, calls)).rejects.toMatchObject({ code: "E_BAD_IMAGE" });
      expect(none.fetched).toEqual([]);
      expect(calls).toEqual([]);
      await at(true, fakeRelease(own).release, calls);
      expect(calls.map((c) => c.op)).toEqual(["otafixFinish"]);
    } finally {
      setOtafixEnabled(true);
    }
  });

  it("finishing passes the backup file opened on the Restore tab, with its passphrase", async () => {
    const calls: Call[] = [];
    const { release } = fakeRelease(files);
    const bytes = new Uint8Array([1, 2, 3]);
    const bk = {
      name: "b",
      from: "",
      same: true,
      full: false,
      content: "",
      bytes,
      encrypted: true,
    };
    await runAction(
      "bootloader",
      {
        ...nrfInput({ blFw: "companion", blSave: false, bk, rpass: "secret pass" }, release),
        board: { ...nrfBoard(), otafix: "current", otafixFinish: true },
      },
      fakeOps(calls),
    );
    const req = calls[0]?.req as Record<string, unknown>;
    expect(calls[0]?.op).toBe("otafixFinish");
    expect(req["archive"]).toEqual({ bytes, passphrase: "secret pass", name: "b" });
  });

  it("refuses when the release has no OTAFIX or wipe package for the board", async () => {
    const noUpd = fakeRelease(files.slice(1)).release;
    await expect(runAction("bootloader", nrfInput({}, noUpd), fakeOps([]))).rejects.toMatchObject({
      code: "E_BAD_IMAGE",
    });
    const noWipe = fakeRelease([files[0], files[2]].filter((f) => f !== undefined)).release;
    await expect(runAction("bootloader", nrfInput({}, noWipe), fakeOps([]))).rejects.toMatchObject({
      code: "E_BAD_IMAGE",
    });
  });
});

describe("other", () => {
  it("propagates what the op throws", async () => {
    const ops = { ...fakeOps([]), flash: () => Promise.reject(new OpError("E_REFUSED", "no")) };
    await expect(runAction("install", input({}), ops)).rejects.toMatchObject({ code: "E_REFUSED" });
  });
  it("starts the node's app again after a refusal, unless Install stopped with a backup in the tab", async () => {
    let started = 0;
    const d = {
      startApp: () => {
        started++;
        return Promise.resolve();
      },
    } as unknown as DeviceDriver;
    const no = (): Promise<never> => Promise.reject(new OpError("E_REFUSED", "no"));
    const ops = { ...fakeOps([]), flash: no, erase: no, backup: no };
    const i = { ...input({}), driver: d };
    await expect(runAction("install", i, ops)).rejects.toMatchObject({ code: "E_REFUSED" });
    expect(started).toBe(1);
    i.session.backups.push(makeBackup("xiao-esp32s3", "AABBCCDDEEFF", new Map()));
    await expect(runAction("install", i, ops)).rejects.toMatchObject({ code: "E_REFUSED" });
    expect(started).toBe(1);
    for (const tab of ["erase", "backup"] as const) {
      await expect(runAction(tab, i, ops)).rejects.toMatchObject({ code: "E_REFUSED" });
    }
    expect(started).toBe(3);
    // A run that finished is not a refusal: a Back up leaves the node as it was read.
    await runAction("backup", i, fakeOps([]));
    expect(started).toBe(3);
  });
  it("titles the run with the tab and the board", () => {
    expect(runTitle("recover", board("ESP32-S3", "xiao-esp32s3"))).toBe("Recover · xiao-esp32s3");
  });
});

describe("a file of the user's own from the other view", () => {
  const local = { name: "own.uf2", bytes: new Uint8Array([7]) };
  const own = { src: "local", local, localAck: true, pw1: "0123456789" } as const;

  it("passes backupFirst, sealed, and reports the file it saved", async () => {
    const calls: Call[] = [];
    const i = input({ ...own, keep: false, backupFirst: true });
    const b = makeBackup(i.board.id, i.board.deviceId, new Map());
    const session = newSession();
    session.add(b);
    const ops: Ops = {
      ...fakeOps(calls),
      flash: async (_d, req) => {
        calls.push({ op: "flash", req });
        await req.backupFirst?.save("b.embackup", new Uint8Array(5));
        b.savedSha256 = "cd".repeat(32);
      },
    };
    const out = await runAction(
      "install",
      { ...i, session, save: () => Promise.resolve("chosen.embackup") },
      ops,
    );
    expect(calls[0]?.req).toMatchObject({
      keepData: false,
      skipBackup: false,
      image: { verified: false, name: "own.uf2", acknowledged: true },
      backupFirst: { passphrase: "0123456789" },
    });
    expect(out.backup).toMatchObject({ name: "chosen.embackup", enc: true });
  });

  it("takes no backup of its own for the Install tab, nor when it is refused the file", async () => {
    const calls: Call[] = [];
    const out = await runAction("install", input({ ...own }), fakeOps(calls));
    expect(calls[0]?.req).not.toHaveProperty("backupFirst");
    expect(out.backup).toBeNull();
    await expect(
      runAction("install", input({ ...own, localAck: false }), fakeOps(calls)),
    ).rejects.toMatchObject({ code: "E_NOT_ACKNOWLEDGED" });
    expect(calls).toHaveLength(1);
  });
});
