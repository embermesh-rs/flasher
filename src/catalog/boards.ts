// The board catalog: layouts from em-web `boards()`, display data from boards-ui, filtered by
// policy. `catalogBoards()` reads the loaded wasm; tests can feed `buildBoards` (and board-data.ts).
import { boards as emBoards, espChecks, gdfu as emGdfu } from "../wasm/em";
import type { BoardInfo } from "../wasm/types";
import type { RegionId, TabId, UiBoard, UiGdfu, UiRegion } from "../ui/state";
import { formatSize } from "../ui/format";
import { isCp2102 } from "../transport/usb-ids";
import { boardData } from "./board-data";
import { boardUi } from "./boards-ui";
import {
  downloadsFor,
  gdfuFor,
  gdfuPin,
  gdfuTested,
  installImages,
  listedBoards,
  otafixFor,
  ROLE_ORDER,
  rolesNotOffered,
} from "./policy";
import { GDFU_BANDS, type ManifestFile } from "./types";

function region(id: RegionId, name: string, start: number, end: number): UiRegion {
  const kind = id === "bonds" || id === "lfs" || id === "ext" ? "data" : id === "sys" ? "sys" : id;
  return { id, name, start, end, kind };
}

/**
 * The internal flash as a bar: SoftDevice (nRF52 only), app, bonds, /lfs, then whatever is left
 * (the bootloader on nRF52, unused space elsewhere). On ESP the "app" region is everything below
 * the data windows, because the partition layout inside it is only known from an image.
 */
export function internalRegions(b: BoardInfo): UiRegion[] {
  const bondAddr = b.backupFiles.find((f) => f.name === "bond.bin")?.addr;
  const lfsAddr = b.backupFiles.find((f) => f.name === "lfs.bin")?.addr;
  const bonds = b.data.find((r) => r.addr === bondAddr);
  const lfs = b.data.find((r) => r.addr === lfsAddr);
  const out: UiRegion[] = [];
  const dataStart = Math.min(...b.data.map((r) => r.addr), b.flashSize);
  if (b.chip === "ESP32-S3") {
    out.push(region("app", "Boot, table and app slots", 0, dataStart));
  } else {
    if (b.app.addr > 0) out.push(region("sys", "SoftDevice", 0, b.app.addr));
    out.push(region("app", "App", b.app.addr, b.app.addr + b.app.len));
  }
  if (bonds) out.push(region("bonds", "Bonds", bonds.addr, bonds.addr + bonds.len));
  if (lfs) out.push(region("lfs", "/lfs", lfs.addr, lfs.addr + lfs.len));
  const sorted = out.sort((x, y) => x.start - y.start);
  const end = sorted[sorted.length - 1]?.end ?? 0;
  if (end < b.flashSize) {
    sorted.push(
      b.chip === "nRF52840"
        ? region("boot", "Bootloader", end, b.flashSize)
        : region("free", "Unused", end, b.flashSize),
    );
  }
  return sorted;
}

function flashLabel(b: BoardInfo): string {
  const main = b.chip === "nRF54L15" ? `${formatSize(b.flashSize)} RRAM` : formatSize(b.flashSize);
  return b.ext ? `${main} + ${formatSize(b.ext.len)} QSPI` : main;
}

function viaLabel(b: BoardInfo): string {
  if (b.usb === "uart-bridge") {
    return isCp2102(b)
      ? "Web Serial, CP2102 USB to UART bridge (10C4:EA60)"
      : "Web Serial, USB to UART bridge";
  }
  return b.chip === "ESP32-S3"
    ? "Web Serial, USB-Serial-JTAG (303A:1001)"
    : b.chip === "nRF52840"
      ? "Web Serial, app CDC then bootloader CDC"
      : "WebUSB to the on-board debug probe";
}

