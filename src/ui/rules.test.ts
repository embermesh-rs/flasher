import { beforeAll, describe, expect, it } from "vitest";
import { toUiBoard, withRelease } from "../catalog/boards";
import type { ManifestFile } from "../catalog/types";
import { boards as emBoards } from "../wasm/em";
import { loadEm } from "../../test/load-em";
import { withDemoDevice } from "./demo";
import {
  canStart,
  confirmCode,
  EXT_KEY,
  lightingFor,
  newNodeOffered,
  passphraseOk,
  passphraseProblem,
  PASSPHRASE_RULE,
  regionOps,
  skipBackupChosen,
  typedMatches,
} from "./rules";
import { initialState, type UiBoard, type UiState } from "./state";

beforeAll(loadEm);

function file(board: string, kind: string, role: string): ManifestFile {
  return { path: `${board}_${role}.${kind}`, size: 1, sha256: "0".repeat(64), kind, board, role };
}
const RELEASE = [
  file("xiao-nrf52840", "nrf-dfu", "companion"),
  file("heltec-t1", "nrf-dfu", "companion"),
  file("lilygo-techo", "nrf-dfu", "companion"),
  file("xiao-esp32s3", "esp-ota", "companion"),
];

/** A board of the real em-web, whatever its status, with the simulated node (demo ids) and a release. */
function board(id: string, release: readonly ManifestFile[] = RELEASE): UiBoard {
  const info = emBoards().find((x) => x.name === id);
  const b = info === undefined ? null : toUiBoard(info);
  if (b === null) throw new Error(`no board ${id}`);
  return withDemoDevice(withRelease(b, release));
}
function state(patch: Partial<UiState> = {}): UiState {
  return { ...initialState(null), ...patch };
}

describe("confirmCode / typedMatches", () => {
  it("takes the last four characters, ignoring separators", () => {
    expect(confirmCode("3C:84:27:C1:9A:10")).toBe("9A10");
    expect(confirmCode("9F2C41D07A3E55B1")).toBe("55B1");
    expect(confirmCode("AB")).toBe("AB");
    expect(confirmCode("")).toBe("");
  });
  it("matches case-insensitively and ignores outer space", () => {
    expect(typedMatches(" 9a10 ", "9A10")).toBe(true);
    expect(typedMatches("9A1", "9A10")).toBe(false);
    expect(typedMatches("", "9A10")).toBe(false);
  });
  it("never matches an empty expectation", () => {
    expect(typedMatches("", "")).toBe(false);
    expect(typedMatches("x", "  ")).toBe(false);
  });
});

describe("passphraseOk", () => {
  it("needs ten code points and a match", () => {
    expect(passphraseOk("1234567890", "1234567890")).toBe(true);
    expect(passphraseOk("12345678", "12345678")).toBe(false);
    expect(passphraseOk("123456789", "123456789")).toBe(false);
    expect(passphraseOk("1234567890", "1234567891")).toBe(false);
    expect(passphraseOk("", "")).toBe(false);
  });
  it("counts code points, not UTF-16 units", () => {
    expect(passphraseOk("\u{1F600}".repeat(10), "\u{1F600}".repeat(10))).toBe(true);
    expect(passphraseOk("\u{1F600}".repeat(9), "\u{1F600}".repeat(9))).toBe(false);
  });
});

