// Which boards and roles the site lists (FLASHER-DESIGN.md, "Board catalog").
import type { BoardInfo, Chip } from "../wasm/types";
import type { FirmwareKind, RoleId, UiRoleFiles } from "../ui/state";
import { boardData } from "./board-data";
import { GDFU_BANDS, type GdfuBand, type GdfuBootloader, type ManifestFile } from "./types";

/**
 * Fallback only: used for an em-web that does not report `BoardInfo.status` (absent or null). A newer em-web says
 * which boards are released, untested or unreleased, and then this list is not consulted.
 *
 * Boards such an em-web knows that the site never lists, whatever the manifest holds (the RAK3112
 * and RAK4631 are dev and test boards, never released, and so is the T-Deck while its display UI
 * is a prototype: the release workflow refuses `lilygo_tdeck_*` images). The ABLabs LR2021
 * carrier has no flash-map layout entry yet, so it stays out even though its chip has a driver.
 */
export const HIDDEN_BOARDS: readonly string[] = [
  "rak3112",
  "rak4631",
  "lilygo-tdeck",
  "ablabs-xiao-nrf54l15-lr2021",
];

/**
 * ESP32-S3 boards the site offered before em-web had its three board checks (`espAppBoard`,
 * `espBoardGate`, `espPsramCheck`). Never add a board here: every other one needs the checks and an
 * app marker, as a wrong image can drive a radio's pins or its power amplifier wrongly.
 */
const ESP_BEFORE_CHECKS: readonly string[] = ["xiao-esp32s3", "rak3112", "lilygo-tdeck"];

/**
 * Whether the site cannot check that a device is this board, so neither lists it nor connects to
 * it. `espChecks`: em-web has the checks. Without a marker the checks cannot tell a board's images
 * from another's. The boards from before the checks need them only when em-web reports something
 * to check.
 */
export function espUncheckable(b: BoardInfo, espChecks: boolean): boolean {
  if (b.chip !== "ESP32-S3") return false;
  if (!ESP_BEFORE_CHECKS.includes(b.name)) return !espChecks || b.appMarker == null;
  const checkable = b.appMarker != null || b.embeddedPsram != null || b.usb === "uart-bridge";
  return checkable && !espChecks;
}

/** Chips the site has a device driver for. */
export const CHIPS_WITH_DRIVER: readonly Chip[] = ["ESP32-S3", "nRF52840", "nRF54L15"];

/**
 * Boards shown in the picker. With `status` (em-web reports it): the released and untested boards
 * whose chip has a driver, and nothing else. Without it (an older em-web): `boards()` minus
 * HIDDEN_BOARDS, as before. An ESP32-S3 board that cannot be checked (`espUncheckable`) is never
 * shown.
 */
export function listedBoards(all: readonly BoardInfo[], espChecks = false): BoardInfo[] {
  return all.filter((b) => {
    if (!CHIPS_WITH_DRIVER.includes(b.chip) || espUncheckable(b, espChecks)) return false;
    if (b.status == null) return !HIDDEN_BOARDS.includes(b.name);
    return b.status === "released" || b.status === "untested";
  });
}

/** Roles in the order the UI shows them. */
export const ROLE_ORDER: readonly RoleId[] = [
  "companion",
  "repeater",
  "room-server",
  "sensor",
  "kiss",
  "observer",
];

function asRole(role: string | null): RoleId | null {
  return ROLE_ORDER.find((r) => r === role) ?? null;
}

/** The manifest kind of the file that installs a role, per chip. */
export function installKind(chip: Chip): ManifestFile["kind"] {
  switch (chip) {
    case "ESP32-S3":
      return "esp-ota";
    case "nRF52840":
      return "nrf-dfu";
    case "nRF54L15":
      return "nrf54-hex";
  }
}

/**
 * Install images of a board, by role: exactly the manifest entries bound to it (by `board` and
 * `role`, never by file name). A role the manifest does not list is not offered, so dev and
 * observer images appear only when the release workflow put them there.
 */
