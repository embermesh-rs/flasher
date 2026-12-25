import { describe, expect, it } from "vitest";
import type { GdfuBootloader } from "../catalog/types";
import type { FileCheck } from "./inspect-file";
import {
  halfWritten,
  otherBlocked,
  otherBoot,
  otherPlan,
  otherRun,
  mayChangeTable,
  putBackOnForm,
  putBackRun,
  tabBackupOffered,
} from "./other-run";
import { initialState, type SealedBackup, type UiBoard, type UiState } from "./state";

const PIN: GdfuBootloader = {
  name: "GDFU",
  version: "gdfu-2026.12.3",
  boardId: "B",
  softdevice: "S140 6.1.1",
  upstreamUrl: "",
  upstreamSha256: "",
  band: "868",
};
const pass = "correct horse battery";

function board(chip: UiBoard["chip"], over: Partial<UiBoard> = {}): UiBoard {
  return {
    id: "b",
    name: "Board",
    maker: "x",
    chip,
    status: "ok",
    via: "",
    idKind: "",
    deviceId: "",
    firmware: "",
    bootloader: "",
    flash: "",
    otafix: "na",
    regions: [],
    ext: null,
    tabs: [],
    roles: [],
    defaultRole: "companion",
    images: {},
    otafixImage: null,
    ...over,
  };
}
const nrf = (over: Partial<UiBoard> = {}): UiBoard =>
  board("nRF52840", {
    otafixPin: { ...PIN, name: "OTAFIX" },
    gdfu: {
      packages: { "868": { path: "g", pin: PIN } },
      tested: false,
      installed: false,
      finish: false,
    },
    ...over,
  });
const good = (kind: "full" | "app" | "embermesh"): FileCheck => ({
  ok: true,
  kind,
  namesBoard: false,
  text: "fits",
});
function state(over: Partial<UiState> = {}): UiState {
  return {
    ...initialState("b"),
    local: { name: "f.bin", bytes: new Uint8Array(1) },
    fileCheck: good("full"),
    pw1: pass,
    pw2: pass,
    ...over,
  };
}
const sealed = (over: Partial<SealedBackup> = {}): SealedBackup => ({
  boardId: "b",
  name: "first.embackup",
  bytes: new Uint8Array(3),
  savedSha256: Promise.resolve("00"),
  passphrase: "the first passphrase",
  hasApp: true,
  deviceId: "AA",
  unverified: false,
  wrote: true,
  ...over,
});

