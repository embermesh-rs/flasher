// A stand-in for em-web's `gdfuCheck` and `gdfuAfterCheck`, which the vendored build does not have
// yet. It refuses what em-backup/src/gdfu.rs refuses, in the same order, including the rule that an
// installed GDFU or OTAFIX must report the package's own Board-ID (`replacesBoardIds` is for stock
// bootloaders only). gdfu.test.ts holds it to the real functions when em-web has them.
import { boards, parseBootInfo } from "../../src/wasm/em";
import type { EmError, GdfuChecks } from "../../src/wasm/types";

function refuse(code: string, message: string): never {
  const e: EmError & Error = Object.assign(new Error(message), { code });
  throw e;
}

interface Pin {
  name: string;
  version: string;
  boardId: string;
  replacesBoardIds: string[];
  softdevice: string;
}

function readPin(json: string): Pin {
  const v: unknown = JSON.parse(json);
  const o: Record<string, unknown> =
    typeof v === "object" && v !== null ? Object.fromEntries(Object.entries(v)) : {};
  const { name, version, boardId, softdevice } = o;
  const replaces: unknown = o["replacesBoardIds"] ?? [];
  if (
    name !== "GDFU" ||
    typeof version !== "string" ||
    typeof boardId !== "string" ||
    boardId === "" ||
    typeof softdevice !== "string" ||
    !Array.isArray(replaces) ||
    !replaces.every((x): x is string => typeof x === "string" && x !== "") ||
    parse(version)?.extra !== false
  ) {
    refuse("E_GDFU_INPUT", "the pinned bootloader is not usable");
  }
  return { name, version, boardId, softdevice, replacesBoardIds: replaces };
}

/**
 * A `gdfu-Y.M.K[-rcN][-emN]` as numbers in update order; `extra`: something followed, as in a
 * development build's `-dirty` or `+text`.
 */
function parse(full: string): { order: number[]; extra: boolean } | null {
  const plus = full.indexOf("+");
  if (plus === full.length - 1) return null;
  const token = plus === -1 ? full : full.slice(0, plus);
  if (!token.startsWith("gdfu-")) return null;
  const [core = "", ...parts] = token.slice(5).split("-");
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(core);
  if (m === null) return null;
  const nums = [Number(m[1]), Number(m[2]), Number(m[3])];
  // A release is above its candidates.
  let rc = Number.POSITIVE_INFINITY;
  let em = 0;
  for (const tag of ["rc", "em"] as const) {
    const part = parts[0];
    if (part === undefined || !part.startsWith(tag)) continue;
    const rest = part.slice(tag.length);
    if (!/^\d+$/.test(rest)) return null;
    if (tag === "rc") rc = Number(rest);
    else em = Number(rest);
    parts.shift();
  }
  if ([...nums, em, Number.isFinite(rc) ? rc : 0].some((n) => n > 0xffffffff)) return null;
  return { order: [...nums, rc, em], extra: plus !== -1 || parts.length > 0 };
}

const gdfuToken = (line: string): string | undefined =>
  line.split(/\s+/).find((w) => w.startsWith("gdfu-"));

/** A version em-backup's OTAFIX rules can read (the first word that starts with a digit). */
const stockReadable = (line: string): boolean =>
  /^\d+\.\d+/.test(
    line
      .split(/\s+/)
      .find((w) => /^[vV]?\d/.test(w))
      ?.replace(/^[vV]/, "") ?? "",
  );

const softdevice = (s: string): string =>
  s
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w !== "" && w !== "version")
    .map((w) => w.replace(/^v(?=\d)/, ""))
    .join(" ");

const APP_BASE: Record<string, number> = { "6": 0x26000, "7": 0x27000 };

export const fakeGdfu: GdfuChecks = {
  gdfuCheck(board, infoText, pinnedJson, reinstall) {
    const info = parseBootInfo(infoText);
    const layout = boards().find((b) => b.name === board && b.chip === "nRF52840");
    if (layout === undefined) refuse("E_LAYOUT", `${board} is not an nRF52840 board`);
    const appBase = layout.app.addr;
    const pin = readPin(pinnedJson);
    const want = parse(pin.version)?.order ?? [];
    const token = gdfuToken(info.version);
    const otaBootloader = token !== undefined || info.version.includes("OTAFIX");
    const replaced = !otaBootloader && pin.replacesBoardIds.includes(info.boardId);
    if (info.boardId !== pin.boardId && !replaced) {
      refuse("E_GDFU_BOARD", `the bootloader reports Board-ID ${info.boardId}`);
    }
    const sdMajor = /^s140 (\d+)\./.exec(softdevice(pin.softdevice))?.[1] ?? "";
    if (APP_BASE[sdMajor] !== appBase) {
      refuse("E_GDFU_SD", "the package's SoftDevice does not match the board");
    }
    if (softdevice(info.softdevice ?? "") !== softdevice(pin.softdevice)) {
      refuse("E_GDFU_SD", "the SoftDevice line is missing or different");
    }
    let switching = true;
    let same = false;
    if (token !== undefined) {
      const have = parse(token)?.order;
      if (have === undefined) refuse("E_GDFU_VERSION", "unreadable gdfu version");
      const at = have.findIndex((x, i) => x !== want[i]);
      same = at === -1;
      const newer = !same && (have[at] ?? 0) > (want[at] ?? 0);
      if (newer || (same && !reinstall)) {
        refuse("E_GDFU_NOT_NEWER", `the installed ${token} is not older than ${pin.version}`);
      }
      switching = false;
    } else if (!replaced && !stockReadable(info.version)) {
      refuse("E_GDFU_VERSION", "the installed bootloader version cannot be read");
    }
    return { from: info.version, to: pin.version, appBase, switching, reinstall: same };
  },
  gdfuAfterCheck(infoText, pinnedJson) {
    const info = parseBootInfo(infoText);
    const pin = readPin(pinnedJson);
    const have = parse(gdfuToken(info.version) ?? "");
    const same = have?.extra === false && have.order.join() === parse(pin.version)?.order.join();
    if (info.boardId !== pin.boardId || !same) {
      refuse("E_GDFU_NOT_APPLIED", "the update was not applied");
    }
  },
};