export function installImages(
  files: readonly ManifestFile[],
  board: Pick<BoardInfo, "name" | "chip">,
): Partial<Record<RoleId, ManifestFile>> {
  const kind = installKind(board.chip);
  const out: Partial<Record<RoleId, ManifestFile>> = {};
  for (const f of files) {
    const role = asRole(f.role);
    if (f.board === board.name && f.kind === kind && role !== null) out[role] ??= f;
  }
  return out;
}

/** The roles of a board, in UI order. */
export function rolesFor(
  files: readonly ManifestFile[],
  board: Pick<BoardInfo, "name" | "chip">,
): RoleId[] {
  const images = installImages(files, board);
  return ROLE_ORDER.filter((r) => images[r] !== undefined);
}

/** The kinds of file that are a role's firmware: what installs first, then the whole flash. */
const ROLE_KINDS: readonly FirmwareKind[] = [
  "nrf-uf2",
  "nrf-dfu",
  "esp-ota",
  "esp-merged",
  "nrf54-hex",
];

function asFirmwareKind(kind: string): FirmwareKind | null {
  return ROLE_KINDS.find((k) => k === kind) ?? null;
}

/**
 * The known roles in the order the site shows their downloads: the ones it installs, each uplink
 * role (named by `roleName`, not installed by this page) after its plain one.
 */
const DOWNLOAD_ORDER: readonly string[] = ROLE_ORDER.flatMap((r) =>
  r === "repeater" || r === "room-server" ? [r, `${r}-uplink`] : [r],
);

/**
 * The firmware files of a board, by role: every manifest entry bound to it (by `board` and `role`,
 * never by file name) that is a role's firmware, whether or not the page can install the role.
 * Roles this site does not know come last, in the manifest's order.
 */
export function downloadsFor(files: readonly ManifestFile[], board: string): UiRoleFiles[] {
  const roles = new Map<string, { kind: FirmwareKind; path: string }[]>();
  for (const f of files) {
    const kind = asFirmwareKind(f.kind);
    if (f.board !== board || f.role === null || kind === null) continue;
    roles.set(f.role, [...(roles.get(f.role) ?? []), { kind, path: f.path }]);
  }
  const rank = (role: string): number => {
    const at = DOWNLOAD_ORDER.indexOf(role);
    return at === -1 ? DOWNLOAD_ORDER.length : at;
  };
  return Array.from(roles, ([role, found]) => ({
    role,
    files: found.sort((a, b) => ROLE_KINDS.indexOf(a.kind) - ROLE_KINDS.indexOf(b.kind)),
  })).sort((a, b) => rank(a.role) - rank(b.role));
}

/**
 * The roles the release has firmware of for this board but the site does not offer, as the manifest
 * spells them, in its order: a role this site does not know, or one without the file it installs
 * from (on ESP32-S3 the OTA package).
 */
export function rolesNotOffered(
  files: readonly ManifestFile[],
  board: Pick<BoardInfo, "name" | "chip">,
): string[] {
  const offered: readonly string[] = rolesFor(files, board);
  const out = new Set<string>();
  for (const f of files) {
    if (f.board !== board.name || f.role === null || asFirmwareKind(f.kind) === null) continue;
    if (!offered.includes(f.role)) out.add(f.role);
  }
  return [...out];
}

/**
 * Boards whose OTAFIX update has passed on the bench (updater, double-press back to USB, wipe,
 * data restore, app install). Only these are offered the update. All four: 2026-12-07.
 *
 * FROZEN FALLBACK, only for an em-web without `page` in `boards()`. Never add a board here: a board
 * that passes the same bench run gets `otafixTested` in embermesh em-web/src/board_page.rs. Delete
 * the list once the vendored em-web has pages.
 */
export const OTAFIX_BENCH_TESTED: readonly string[] = [
  "heltec-t1",
  "rak3401-1w",
  "lilygo-techo",
  "xiao-nrf52840",
];