describe("what the button runs", () => {
  it.each([
    ["ESP32-S3 full image", board("ESP32-S3"), "full", false],
    ["ESP32-S3 EmberMesh build", board("ESP32-S3"), "embermesh", false],
    ["ESP32-S3 firmware only", board("ESP32-S3"), "app", true],
    ["nRF52840", nrf(), "app", false],
    ["nRF54L15", board("nRF54L15"), "app", false],
  ] as const)("%s: install, with its own backup first", (_, b, kind, keep) => {
    const run = otherRun(b, state({ fileCheck: good(kind), newNode: true, keep: true }));
    expect(run.tab).toBe("install");
    expect(run.state).toMatchObject({
      tab: "install",
      src: "local",
      localAck: true,
      keep,
      backupFirst: true,
      // "This is a new node" of the Install tab never skips the backup here.
      newNode: null,
    });
  });

  it.each(["otafix", "gdfu"] as const)("a new bootloader (%s): the file, fresh, sealed", (kind) => {
    const s = state({ bootChoice: kind, useTabBackup: true, enc: false, blReinstall: true });
    const run = otherRun(nrf(), s, true);
    expect(run.tab).toBe("bootloader");
    expect(run.state).toMatchObject({
      bootChoice: kind,
      blFw: "local",
      blAfter: "fresh",
      blSave: true,
      enc: true,
      localAck: true,
      blReinstall: false,
      pw1: pass,
      bk: null,
    });
  });

  it("finishes a stopped update with the bootloader it was installing", () => {
    const b = nrf({ lockedBoot: "gdfu" });
    expect(otherBoot(b, state({ bootChoice: "otafix" }))).toEqual({ kind: "gdfu", finish: true });
    expect(otherRun(b, state()).state).toMatchObject({ bootChoice: "gdfu", blFw: "local" });
    expect(otherBlocked(b, state(), "v1")).toBeNull();
  });

  it("a choice the release does not have counts as keeping the bootloader", () => {
    const b = nrf({ gdfu: null });
    expect(otherBoot(b, state({ bootChoice: "gdfu" }))).toBeNull();
    expect(otherRun(b, state({ bootChoice: "gdfu" })).tab).toBe("install");
  });

  it("uses the backup in the tab only when asked, held and usable", () => {
    const first = (b: UiBoard, s: UiState, held: boolean): boolean =>
      otherRun(b, s, held).state.backupFirst;
    const esp = board("ESP32-S3");
    expect(first(esp, state({ useTabBackup: true }), true)).toBe(false);
    expect(first(esp, state({ useTabBackup: true }), false)).toBe(true);
    expect(first(esp, state(), true)).toBe(true);
    // After a stopped full image the node no longer matches it: a new backup is taken.
    const stopped = { useTabBackup: true, sealed: sealed(), tableChanged: "" };
    expect(halfWritten(esp, state(stopped))).toBe(true);
    expect(first(esp, state(stopped), true)).toBe(true);
    // Also for another file: the install would refuse that backup all the same.
    expect(first(esp, state({ ...stopped, fileCheck: good("app") }), true)).toBe(true);
    // After firmware alone it still matches, and serves any file.
    const appOnly = { useTabBackup: true, sealed: sealed() };
    expect(first(esp, state(appOnly), true)).toBe(false);
    expect(first(esp, state({ ...appOnly, fileCheck: good("app") }), true)).toBe(false);
    expect(first(nrf(), state(stopped), true)).toBe(false);
    // It still matches when that run wrote nothing.
    const unwritten = { useTabBackup: true, sealed: sealed({ wrote: false }) };
    expect(halfWritten(esp, state(unwritten))).toBe(false);
    expect(first(esp, state(unwritten), true)).toBe(false);
    expect(tabBackupOffered(nrf(), state({ bootChoice: "otafix" }), true)).toBe(false);
  });
});

describe("putting the old firmware back", () => {
  it.each(["ESP32-S3", "nRF52840", "nRF54L15"] as const)("%s: from the sealed copy", (chip) => {
    const run = putBackRun(board(chip), state({ sealed: sealed(), clone: true }));
    expect(run?.tab).toBe("restore");
    expect(run?.state).toMatchObject({
      clone: false,
      // The first copy's own passphrase, not what the fields hold now.
      rpass: "the first passphrase",
      bk: { name: "first.embackup", full: true, hasApp: true, encrypted: true },
    });
  });

  it("is not possible without a copy, for another board, or when it holds no firmware", () => {
    const b = nrf();
    expect(putBackRun(b, state())).toBeNull();
    expect(putBackRun(b, state({ sealed: sealed({ boardId: "c" }) }))).toBeNull();
    expect(putBackRun(b, state({ sealed: sealed({ hasApp: false }) }))).toBeNull();
  });

  it("is not possible on another node of the same board", () => {
    const s = state({ sealed: sealed(), tableChanged: "AA" });
    expect(halfWritten(board("ESP32-S3", { deviceId: "aa" }), s)).toBe(true);
    expect(putBackRun(board("ESP32-S3", { deviceId: "BB" }), s)).toBeNull();
    expect(putBackRun(board("ESP32-S3", { deviceId: "aa" }), s)).not.toBeNull();
    // Another node is not half written either.
    expect(halfWritten(board("ESP32-S3", { deviceId: "BB" }), s)).toBe(false);
  });
});

describe("the way back on the form", () => {
  const b = nrf({ deviceId: "AA" });
  it("is there only for this node's firmware, once a run has begun to write", () => {
    expect(putBackOnForm(b, state({ sealed: sealed() }))?.name).toBe("first.embackup");
    for (const over of [{ wrote: false }, { hasApp: false }, { deviceId: "BB" }]) {
      expect(putBackOnForm(b, state({ sealed: sealed(over) }))).toBeNull();
    }
    expect(putBackOnForm(b, state())).toBeNull();
  });

  it("waits until a paused bootloader update is finished", () => {
    const paused = nrf({ deviceId: "AA", lockedBoot: "otafix" });
    expect(putBackOnForm(paused, state({ sealed: sealed() }))).toBeNull();
  });
});