describe("regionOps", () => {
  const opts = {
    keep: true,
    wipe: { bonds: true, lfs: true, ext: true },
    restore: null,
    blNone: false,
  };

  it("install on nRF52 writes only the app when data is kept", () => {
    expect(lightingFor(board("xiao-nrf52840"), "install", state())).toEqual({ app: "write" });
  });
  it("install on nRF52 with start fresh also erases data and external flash", () => {
    const ops = lightingFor(board("xiao-nrf52840"), "install", state({ keep: false }));
    expect(ops).toEqual({ app: "write", bonds: "erase", lfs: "erase", [EXT_KEY]: "erase" });
  });
  it("install on ESP lights the one boot-and-app region", () => {
    expect(lightingFor(board("xiao-esp32s3"), "install", state())).toEqual({ app: "write" });
  });
  it("backup reads all of an ESP's flash, but not SoftDevice or bootloader on nRF", () => {
    const esp = lightingFor(board("xiao-esp32s3"), "backup", state());
    expect(esp["free"]).toBe("read");
    const nrf = lightingFor(board("xiao-nrf52840"), "backup", state());
    expect(nrf["boot"]).toBeUndefined();
    expect(nrf["sys"]).toBeUndefined();
    expect(nrf["app"]).toBe("read");
    expect(nrf[EXT_KEY]).toBe("read");
  });
  it("restore lights nothing until a file is chosen, then data, or data plus app", () => {
    const b = board("xiao-nrf52840");
    expect(lightingFor(b, "restore", state())).toEqual({});
    const data = lightingFor(
      b,
      "restore",
      state({ bk: { name: "x", from: "x", same: true, full: false, content: "" } }),
    );
    expect(data).toEqual({ bonds: "write", lfs: "write", [EXT_KEY]: "write" });
    const full = lightingFor(
      b,
      "restore",
      state({ bk: { name: "x", from: "x", same: true, full: true, content: "" } }),
    );
    expect(full["app"]).toBe("write");
    expect(full["boot"]).toBeUndefined();
  });
  it("erase follows the checkboxes", () => {
    const b = board("xiao-nrf52840");
    expect(
      lightingFor(b, "erase", state({ wipe: { bonds: false, lfs: true, ext: false } })),
    ).toEqual({ lfs: "erase" });
    expect(
      lightingFor(b, "erase", state({ wipe: { bonds: false, lfs: false, ext: false } })),
    ).toEqual({});
    // No external flash on this board: the ext box does nothing.
    expect(
      lightingFor(
        board("heltec-t1"),
        "erase",
        state({ wipe: { bonds: false, lfs: false, ext: true } }),
      ),
    ).toEqual({});
  });
  it("bootloader update lights nothing when OTAFIX is already there", () => {
    expect(lightingFor(board("xiao-nrf52840"), "bootloader", state())).toEqual({});
  });
  it("bootloader update erases the app when ending with no firmware", () => {
    const b = board("lilygo-techo");
    expect(lightingFor(b, "bootloader", state())["app"]).toBe("write");
    expect(lightingFor(b, "bootloader", state({ blFw: "none" }))["app"]).toBe("erase");
    expect(lightingFor(b, "bootloader", state())["boot"]).toBe("write");
  });
  it("is pure on a minimal board", () => {
    expect(
      regionOps({ chip: "nRF52840", regions: [], hasExt: false, otafix: false }, "backup", opts),
    ).toEqual({});
  });
});

describe("canStart", () => {
  const good = "correct horse battery";
  it("is off while running", () => {
    expect(canStart(board("xiao-nrf52840"), state({ running: true }))).toBe(false);
  });
  it("install works only when the release lists a role for the board", () => {
    expect(canStart(board("xiao-nrf52840"), state())).toBe(true);
    expect(canStart(board("rak3401-1w"), state())).toBe(false);
    expect(canStart(board("xiao-nrf52840", []), state())).toBe(false);
  });
  it("backup needs a matching passphrase when encrypting", () => {
    const b = board("xiao-nrf52840");
    expect(canStart(b, state({ tab: "backup" }))).toBe(false);
    expect(canStart(b, state({ tab: "backup", pw1: good, pw2: good }))).toBe(true);
    expect(canStart(b, state({ tab: "backup", pw1: good, pw2: "other" }))).toBe(false);
    expect(canStart(b, state({ tab: "backup", enc: false }))).toBe(true);
  });
  it("a local install needs a file and the acknowledgement, whatever the release has", () => {
    const b = board("xiao-esp32s3", []);
    const local = { name: "a.bin", bytes: new Uint8Array(1) };
    expect(canStart(b, state({ src: "local" }))).toBe(false);
    expect(canStart(b, state({ src: "local", local }))).toBe(false);
    expect(canStart(b, state({ src: "local", local, localAck: true }))).toBe(true);
  });
  it("recover needs the node's own, opened backup", () => {
    const b = board("xiao-esp32s3");
    const f = {
      name: "x",
      from: "y",
      full: true,
      content: "",
      parsed: { unencrypted: false, warning: null },
    };
    expect(canStart(b, state({ tab: "recover" }))).toBe(false);
    expect(canStart(b, state({ tab: "recover", bk: { ...f, same: false }, clone: true }))).toBe(
      false,
    );
    expect(canStart(b, state({ tab: "recover", bk: { ...f, same: true } }))).toBe(true);
  });
  it("erase with a saved safety backup needs a good passphrase", () => {
    const b = board("xiao-nrf52840");
    const typed = { tab: "erase" as const, confirm: "55b1", saveSafety: true };
    expect(canStart(b, state(typed))).toBe(false);
    expect(canStart(b, state({ ...typed, pw1: good, pw2: good }))).toBe(true);
  });
  it("restore needs a file, and a clone acknowledgement for another node", () => {
    const b = board("xiao-nrf52840");
    const f = {
      name: "x",
      from: "y",
      full: false,
      content: "",
      parsed: { unencrypted: false, warning: null },
    };
    expect(canStart(b, state({ tab: "restore" }))).toBe(false);
    const unread = { name: f.name, from: f.from, full: f.full, content: f.content };
    expect(canStart(b, state({ tab: "restore", bk: { ...unread, same: true } }))).toBe(false);
    expect(canStart(b, state({ tab: "restore", bk: { ...f, same: true } }))).toBe(true);
    expect(canStart(b, state({ tab: "restore", bk: { ...f, same: false } }))).toBe(false);
    expect(canStart(b, state({ tab: "restore", bk: { ...f, same: false }, clone: true }))).toBe(
      true,
    );
  });
  it("erase needs the typed code and at least one thing to erase", () => {
    const b = board("xiao-nrf52840");
    expect(canStart(b, state({ tab: "erase" }))).toBe(false);
    expect(canStart(b, state({ tab: "erase", confirm: "55b1" }))).toBe(true);
    expect(canStart(b, state({ tab: "erase", confirm: "nope" }))).toBe(false);
    const none = { bonds: false, lfs: false, ext: true };
    expect(canStart(board("heltec-t1"), state({ tab: "erase", confirm: "4F08", wipe: none }))).toBe(
      false,
    );
  });
  it("bootloader update is off when OTAFIX is current and needs a passphrase to save", () => {
    expect(canStart(board("xiao-nrf52840"), state({ tab: "bootloader" }))).toBe(false);
    const t = board("lilygo-techo");
    expect(canStart(t, state({ tab: "bootloader" }))).toBe(false);
    expect(canStart(t, state({ tab: "bootloader", pw1: good, pw2: good }))).toBe(true);
    // The backup file is always required: the run can stop part way.
    expect(canStart(t, state({ tab: "bootloader", blSave: false }))).toBe(false);
    expect(canStart(t, state({ tab: "bootloader", blSave: true, enc: false }))).toBe(true);
  });
  it("finishing a stopped update may use an opened backup file instead of saving one", () => {
    const f = { ...board("lilygo-techo"), otafix: "current" as const, otafixFinish: true };
    const file = { name: "b", from: "", same: true, full: false, content: "" };
    expect(canStart(f, state({ tab: "bootloader", blSave: false }))).toBe(false);
    expect(
      canStart(
        f,
        state({
          tab: "bootloader",
          blSave: false,
          bk: { ...file, parsed: { unencrypted: false, warning: null }, bytes: new Uint8Array(1) },
        }),
      ),
    ).toBe(true);
    expect(canStart(f, state({ tab: "bootloader", blSave: false, bk: file }))).toBe(false);
  });
});

