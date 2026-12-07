import { describe, expect, it } from "vitest";
import type { Release, VerifiedImage } from "../catalog/manifest";
import type { ManifestFile } from "../catalog/types";
import type { DeviceDriver, RunCtx } from "../drivers/types";
import { OpError } from "../ops/common";
import { newSession } from "../ops/session";
import type { SessionBackup } from "../ops/types";
import { runAction, runTitle, type ActionInput, type Ops } from "./actions";
import { initialState, type UiBoard, type UiState } from "./state";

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

describe("other", () => {
  it("the bootloader update is refused as unavailable", async () => {
    await expect(runAction("bootloader", input({}), fakeOps([]))).rejects.toMatchObject({
      code: "E_UNSUPPORTED",
    });
  });
  it("propagates what the op throws", async () => {
    const ops = { ...fakeOps([]), flash: () => Promise.reject(new OpError("E_REFUSED", "no")) };
    await expect(runAction("install", input({}), ops)).rejects.toMatchObject({ code: "E_REFUSED" });
  });
  it("titles the run with the tab and the board", () => {
    expect(runTitle("recover", board("ESP32-S3", "xiao-esp32s3"))).toBe("Recover · xiao-esp32s3");
  });
});
