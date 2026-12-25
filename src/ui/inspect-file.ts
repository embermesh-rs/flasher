// What to say about a firmware file of the user's own as soon as it is chosen. Advice only: the
// operations repeat every check before they write. It follows the local-file path of
// src/ops/flash.ts, so it does not say a file fits when the install would refuse it, as far as
// that can be known without a run. The file is untrusted: every failure ends as a result.
import { uf2ToBin } from "../drivers/nrf52/dfupkg";
import { parseIntelHex, sameSpans } from "../drivers/nrf54/hex";
import { APP_HEAD_LEN } from "../drivers/esp-board";
import { emCode, messageOf } from "../drivers/util";
import { OpError } from "../ops/common";
import { opsDeps } from "../ops/deps";
import { checkEspFile } from "../ops/esp-board";
import type { BoardInfo, EspReleaseLayout, Region, Verdict } from "../wasm/types";
import type { LocalFile } from "./state";

/**
 * `full`: brings its own bootloader. `app`: firmware only. `embermesh`: an EmberMesh ESP32-S3
 * build for this board's layout, which can also be installed with the contacts kept.
 */
export type FileCheck =
  | { ok: true; kind: "full" | "app" | "embermesh"; namesBoard: boolean; text: string }
  | { ok: false; text: string; code: string | null };

const NAMED = "Made for this board.";
const UNNAMED =
  "Right chip, and it fits the memory. The file doesn't say which board it is for: check its name.";
const LATER = "Firmware only: checked against the node when you connect.";
const LATER_IN_RUN = "Firmware only: checked against the node when the run starts.";
const LATER_UNNAMED = "The file doesn't say which board it is for: check its name.";

const OTHER_CHIP = "This file is for another kind of chip.";
const NO_FIT = "This file doesn't fit this board's memory.";
const DAMAGED = "This file is damaged. Download it again.";
const OTHER_BOARD = "This file is made for another board.";

/** The file type each chip takes. */
const EXTENSION: Record<BoardInfo["chip"], string> = {
  "ESP32-S3": ".bin",
  nRF52840: ".uf2",
  nRF54L15: ".hex",
};

/** Plain words for a refusal code of em-web (em-flashrules), or of the checks here. */
function words(board: BoardInfo, code: string, detail: string): string {
  switch (code) {
    case "E_EMPTY":
      return "This file is empty.";
    case "E_FORMAT_UNKNOWN":
      return `This is not a firmware file. Choose the ${EXTENSION[board.chip]} file.`;
    case "E_WRONG_CHIP":
    case "E_ESP_CHIP_ID":
    case "E_UF2_FAMILY":
      return OTHER_CHIP;
    case "E_WRONG_FORMAT":
      return `This file is for another kind of chip, or is not the ${EXTENSION[board.chip]} file.`;
    case "E_UF2_BASE":
      return "This file is for another board or SoftDevice version.";
    case "E_DFU_ZIP":
      return `This is an update package. Choose the ${EXTENSION[board.chip]} file.`;
    case "E_ESP_NODE_TABLE":
      return "This file can't go on this node alone. Choose the full image.";
    case "E_TOO_BIG":
    case "E_ESP_FLASH_SIZE":
    case "E_ESP_APP_SLOT_SIZE":
    case "E_UF2_RANGE":
    case "E_NRF54_RANGE":
      return NO_FIT;
    case "E_ESP_IMAGE_CORRUPT":
    case "E_UF2_MALFORMED":
    case "E_HEX_MALFORMED":
    case "E_ELF_MALFORMED":
      return DAMAGED;
    case "E_ESP_OTHER_BOARD":
    case "E_ESP_OTHER_TABLE":
      return OTHER_BOARD;
    case "E_ESP_TABLE":
      return "This full image has a partition table that can't be used. Download it again.";
    case "E_ESP_APP_HEADER":
      return "This is not a complete ESP32-S3 firmware file. Download it again.";
    case "E_ESP_SECURE_BOOT":
      return "This file is signed for secure boot, so it can't be installed here.";
    default:
      return `Can't be installed. ${detail}`;
  }
}

function refused(board: BoardInfo, code: string, detail: string): FileCheck {
  return { ok: false, code, text: words(board, code, detail) };
}

/** A check that threw: the operations' own refusals are already in plain words. */
function failed(e: unknown): FileCheck {
  const code = e instanceof OpError ? e.code : emCode(e);
  return { ok: false, code, text: `Can't be installed. ${messageOf(e)}` };
}

function passed(kind: "full" | "app" | "embermesh", namesBoard: boolean, more: string): FileCheck {
  const first = namesBoard ? NAMED : UNNAMED;
  return { ok: true, kind, namesBoard, text: more === "" ? first : `${first} ${more}` };
}

/** Whether an ESP32-S3 app's descriptor names this board; false with an em-web that cannot tell. */
function marked(board: BoardInfo, app: Uint8Array): boolean {
  const got = opsDeps().em.espChecks?.espAppBoard(app.subarray(0, APP_HEAD_LEN));
  return got?.kind === "marked" && got.board === board.name;
}

function overlaps(a: Region, b: Region): boolean {
  return a.addr < b.addr + b.len && b.addr < a.addr + a.len;
}

/**
 * Firmware only is installed with the node's data kept, so, as in flash, a plan that writes into
 * the data (or that em-web warns about) is refused.
 */
