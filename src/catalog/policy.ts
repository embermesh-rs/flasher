// Which boards and roles the site lists (FLASHER-DESIGN.md, "Board catalog").
import type { BoardInfo, Chip } from "../wasm/types";
import type { RoleId } from "../ui/state";
import { boardData } from "./board-data";
import type { ManifestFile } from "./types";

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
  "room_server",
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
