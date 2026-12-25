// inspectFile against the real em-web: what each kind of file of the user's own is told, and that
// every refusal ends in plain words.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { boards } from "../../vendor/em-web/em_web.js";
import { currentUf2, dfuZip } from "../../test/drivers/nrf52/fake-nrf";
import { hexOf, rec } from "../../test/drivers/nrf54/helpers";
import { appFor, tableFor } from "../../test/esp-boards";
import { loadEm } from "../../test/load-em";
import { appImage, mergedImage, oursTable } from "../../test/ops/esp-image";
import { foreignMerged, foreignTable } from "../../test/ops/esp-image-foreign";
import { opsDeps, setOpsDeps } from "../ops/deps";
import type { BoardInfo, Verdict } from "../wasm/types";
import { MAX_LOCAL_BYTES, readDropped, readDroppedFirmware } from "./files";
import { inspectFile, type FileCheck } from "./inspect-file";

let esp: BoardInfo;
// A board whose images carry a marker (the XIAO ESP32-S3's do not).
let v3: BoardInfo;
let nrf: BoardInfo;
let nrf54: BoardInfo;

beforeAll(() => {
  loadEm();
  const all = boards() as BoardInfo[];
  const of = (name: string): BoardInfo => {
    const b = all.find((x) => x.name === name);
    if (b === undefined) throw new Error(`no board ${name}`);
    return b;
  };
  esp = of("xiao-esp32s3");
  v3 = of("heltec-v3");
  nrf = of("rak3401-1w");
  nrf54 = of("xiao-nrf54l15");
});
afterEach(() => {
  setOpsDeps(null);
});

const check = (b: BoardInfo, bytes: Uint8Array, table?: Uint8Array): Promise<FileCheck> =>
  inspectFile(b, { name: "file", bytes }, table);

const UNNAMED =
  "Right chip, and it fits the memory. The file doesn't say which board it is for: check its name.";

const code = (b: Uint8Array): number[] => Array.from(b);
const data = Uint8Array.from({ length: 4096 }, (_, i) => (i * 7 + 1) & 0xff);
const uf2 = (base = nrf.app.addr, family?: number): Uint8Array => currentUf2(data, base, family);
const hex = (addr = 0): Uint8Array => hexOf([{ addr, data }]);

/** A merged image with the Heltec V3's own partition table. */
function mergedV3(app: Uint8Array): Uint8Array {
  const out = mergedImage(app);
  out.set(tableFor(v3.flashSize), 0x8000);
  return out;
}

/** A changed copy. */
function patched(b: Uint8Array, at: number, value: number): Uint8Array {
  const out = b.slice();
  out[at] = value;
  return out;
}

describe("files that can be installed", () => {
  it("an ESP32-S3 full image says it brings its own bootloader and names no board", async () => {
    expect(await check(esp, foreignMerged())).toEqual({
      ok: true,
      kind: "full",
      namesBoard: false,
      text: `${UNNAMED} It is a full image with its own bootloader.`,
    });
  });

  it("an EmberMesh build for the board is told apart, and sent to the Install page", async () => {
    const got = await check(v3, mergedV3(appFor("embermesh-hv3-companion")));
    expect(got).toMatchObject({ ok: true, kind: "embermesh", namesBoard: true });
    expect(got.text).toMatch(/^Made for this board\. .*own bootloader.*Install page\.$/);
  });

  it("an EmberMesh layout with an app that says nothing does not name the board", async () => {
    const got = await check(esp, mergedImage(appImage(0x44)));
    expect(got).toMatchObject({ ok: true, kind: "embermesh", namesBoard: false });
    expect(got.text.startsWith(UNNAMED)).toBe(true);
  });

  it("an ESP32-S3 app alone waits for the node before Connect", async () => {
    expect(await check(esp, appImage(0x22))).toEqual({
      ok: true,
      kind: "app",
      namesBoard: false,
      text: "Firmware only: checked against the node when you connect. The file doesn't say which board it is for: check its name.",
    });
    // Connected, but a run may have changed the table since.
    const later = await inspectFile(esp, { name: "f", bytes: appImage(0x22) }, undefined, true);
    expect(later.text).toMatch(/^Firmware only: checked against the node when the run starts\./);
    const named = await check(v3, appFor("embermesh-hv3-companion"));
    expect(named).toMatchObject({ ok: true, kind: "app", namesBoard: true });
    expect(named.text).toContain("Made for this board.");
  });

  it("an ESP32-S3 app alone fits a node with a table of its own", async () => {
    expect(await check(esp, appImage(0x22), foreignTable())).toEqual({
      ok: true,
      kind: "app",
      namesBoard: false,
      text: `${UNNAMED} It is firmware only, with no bootloader.`,
    });
  });

  it("a UF2 and a HEX file", async () => {
    expect(await check(nrf, uf2())).toEqual({
      ok: true,
      kind: "app",
      namesBoard: false,
      text: `${UNNAMED} It is firmware only, with no bootloader.`,
    });
    expect(await check(nrf54, hex())).toEqual({
      ok: true,
      kind: "app",
      namesBoard: false,
      text: UNNAMED,
    });
  });
});