let otafixAll = false;

/** Whether the site offers the OTAFIX update for this board. */
export function otafixEnabled(board: string): boolean {
  if (otafixAll) return true;
  const data = boardData(board);
  if (data.kind === "none") return OTAFIX_BENCH_TESTED.includes(board);
  return data.kind === "page" && data.page.otafixTested;
}

/** Tests only: offer OTAFIX for every board (true) or only the bench-tested ones (false). */
export function setOtafixEnabled(on: boolean): void {
  otafixAll = on;
}

/**
 * The OTAFIX updater package of a board, if the manifest has one. A board can have several (one
 * per bootloader Board-ID, e.g. XIAO and XIAO Sense): with the drive's Board-ID, the one whose
 * `boardId` or `replacesBoardIds` names it; without, the first.
 *
 * `finishing`: for an update that stopped after the updater went on. `otafixEnabled` only decides
 * whether a new update is offered, so it does not apply then.
 */
export function otafixFor(
  files: readonly ManifestFile[],
  board: string,
  driveBoardId?: string,
  finishing = false,
): ManifestFile | null {
  if (!finishing && !otafixEnabled(board)) return null;
  const all = files.filter((f) => f.kind === "otafix-dfu" && f.board === board);
  if (driveBoardId === undefined) return all[0] ?? null;
  return all.find((f) => otafixAccepts(f, driveBoardId)) ?? null;
}

/** Whether an OTAFIX entry is for a bootloader reporting this Board-ID (its own or a stock one). */
export function otafixAccepts(f: ManifestFile, driveBoardId: string): boolean {
  const bl = f.bootloader;
  if (bl === undefined) return false;
  return bl.boardId === driveBoardId || (bl.replacesBoardIds ?? []).includes(driveBoardId);
}

export function isGdfuBand(v: unknown): v is GdfuBand {
  return GDFU_BANDS.some((b) => b === v);
}

/** The entry's bootloader when it is a GDFU build that names a known band, else null. */
export function gdfuPin(f: ManifestFile): GdfuBootloader | null {
  const bl = f.bootloader;
  if (f.kind !== "gdfu-dfu" || bl?.name !== "GDFU") return null;
  const { band } = bl;
  return isGdfuBand(band) ? { ...bl, band } : null;
}

/**
 * The GDFU updater packages of a board, one per band. With the drive's Board-ID, only those whose
 * `boardId` or `replacesBoardIds` names it.
 */
export function gdfuFor(
  files: readonly ManifestFile[],
  board: string,
  driveBoardId?: string,
): Partial<Record<GdfuBand, ManifestFile>> {
  const out: Partial<Record<GdfuBand, ManifestFile>> = {};
  for (const f of files) {
    const pin = gdfuPin(f);
    if (pin === null || f.board !== board) continue;
    if (driveBoardId !== undefined && !otafixAccepts(f, driveBoardId)) continue;
    // A package for this very Board-ID wins over one that only replaces it.
    if (pin.boardId === driveBoardId) out[pin.band] = f;
    else out[pin.band] ??= f;
  }
  return out;
}

/**
 * Every GDFU package a run may need before the drive's Board-ID is known: one per Board-ID, of
 * `band` when given (a XIAO and a XIAO Sense are one board with two packages).
 */
export function gdfuCandidates(
  files: readonly ManifestFile[],
  board: string,
  band?: GdfuBand,
): ManifestFile[] {
  const out = new Map<string, ManifestFile>();
  for (const f of files) {
    const pin = gdfuPin(f);
    if (pin === null || f.board !== board || (band !== undefined && pin.band !== band)) continue;
    if (!out.has(pin.boardId)) out.set(pin.boardId, f);
  }
  return [...out.values()];
}

/** Whether the GDFU install passed on the bench on this board. Unsaid is no. */
export function gdfuTested(board: string): boolean {
  const data = boardData(board);
  return data.kind === "page" && data.page.gdfuTested === true;
}
