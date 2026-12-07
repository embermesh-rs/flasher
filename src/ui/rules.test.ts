import { describe, expect, it } from "vitest";
import { DEMO_BOARDS } from "./demo";
import {
  canStart,
  confirmCode,
  EXT_KEY,
  lightingFor,
  passphraseOk,
  regionOps,
  typedMatches,
} from "./rules";
import { initialState, type UiBoard, type UiState } from "./state";

function board(id: string): UiBoard {
  const b = DEMO_BOARDS.find((x) => x.id === id);
  if (!b) throw new Error(`no demo board ${id}`);
  return b;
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
  it("needs eight characters and a match", () => {
    expect(passphraseOk("12345678", "12345678")).toBe(true);
    expect(passphraseOk("1234567", "1234567")).toBe(false);
    expect(passphraseOk("12345678", "12345679")).toBe(false);
    expect(passphraseOk("", "")).toBe(false);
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
    expect(lightingFor(board("xiao_nrf52840"), "install", state())).toEqual({ App: "write" });
  });
  it("install on nRF52 with start fresh also erases data and external flash", () => {
    const ops = lightingFor(board("xiao_nrf52840"), "install", state({ keep: false }));
    expect(ops).toEqual({ App: "write", Bonds: "erase", "/lfs": "erase", [EXT_KEY]: "erase" });
  });
  it("install on ESP writes boot and app, erases otadata", () => {
    expect(lightingFor(board("xiao_esp32s3"), "install", state())).toEqual({
      "Boot + table": "write",
      otadata: "erase",
      "ota_0 (app)": "write",
    });
  });
  it("backup reads everything on ESP, but not free or bootloader space on nRF", () => {
    const esp = lightingFor(board("xiao_esp32s3"), "backup", state());
    expect(esp["Unused"]).toBe("read");
    const nrf = lightingFor(board("xiao_nrf52840"), "backup", state());
    expect(nrf["Bootloader"]).toBeUndefined();
    expect(nrf["App"]).toBe("read");
    expect(nrf[EXT_KEY]).toBe("read");
    const p54 = lightingFor(board("xiao_nrf54l15"), "backup", state());
    expect(p54["Unused"]).toBeUndefined();
  });
  it("restore lights nothing until a file is chosen, then data, or data plus app", () => {
    const b = board("xiao_nrf52840");
    expect(lightingFor(b, "restore", state())).toEqual({});
    const data = lightingFor(
      b,
      "restore",
      state({ bk: { name: "x", from: "x", same: true, full: false, content: "" } }),
    );
    expect(data).toEqual({ Bonds: "write", "/lfs": "write", [EXT_KEY]: "write" });
    const full = lightingFor(
      b,
      "restore",
      state({ bk: { name: "x", from: "x", same: true, full: true, content: "" } }),
    );
    expect(full["App"]).toBe("write");
    expect(full["SoftDevice"]).toBe("write");
    expect(full["Bootloader"]).toBeUndefined();
  });
  it("erase follows the checkboxes", () => {
    const b = board("xiao_nrf52840");
    expect(
      lightingFor(b, "erase", state({ wipe: { bonds: false, lfs: true, ext: false } })),
    ).toEqual({ "/lfs": "erase" });
    expect(
      lightingFor(b, "erase", state({ wipe: { bonds: false, lfs: false, ext: false } })),
    ).toEqual({});
    // No external flash on this board: the ext box does nothing.
    expect(
      lightingFor(
        board("heltec_t1"),
        "erase",
        state({ wipe: { bonds: false, lfs: false, ext: true } }),
      ),
    ).toEqual({});
  });
  it("bootloader update lights nothing when OTAFIX is already there", () => {
    expect(lightingFor(board("xiao_nrf52840"), "bootloader", state())).toEqual({});
  });
  it("bootloader update erases the app when ending with no firmware", () => {
    const b = board("lilygo_techo");
    expect(lightingFor(b, "bootloader", state())["App"]).toBe("write");
    expect(lightingFor(b, "bootloader", state({ blFw: "none" }))["App"]).toBe("erase");
    expect(lightingFor(b, "bootloader", state())["Bootloader"]).toBe("write");
  });
  it("is pure on a minimal board", () => {
    expect(
      regionOps({ chip: "nRF52840", regions: [], hasExt: false, otafix: false }, "backup", opts),
    ).toEqual({});
  });
});

describe("canStart", () => {
  const good = "correct horse";
  it("is off while running", () => {
    expect(canStart(board("xiao_nrf52840"), state({ running: true }))).toBe(false);
  });
  it("install works unless the board has no release yet", () => {
    expect(canStart(board("xiao_nrf52840"), state())).toBe(true);
    expect(canStart(board("ablabs_lr2021"), state())).toBe(false);
  });
  it("backup needs a matching passphrase when encrypting", () => {
    const b = board("xiao_nrf52840");
    expect(canStart(b, state({ tab: "backup" }))).toBe(false);
    expect(canStart(b, state({ tab: "backup", pw1: good, pw2: good }))).toBe(true);
    expect(canStart(b, state({ tab: "backup", pw1: good, pw2: "other" }))).toBe(false);
    expect(canStart(b, state({ tab: "backup", enc: false }))).toBe(true);
  });
  it("restore needs a file, and a clone acknowledgement for another node", () => {
    const b = board("xiao_nrf52840");
    const f = { name: "x", from: "y", full: false, content: "" };
    expect(canStart(b, state({ tab: "restore" }))).toBe(false);
    expect(canStart(b, state({ tab: "restore", bk: { ...f, same: true } }))).toBe(true);
    expect(canStart(b, state({ tab: "restore", bk: { ...f, same: false } }))).toBe(false);
    expect(canStart(b, state({ tab: "restore", bk: { ...f, same: false }, clone: true }))).toBe(
      true,
    );
  });
  it("erase needs the typed code and at least one thing to erase", () => {
    const b = board("xiao_nrf52840");
    expect(canStart(b, state({ tab: "erase" }))).toBe(false);
    expect(canStart(b, state({ tab: "erase", confirm: "55b1" }))).toBe(true);
    expect(canStart(b, state({ tab: "erase", confirm: "nope" }))).toBe(false);
    const none = { bonds: false, lfs: false, ext: true };
    expect(canStart(board("heltec_t1"), state({ tab: "erase", confirm: "4F08", wipe: none }))).toBe(
      false,
    );
  });
  it("bootloader update is off when OTAFIX is current and needs a passphrase to save", () => {
    expect(canStart(board("xiao_nrf52840"), state({ tab: "bootloader" }))).toBe(false);
    const t = board("lilygo_techo");
    expect(canStart(t, state({ tab: "bootloader" }))).toBe(false);
    expect(canStart(t, state({ tab: "bootloader", pw1: good, pw2: good }))).toBe(true);
    expect(canStart(t, state({ tab: "bootloader", blSave: false }))).toBe(true);
  });
});