describe("passphraseProblem", () => {
  it("says nothing before anything is typed, and states the rule up front", () => {
    expect(passphraseProblem("", "")).toBe("");
    expect(PASSPHRASE_RULE).toBe(
      "At least 10 characters. If you forget it, the backup can't be opened.",
    );
  });
  it("names a short passphrase, counting characters not bytes", () => {
    expect(passphraseProblem("123456789", "123456789")).toBe(
      "Passphrase must be at least 10 characters.",
    );
    expect(passphraseProblem("ééééééééé", "ééééééééé")).toBe(
      "Passphrase must be at least 10 characters.",
    );
  });
  it("names a mismatch, including a repeat not typed yet", () => {
    expect(passphraseProblem("1234567890", "123456789")).toBe("The two passphrases don't match.");
    expect(passphraseProblem("1234567890", "")).toBe("The two passphrases don't match.");
  });
  it("is empty for a good pair", () => {
    expect(passphraseProblem("1234567890", "1234567890")).toBe("");
  });
});

describe("new node: install without a backup", () => {
  const board = (over: Partial<UiBoard> = {}): UiBoard =>
    ({ chip: "ESP32-S3", firmware: "EmberMesh", ...over }) as UiBoard;
  const st = (over: Partial<UiState> = {}): UiState => ({ ...initialState("x"), ...over });

  it("is not offered when a release keeps data on an EmberMesh node, or a backup exists", () => {
    expect(newNodeOffered(board(), st(), false)).toBe(false);
    expect(newNodeOffered(board({ firmware: "Other firmware (not EmberMesh)" }), st(), true)).toBe(
      false,
    );
  });
  it("is offered when a backup would be required, never on an nRF54L15 or off the Install tab", () => {
    expect(newNodeOffered(board({ firmware: "Unknown" }), st(), false)).toBe(true);
    expect(newNodeOffered(board(), st({ keep: false }), false)).toBe(true);
    expect(newNodeOffered(board({ chip: "nRF54L15", firmware: "Unknown" }), st(), false)).toBe(
      false,
    );
    expect(newNodeOffered(board({ firmware: "Unknown" }), st({ tab: "restore" }), false)).toBe(
      false,
    );
    expect(newNodeOffered(board({ firmware: "Unknown" }), st({ tab: "erase" }), false)).toBe(false);
  });
  it("is not offered when the node's image does not say it is this board", () => {
    const b = board({ firmware: "Unknown", mustBackUp: "why" });
    expect(newNodeOffered(b, st({ keep: false }), false)).toBe(false);
    expect(skipBackupChosen(b, st({ keep: false, newNode: true }), false)).toBe(false);
  });
  it("is never pre-ticked, not even on a node with no firmware; it follows the user", () => {
    const blank = board({ firmware: "Nothing installed (blank)" });
    expect(skipBackupChosen(blank, st(), false)).toBe(false);
    expect(skipBackupChosen(blank, st({ newNode: true }), false)).toBe(true);
    const other = board({ firmware: "Unknown" });
    expect(skipBackupChosen(other, st(), false)).toBe(false);
    expect(skipBackupChosen(other, st({ newNode: true }), false)).toBe(true);
  });
});