function hitsData(board: BoardInfo, v: Verdict): boolean {
  const spans: Region[] = [...(v.plan?.touches ?? [])];
  for (const st of v.plan?.steps ?? []) {
    if (st.kind === "write") spans.push({ addr: st.addr, len: st.len });
    else if (st.kind === "program") spans.push(...st.spans);
  }
  return (
    v.warnings.some((w) => w.code === "W_OVERWRITES_DATA") ||
    board.data.some((w) => spans.some((s) => overlaps(s, w)))
  );
}

/** The EmberMesh layout of a merged file for this board, or null for any other file. */
function ownLayout(board: BoardInfo, bytes: Uint8Array): EspReleaseLayout | null {
  try {
    return opsDeps().em.espReleaseLayout(board.name, bytes);
  } catch {
    return null;
  }
}

async function inspectEsp(
  board: BoardInfo,
  bytes: Uint8Array,
  espTable: Uint8Array | undefined,
  connected: boolean,
): Promise<FileCheck> {
  const layout = ownLayout(board, bytes);
  let app: Uint8Array | null = null;
  if (layout !== null) {
    const { addr, len } = layout.appInMerged;
    if (len === 0 || len > layout.appSlot.len || addr + len > bytes.length) {
      return refused(board, "E_ESP_APP_SLOT_SIZE", "");
    }
    app = bytes.subarray(addr, addr + len);
  }
  try {
    const named = await checkEspFile({ board }, bytes, app);
    if (app !== null) {
      // checkEspFile answers true also when em-web cannot tell.
      return passed(
        "embermesh",
        named && opsDeps().em.espChecks !== null,
        "It is an EmberMesh build with its own bootloader. To keep your contacts, use the Install page.",
      );
    }
  } catch (e) {
    if (!(e instanceof OpError)) throw e;
    const made = e.code === "E_ESP_OTHER_BOARD" || e.code === "E_ESP_OTHER_TABLE";
    return { ok: false, code: e.code, text: made ? e.message : `Can't be installed. ${e.message}` };
  }
  const v = opsDeps().em.checkForeign(board.name, bytes, espTable);
  const no = v.refusals[0];
  if (no !== undefined) return refused(board, no.code, no.detail);
  if (v.needsNodeTable) {
    const namesBoard = marked(board, bytes);
    const text = `${connected ? LATER_IN_RUN : LATER} ${namesBoard ? NAMED : LATER_UNNAMED}`;
    return { ok: true, kind: "app", namesBoard, text };
  }
  if (v.plan === null) return refused(board, "E_REFUSED", "This file has no install plan.");
  if (v.confirm.includes("ReplaceBootloader")) {
    return passed("full", false, "It is a full image with its own bootloader.");
  }
  if (hitsData(board, v)) {
    return {
      ok: false,
      code: "E_PLAN_OVERWRITES_DATA",
      text: "This file can't go on this node alone without writing over its stored data. Choose the full image.",
    };
  }
  return passed("app", marked(board, bytes), "It is firmware only, with no bootloader.");
}

function inspectNrf(board: BoardInfo, bytes: Uint8Array): FileCheck {
  const v = opsDeps().em.checkForeign(board.name, bytes);
  const no = v.refusals[0];
  if (no !== undefined) return refused(board, no.code, no.detail);
  if (v.plan?.format !== "Uf2") {
    return refused(board, "E_UNSUPPORTED", "Only a .uf2 file can be installed on this board.");
  }
  // The install flattens the file itself, with rules of its own.
  const bin = uf2ToBin(bytes, board.app.addr, { maxEnd: board.app.addr + board.app.len });
  if (bin.every((x) => x === 0xff)) return refused(board, "E_EMPTY", "");
  return passed("app", false, "It is firmware only, with no bootloader.");
}

function inspectNrf54(board: BoardInfo, bytes: Uint8Array): FileCheck {
  const v = opsDeps().em.checkForeign(board.name, bytes);
  const no = v.refusals[0];
  if (no !== undefined) return refused(board, no.code, no.detail);
  if (v.plan?.format !== "IntelHex") {
    return refused(board, "E_UNSUPPORTED", "Only a .hex file can be installed on this board.");
  }
  const planned = v.plan.steps.flatMap((s) => (s.kind === "program" ? s.spans : []));
  // The install reads the bytes itself, with limits of its own, and both must agree.
  const spans = parseIntelHex(bytes);
  if (!sameSpans(spans, planned)) {
    return refused(board, "E_BAD_IMAGE", "The file's contents differ from what its check planned.");
  }
  if (spans.length === 0) return refused(board, "E_EMPTY", "");
  const end = board.app.addr + board.app.len;
  if (spans.some((s) => s.addr < board.app.addr || s.addr + s.data.length > end)) {
    return refused(board, "E_NRF54_RANGE", "");
  }
  return passed("app", false, "");
}

/**
 * `espTable`: the connected node's partition table (Identity.espTable); not given before Connect,
 * nor while `connected` once a run may have changed it.
 */
export async function inspectFile(
  board: BoardInfo,
  f: LocalFile,
  espTable?: Uint8Array,
  connected = false,
): Promise<FileCheck> {
  try {
    switch (board.chip) {
      case "ESP32-S3":
        return await inspectEsp(board, f.bytes, espTable, connected);
      case "nRF52840":
        return inspectNrf(board, f.bytes);
      case "nRF54L15":
        return inspectNrf54(board, f.bytes);
    }
  } catch (e) {
    return failed(e);
  }
}