async function no(
  b: BoardInfo,
  bytes: Uint8Array,
  want: string | null,
  text: RegExp,
  table?: Uint8Array,
): Promise<void> {
  const got = await check(b, bytes, table);
  expect(got).toMatchObject({ ok: false, code: want });
  expect(got.text).toMatch(text);
}

describe("refused files", () => {
  it("empty, and not firmware at all", async () => {
    for (const b of [esp, nrf, nrf54]) await no(b, new Uint8Array(0), "E_EMPTY", /is empty/);
    await no(esp, new Uint8Array(64), "E_FORMAT_UNKNOWN", /not a firmware file.*\.bin/);
  });

  it("another kind of chip or format", async () => {
    await no(esp, uf2(), "E_WRONG_CHIP", /another kind of chip/);
    await no(esp, hex(), "E_WRONG_CHIP", /another kind of chip/);
    await no(nrf, appImage(0x22), "E_WRONG_CHIP", /another kind of chip/);
    await no(nrf, hex(), "E_WRONG_FORMAT", /\.uf2 file/);
    // The chip id of the image header: 0 is the ESP32.
    await no(esp, patched(appImage(0x22), 12, 0), "E_ESP_CHIP_ID", /another kind of chip/);
    await no(nrf, uf2(nrf.app.addr, 0xe48bff56), "E_UF2_FAMILY", /another kind of chip/);
  });

  it("another board or SoftDevice version, and an update package", async () => {
    await no(nrf, uf2(nrf.app.addr + 0x1000), "E_UF2_BASE", /SoftDevice version/);
    for (const [b, ext] of [
      [nrf, ".uf2"],
      [esp, ".bin"],
    ] as const) {
      await no(b, dfuZip(data), "E_DFU_ZIP", new RegExp(`update package.*\\${ext}`));
    }
  });

  it("does not fit the memory", async () => {
    const long = new Uint8Array(esp.flashSize + 1);
    long.set(appImage(0x22));
    await no(esp, long, "E_TOO_BIG", /doesn't fit/);
    // Flash size nibble 4: 16 MB on an 8 MB board.
    await no(esp, patched(appImage(0x22), 3, 0x4f), "E_ESP_FLASH_SIZE", /doesn't fit/);
    const big = currentUf2(new Uint8Array(nrf.app.len + 256), nrf.app.addr);
    await no(nrf, big, "E_UF2_RANGE", /doesn't fit/);
    await no(nrf54, hex(nrf54.app.addr + nrf54.app.len), "E_NRF54_RANGE", /doesn't fit/);
    const small = oursTable();
    await no(esp, appImage(0x22, 0x310000), "E_ESP_NODE_TABLE", /full image/, small);
  });

  it("damaged or truncated", async () => {
    const app = appImage(0x22);
    await no(esp, app.subarray(0, app.length - 8), "E_ESP_IMAGE_CORRUPT", /damaged/);
    await no(esp, app.subarray(0, 10), "E_ESP_APP_HEADER", /not a complete/);
    await no(nrf, uf2().subarray(0, 700), "E_UF2_MALFORMED", /damaged/);
    await no(nrf54, hex().subarray(0, 100), "E_HEX_MALFORMED", /damaged/);
    await no(esp, foreignMerged().slice(0, 0x9000), "E_ESP_TABLE", /partition table/);
  });

  it("an app alone on a node with EmberMesh's own table needs the full image", async () => {
    await no(esp, appImage(0x22), "E_ESP_NODE_TABLE", /Choose the full image/, oursTable());
  });

  it("an app alone whose slot on the node is over the data", async () => {
    const table = foreignTable();
    // Move app0 (the third row) to 0x3a0000, where EmberMesh's stored data is.
    new DataView(table.buffer).setUint32(2 * 32 + 4, 0x3a0000, true);
    new DataView(table.buffer).setUint32(2 * 32 + 8, 0x100000, true);
    table.fill(0xff, 3 * 32);
    await no(esp, appImage(0x22), "E_PLAN_OVERWRITES_DATA", /stored data/, table);
  });

  it("made for another board, or an EmberMesh build that names none", async () => {
    const other = appFor("embermesh-hv3-companion");
    await no(esp, other, "E_ESP_OTHER_BOARD", /made for the .*Choose a file/);
    await no(esp, mergedImage(other), "E_ESP_OTHER_BOARD", /made for the/);
    const unmarked = mergedV3(appFor("embermesh-companion"));
    await no(v3, unmarked, "E_ESP_UNMARKED", /Can't be installed.*does not say/);
  });

  it("a UF2 that em-web takes but the install does not", async () => {
    // All erased: there is no app to send.
    const blank = currentUf2(new Uint8Array(4096).fill(0xff), nrf.app.addr);
    expect(opsDeps().em.checkForeign(nrf.name, blank).refusals).toEqual([]);
    await no(nrf, blank, "E_EMPTY", /is empty/);
  });

  it("a HEX file with no end record or with more than the install reads", async () => {
    const text = new TextEncoder().encode(rec(0, 0, code(data.subarray(0, 16))) + "\r\n");
    await no(nrf54, text, "E_HEX_MALFORMED", /damaged/);
    // em-web takes this one: a good file, padded past the install's own limit of 8 MiB.
    const long = new Uint8Array(8 * 1024 * 1024 + 1).fill(0x0a);
    long.set(hex());
    expect(opsDeps().em.checkForeign(nrf54.name, long).refusals).toEqual([]);
    await no(nrf54, long, "E_HEX", /HEX file is too large/);
  });

  /** em-web answering one refusal, for the codes no small file here produces. */
  function answers(refusal: string): void {
    const v: Verdict = {
      format: null,
      plan: null,
      needsNodeTable: false,
      confirm: [],
      warnings: [],
      refusals: [{ code: refusal, detail: "the detail" }],
    };
    setOpsDeps({ em: { ...opsDeps().em, checkForeign: () => v } });
  }

  it.each([
    ["E_ESP_APP_SLOT_SIZE", /doesn't fit/],
    ["E_ESP_SECURE_BOOT", /secure boot/],
    ["E_ELF_MALFORMED", /damaged/],
    ["E_ESP_OTHER_BOARD", /another board/],
    ["E_SOMETHING_NEW", /^Can't be installed\. the detail$/],
  ])("%s", async (refusal, text) => {
    answers(refusal);
    await no(esp, appImage(0x22), refusal, text);
  });

  it("does not throw when em-web does", async () => {
    setOpsDeps({
      em: {
        ...opsDeps().em,
        checkForeign: vi.fn(() => {
          // eslint-disable-next-line @typescript-eslint/only-throw-error -- em-web's error shape
          throw { code: "E_INPUT", message: "bad input" };
        }),
      },
    });
    for (const b of [esp, nrf, nrf54]) await no(b, data, "E_INPUT", /bad input/);
  });
});

describe("a dropped file", () => {
  it("is read like a chosen one", async () => {
    const got = await readDroppedFirmware(new File([new Uint8Array([1, 2])], "a.uf2"));
    expect(got).toEqual({ name: "a.uf2", bytes: new Uint8Array([1, 2]) });
  });

  it("has a name that can't break up a dialog, short enough to show", async () => {
    const name = async (n: string): Promise<string> =>
      (await readDroppedFirmware(new File([], n))).name;
    expect(await name("a\n\nb\u202ec\u2028d\u0000.uf2")).toBe("a__b_c_d_.uf2");
    expect((await readDropped(new File([], "x\ny.embackup"))).name).toBe("x_y.embackup");
    expect(await name(`${"a".repeat(116)}.uf2`)).toBe(`${"a".repeat(116)}.uf2`);
    expect(await name(`${"a".repeat(117)}.uf2`)).toBe(`${"a".repeat(116)}.uf2`);
    expect(await name(`x.${"b".repeat(300)}`)).toHaveLength(120);
    expect(Array.from(await name("\u{1f4e1}".repeat(200)))).toHaveLength(120);
  });

  it("is refused over the size limit, before it is read", async () => {
    const file = new File([], "big.bin");
    const read = vi.fn();
    Object.defineProperties(file, {
      size: { value: MAX_LOCAL_BYTES + 1 },
      arrayBuffer: { value: read },
    });
    await expect(readDroppedFirmware(file)).rejects.toMatchObject({
      code: "E_FILE_TOO_BIG",
      message: "big.bin is too large to be firmware.",
    });
    expect(read).not.toHaveBeenCalled();
  });
});