it("only firmware alone and Erase leave the partition table as it was", () => {
  expect(mayChangeTable({ tab: "install", does: "flash", keep: true })).toBe(false);
  expect(mayChangeTable({ tab: "erase", does: null, keep: true })).toBe(false);
  expect(mayChangeTable({ tab: "install", does: "flash", keep: false })).toBe(true);
  expect(mayChangeTable({ tab: "install", does: null, keep: true })).toBe(true);
  expect(mayChangeTable({ tab: "restore", does: "back", keep: true })).toBe(true);
});

describe("why the button is off", () => {
  const esp = board("ESP32-S3");
  it.each<[string, UiBoard, Partial<UiState>, string | null, RegExp]>([
    ["no release on nRF52840", nrf(), {}, null, /needs a tool from an EmberMesh release/],
    ["no file", esp, { local: null }, null, /^Choose a firmware file\.$/],
    ["file not checked yet", esp, { fileCheck: null }, null, /^Checking/],
    [
      "file refused",
      esp,
      { fileCheck: { ok: false, text: "", code: null } },
      null,
      /can't be used/,
    ],
    ["no passphrase", esp, { pw1: "", pw2: "" }, null, /^Choose a passphrase/],
    ["short passphrase", esp, { pw1: "short", pw2: "short" }, null, /at least 10/],
    ["passphrases differ", esp, { pw2: `${pass}x` }, null, /don't match/],
    ["GDFU without a band", nrf(), { bootChoice: "gdfu" }, "v1", /radio band/],
    ["GDFU untested", nrf(), { bootChoice: "gdfu", blBand: "868" }, "v1", /Tick the box/],
    ["OTAFIX there", nrf({ otafix: "current" }), { bootChoice: "otafix" }, "v1", /already has/],
    ["OTAFIX refused", nrf({ otafixBlock: "No." }), { bootChoice: "otafix" }, "v1", /^No\.$/],
  ])("%s", (_, b, over, tag, why) => {
    expect(otherBlocked(b, state(over), tag)).toMatch(why);
  });

  it("is on without a release on the chips that need none, and on nRF52840 with one", () => {
    expect(otherBlocked(esp, state(), null)).toBeNull();
    expect(otherBlocked(board("nRF54L15"), state(), null)).toBeNull();
    expect(otherBlocked(nrf(), state(), "v1")).toBeNull();
    expect(otherBlocked(nrf(), state(), null, true)).toMatch(/^Wait/);
    const gdfu = state({ bootChoice: "gdfu", blBand: "868", blAck: true });
    expect(otherBlocked(nrf(), gdfu, "v1")).toBeNull();
  });

  it("needs no passphrase with the backup in the tab", () => {
    const s = state({ useTabBackup: true, pw1: "", pw2: "" });
    expect(otherBlocked(esp, s, null, false, true)).toBeNull();
    expect(otherBlocked(esp, s, null, false, false)).not.toBeNull();
  });

  it("tells what will happen, and never that everything is replaced", () => {
    const texts = [
      otherPlan(esp, state()),
      otherPlan(esp, state({ fileCheck: good("app") })),
      otherPlan(nrf(), state()),
      otherPlan(nrf(), state({ bootChoice: "otafix" })),
      otherPlan(nrf({ lockedBoot: "otafix" }), state()),
    ];
    expect(new Set(texts).size).toBe(5);
    for (const t of texts) expect(t).toMatch(/^Saves a backup/);
    expect(texts.join(" ")).not.toMatch(/everything|\u2014/);
    expect(texts[1]).toContain(
      "The node's keys and contacts stay on it. This firmware can read them, but may not understand them.",
    );
    expect(texts[3]).toContain("installs OTAFIX, erases the node");
    expect(otherPlan(esp, state({ useTabBackup: true }), true)).toMatch(/^Uses the backup in this/);
    expect(otherPlan(nrf({ lockedBoot: "otafix" }), state(), true)).toMatch(
      /^Uses the backup you saved, erases/,
    );
  });
});