/** One board as the UI sees it, with no release applied (no roles) and no device connected. */
export function toUiBoard(b: BoardInfo): UiBoard | null {
  const ui = boardUi(b.name);
  if (ui === null) return null;
  const tabs: TabId[] =
    b.chip === "nRF52840"
      ? ["install", "backup", "restore", "erase", "bootloader"]
      : b.chip === "ESP32-S3"
        ? ["install", "backup", "restore", "erase", "recover"]
        : ["install", "backup", "restore", "erase", "recover"];
  return {
    id: b.name,
    name: ui.name,
    maker: ui.maker,
    chip: b.chip,
    status: b.status === "untested" ? "untested" : "ok",
    via: viaLabel(b),
    idKind: b.chip === "ESP32-S3" ? "MAC" : b.chip === "nRF52840" ? "USB serial" : "Device ID",
    deviceId: "",
    firmware: "Not read yet",
    bootloader: "Not read yet",
    flash: flashLabel(b),
    otafix: "na",
    regions: internalRegions(b),
    ext: b.ext
      ? [region("ext", "External QSPI: contacts, channels", b.ext.addr, b.ext.addr + b.ext.len)]
      : null,
    tabs,
    roles: [],
    defaultRole: "companion",
    images: {},
    otafixImage: null,
    aliases: ui.aliases ?? "",
    notes: [ui.check, ui.antenna, ui.connect].filter((n) => n !== undefined),
    ...(ui.screen === undefined ? {} : { screen: ui.screen }),
    slowLink: b.usb === "uart-bridge",
  };
}

/**
 * The listed boards from a `boards()` result; `checks`: em-web has the ESP32-S3 board checks. A
 * board the site has no display data for (em-web has no page for it, or a malformed one) is left
 * out: the others still work.
 */
export function buildBoards(all: readonly BoardInfo[], checks = false): UiBoard[] {
  return listedBoards(all, checks).flatMap((b) => {
    const ui = toUiBoard(b);
    if (ui !== null) return [ui];
    const data = boardData(b.name);
    const why = data.kind === "malformed" ? data.why : "no page";
    console.warn(`Board ${b.name} is not listed (em-web: ${why}).`);
    return [];
  });
}

/** The listed boards, from the loaded wasm (call `initEm()` first). */
export function catalogBoards(): UiBoard[] {
  return buildBoards(emBoards(), espChecks !== null);
}

/**
 * The board's GDFU choice out of a release, or null when it has no package (for the drive's
 * Board-ID, when known). The caller decides whether em-web has the GDFU rules.
 */
export function uiGdfu(
  board: string,
  files: readonly ManifestFile[],
  driveBoardId?: string,
): UiGdfu | null {
  const found = gdfuFor(files, board, driveBoardId);
  const packages: UiGdfu["packages"] = {};
  for (const band of GDFU_BANDS) {
    const f = found[band];
    const pin = f === undefined ? null : gdfuPin(f);
    if (f !== undefined && pin !== null) packages[band] = { path: f.path, pin };
  }
  if (Object.keys(packages).length === 0) return null;
  return { packages, tested: gdfuTested(board), installed: false, finish: false };
}

/** The board with the roles and image names of a release: what its manifest lists for it. */
export function withRelease(
  b: UiBoard,
  files: readonly ManifestFile[],
  gdfuRules = emGdfu !== null,
): UiBoard {
  const images = installImages(files, { name: b.id, chip: b.chip });
  const roles = ROLE_ORDER.filter((r) => images[r] !== undefined);
  return {
    ...b,
    roles,
    defaultRole: roles.includes("companion") ? "companion" : (roles[0] ?? "companion"),
    images: Object.fromEntries(roles.map((r) => [r, images[r]?.path ?? ""])),
    notOffered: rolesNotOffered(files, { name: b.id, chip: b.chip }),
    downloads: downloadsFor(files, b.id),
    otafixImage: otafixFor(files, b.id)?.path ?? null,
    otafixPin: otafixFor(files, b.id)?.bootloader ?? null,
    gdfu: gdfuRules && b.chip === "nRF52840" ? uiGdfu(b.id, files) : null,
    wipeUf2: files.find((f) => f.kind === "wipe-uf2" && f.board === b.id)?.path ?? null,
  };
}
