// Flash: install a release image (or a local one, with checks) on a node.
// ESP32-S3: boot and app written in place. nRF52840: the release DFU zip (or a release/local UF2
// flattened and packaged) sent to the bootloader; with keepData=false the data is erased through
// maint first, then the app goes on.
//
// Order: request and chip checks, identify, every image and plan check (seconds, no device read,
// nothing asked), the session backup requirement, one confirm, then the writes. The confirm lists
// everything the user agrees to at once: the node's facts, an unverified file and what em-web asks
// about it, and erasing the data. With `backupFirst` the run takes and saves the backup itself,
// between the confirm and the first write. A backup found on nRF52 by its app.bin is proven to be this
// node's (maint INFO) before the first write.
import { MIN_PASSPHRASE_CODE_POINTS, passphraseLength } from "../backup/envelope";
import { VerifiedImage } from "../catalog/manifest";
import { noProofText } from "../drivers/nrf52/app-proof";
import {
  NRF52840_UNLOCK_REV,
  NRF52_DEVICE_TYPE,
  parseInitPacket,
  readDfuZip,
  uf2ToBin,
} from "../drivers/nrf52/dfupkg";
import { HexError, parseIntelHex, sameSpans, type HexSpan } from "../drivers/nrf54/hex";
import {
  DeviceError,
  type DeviceDriver,
  type Identity,
  type InstallImage,
  type RunCtx,
} from "../drivers/types";
import { messageOf } from "../drivers/util";
import type { BackupFileName, EspReleaseLayout, Region, Verdict } from "../wasm/types";
import {
  DATA_ORDER,
  deviceIdOf,
  OpError,
  RUN_AGAIN,
  Run,
  ask,
  askFirst,
  checkAbort,
  cleanupCtx,
  confirmBackupDevice,
  dataRiskError,
  factsText,
  fromEm,
  hasNoApp,
  identifyBoard,
  isEsp,
  isNrf,
  isNrf54,
  leaveNrf,
  planConfirmAsks,
  restartAfter,
  saveBackup,
  sayWaitsInLoader,
  sessionBackupFor,
  takeBackup,
  unproven,
  WAITS_IN_LOADER,
  windowText,
  type Ask,
  type NrfDriver,
} from "./common";
import { opsDeps } from "./deps";
import {
  checkEspFile,
  espFlashGate,
  requireCurrentEspBackup,
  requireEspBackup,
  requireEspBoard,
} from "./esp-board";
import { clearForFinish, fileForFinish, markForFinish } from "./session";
import type { BackupFirst, FlashRequest, ImageSource, Session, SessionBackup } from "./types";
import { askForData, dropBackup, fromNode, nameForFinish, type OpenedFile } from "./unproven";

/** `FlashRequest` plus the release's `.ota` file, which the base contract has no field for. */
export type FlashRequestEsp = FlashRequest & { ota?: VerifiedImage | null };

/** True when the write needs a session backup first (design, "Safety ordering"). */
export function needsBackup(image: ImageSource, keepData: boolean, id: Identity): boolean {
  return !(image instanceof VerifiedImage && keepData && id.firmware === "embermesh");
}

function checkAcknowledged(image: ImageSource): void {
  if (image instanceof VerifiedImage) return;
  const given: unknown = image.acknowledged;
  if (given !== true) {
    throw new OpError(
      "E_NOT_ACKNOWLEDGED",
      "This file is not from a signed release. Acknowledge the risk before using it.",
    );
  }
}

/**
 * With a Board-ID the page does not know, nothing says which board is attached, so only release
 * images go on: `cargo xtask` never allows a foreign image then.
 */
export function refuseUnverified(id: Identity, image: ImageSource): void {
  if (id.unknownBootloader === undefined || image instanceof VerifiedImage) return;
  throw new OpError(
    "E_BOOTLOADER",
    "The page does not know this bootloader's Board-ID, so only EmberMesh images from the release list can be installed. Nothing was written.",
  );
}

function sub(b: Uint8Array, addr: number, len: number): Uint8Array {
  if (addr < 0 || len < 0 || addr + len > b.length) {
    throw new OpError("E_BAD_IMAGE", "The image is shorter than its layout says.");
  }
  return b.subarray(addr, addr + len);
}

type EspInstall = Extract<InstallImage, { kind: "esp" }>;

function verifiedEsp(
  d: DeviceDriver,
  image: VerifiedImage,
  role: string | null,
  ota: VerifiedImage | null,
): InstallImage {
  const deps = opsDeps();
  const board = d.board.name;
  if (image.entry.kind !== "esp-merged") {
    throw new OpError("E_BAD_IMAGE", `${image.entry.path} is not an ESP32-S3 merged image.`);
  }
  if (image.entry.board !== board) {
    throw new OpError(
      "E_BOARD_MISMATCH",
      `${image.entry.path} is for ${image.entry.board ?? "no board"}, not ${board}.`,
    );
  }
  const want = role ?? image.entry.role;
  let layout: EspReleaseLayout;
  try {
    layout = deps.em.espReleaseLayout(board, image.bytes);
  } catch (e) {
    throw fromEm(e, "E_BAD_IMAGE", "The release image has an unexpected layout");
  }
  let app: Uint8Array;
  if (ota !== null) {
    if (ota.entry.kind !== "esp-ota" || ota.entry.board !== board) {
      throw new OpError("E_BAD_IMAGE", `${ota.entry.path} is not an OTA package for ${board}.`);
    }
    if (want === null || ota.entry.role !== want) {
      throw new OpError("E_BAD_IMAGE", "The OTA package is for a different role than the image.");
    }
    try {
      const info = deps.em.verifyOta(ota.bytes, board, want, deps.otaPubkey);
      app = sub(ota.bytes, info.bodyOffset, info.bodyLen);
    } catch (e) {
      throw fromEm(e, "E_BAD_IMAGE", "The OTA package did not verify");
    }
  } else {
    app = sub(image.bytes, layout.appInMerged.addr, layout.appInMerged.len);
  }
  if (app.length === 0 || app.length > layout.appSlot.len) {
    throw new OpError("E_BAD_IMAGE", "The app does not fit its slot.");
  }
  return espInstall(image.bytes, layout, app);
}

/**
 * The writes of an EmberMesh install, the partition table last: it is what makes the node
 * EmberMesh's, so an install that stops anywhere before leaves a node that counts as what it was
 * (other firmware, blank, or EmberMesh with the same table) and can be backed up and installed
 * again. The table with no marked app behind it would be refused by Back up and Install alike.
 */
function espInstall(merged: Uint8Array, layout: EspReleaseLayout, app: Uint8Array): EspInstall {
  const { appSlot, otadata, boot } = layout;
  return {
    kind: "esp",
    writes: [
      { name: "app", addr: appSlot.addr, data: app },
      { name: "otadata", addr: otadata.addr, data: new Uint8Array(otadata.len).fill(0xff) },
      {
        name: "bootloader and partition table",
        addr: boot.addr,
        data: sub(merged, boot.addr, boot.len),
      },
    ],
    blankOtadata: null,
  };
}

/**
 * Warnings from checkForeign that mean the install itself writes over the data. W_IDENTITY_AT_RISK
 * is not one: em-flashrules always emits it (the other firmware may touch the data later), so it
 * stays a warning in the confirm, with the session backup required.
 */
const DATA_RISK: readonly string[] = ["W_OVERWRITES_DATA"];

function overlaps(a: Region, b: Region): boolean {
  return a.addr < b.addr + b.len && b.addr < a.addr + a.len;
}

/**
 * Keeping data: refuse a foreign plan that writes into a data window of the board, or that
 * em-web warns puts the data at risk. "Start fresh" (keepData=false, after a backup) is the way.
 */
function refuseDataRisk(d: DeviceDriver, v: Verdict, keepData: boolean): void {
  if (!keepData) return;
  const spans: Region[] = [...(v.plan?.touches ?? [])];
  for (const st of v.plan?.steps ?? []) {
    if (st.kind === "write") spans.push({ addr: st.addr, len: st.len });
    else if (st.kind === "program") spans.push(...st.spans);
  }
  const hit = d.board.data.find((w) => spans.some((sp) => overlaps(sp, w)));
  const risk = v.warnings.filter((w) => DATA_RISK.includes(w.code));
  if (hit === undefined && risk.length === 0) return;
  throw dataRiskError([
    ...(hit === undefined ? [] : [windowText(hit)]),
    ...risk.map((w) => `${w.code}: ${w.detail}`),
  ]);
}

/**
 * An install checked and planned (no user asked, nothing read), the questions still due, and a
 * line for the log once they are answered.
 */
interface Planned<T> {
  img: T;
  asks: Ask[];
  note?: string;
}

/** The parts of a joined confirm, each under its own title. */
function partsText(parts: readonly Ask[]): string[] {
  return parts.map((a) => `${a.title}: ${a.body}`);
}

/** Ask a plan's questions as one confirm, under the first one's title (restore and otafix). */
async function askPlan(ctx: RunCtx, p: Planned<unknown>): Promise<void> {
  const [first, ...rest] = p.asks;
  if (first !== undefined) {
    await ask(ctx, { title: first.title, body: [first.body, ...partsText(rest)].join("\n\n") });
  }
  if (p.note !== undefined) ctx.log("info", p.note);
}

function unverifiedAsk(name: string, warnings: Verdict["warnings"]): Ask {
  return {
    title: "Install an unverified file",
    body: `${name} is not from a signed release. Nobody has checked it. It can stop the node from working, erase its contacts or expose its keys.${
      warnings.length > 0 ? `\n\n${warnings.map((w) => w.detail).join("\n")}` : ""
    }`,
  };
}

/** The confirm line for an install without a backup ("This is a new node"). */
export function skipBackupAsk(blank: boolean): Ask {
  return {
    title: "Install without a backup",
    body: blank
      ? "This node has no firmware, so there's nothing to back up."
      : "Anything on this node now, including any identity, contacts and settings, will not be saved and may be lost.",
  };
}

/**
 * The confirm line for an install that takes its own backup. `doubt`: why it is unverified. `nrf`:
 * an nRF52840, whose data can only be read by a tool that is sent over the app area.
 */
function backupFirstAsk(doubt: ReturnType<typeof unproven>, nrf: boolean): Ask {
  const lead = `A full backup of this node is taken first, and you save it as an encrypted file. ${
    nrf
      ? "A small tool runs in place of the app while the page reads the node. Your data is not changed, and the new firmware is not installed, until the file is saved. Keep it plugged in."
      : "Nothing is written to the node before that file is saved."
  }`;
  return {
    title: "Back up first",
    body:
      doubt === null
        ? lead
        : `${lead} The backup will be UNVERIFIED: it may hold only a part of the node's data. ${noProofText(doubt)} Keep any backup file you saved earlier.`,
  };
}

/**
 * What starting fresh erases. Only the areas where EmberMesh keeps its data are blanked, and other
 * firmware may keep keys anywhere, so only for EmberMesh does it say that the node's keys go.
 */
function erasedText(id: Identity): string {
  return id.firmware === "embermesh"
    ? "This install also erases the node's keys and contacts."
    : "This install also erases the areas where EmberMesh keeps its keys and contacts. Keys and passwords that other firmware saved elsewhere may stay in the flash.";
}

/** `startFreshAsk` for an install that takes its own backup. */
function freshAfterBackupAsk(id: Identity, unverified: boolean): Ask {
  return {
    title: "Erase contacts and identity",
    body: `${erasedText(id)} ${
      unverified
        ? "The backup saved first is UNVERIFIED: it may hold only a part of what is erased."
        : "The backup saved first has what is erased; restore it to get it back."
    }`,
  };
}

/**
 * What starting fresh does, as part of the install's confirm. `saved`: the session backup was
 * written to a file, so it is not the only copy. `unverified`: it may not hold everything.
 */
export function startFreshAsk(id: Identity, saved: boolean, unverified: boolean): Ask {
  return {
    title: "Erase contacts and identity",
    body: `${erasedText(id)} ${
      unverified
        ? `The backup ${saved ? "you saved" : "in this tab"} is UNVERIFIED: it may hold only a part of what is erased.`
        : saved
          ? "Your session backup was saved to a file; restore it to get back what is erased."
          : "Your session backup is the only copy."
    }`,
  };
}

/**
 * Keeping data, a local file whose plan writes into the data (or puts it at risk) is refused. Run
 * before identify, so nothing is asked, restarted or read for a file that cannot go on. The full
 * plan check follows identify; a file this cannot judge (unreadable, refused, no plan) is left to it.
 */
function preflightDataRisk(d: DeviceDriver, r: FlashRequest): void {
  const image = r.image;
  if (image instanceof VerifiedImage || !r.keepData) return;
  let verdict: Verdict;
  try {
    if (isEsp(d) && ownLayoutEsp(d, image.bytes) !== null) return;
    // Without the node's table: an app alone, which needs it, is judged after identify.
    verdict = opsDeps().em.checkForeign(d.board.name, image.bytes);
  } catch {
    return;
  }
  if (verdict.refusals.length > 0 || verdict.plan === null) return;
  refuseDataRisk(d, verdict, r.keepData);
}

/**
 * A local file that is an EmberMesh merged image for this board (its own partition table): the
 * same boot + app slot + otadata install as a release, so the data windows are left alone. Null
 * when the file is anything else.
 */
function ownLayoutEsp(
  d: DeviceDriver,
  bytes: Uint8Array,
): { img: EspInstall; app: Uint8Array } | null {
  let layout: EspReleaseLayout;
  try {
    layout = opsDeps().em.espReleaseLayout(d.board.name, bytes);
  } catch {
    return null;
  }
  const app = sub(bytes, layout.appInMerged.addr, layout.appInMerged.len);
  if (app.length === 0 || app.length > layout.appSlot.len) {
    throw new OpError("E_BAD_IMAGE", "The app does not fit its slot.");
  }
  return { img: espInstall(bytes, layout, app), app };
}

/** Refusals of an em-web verdict that leave nothing to install. */
function refusedOrNoPlan(v: Verdict, noPlan: string): asserts v is Verdict & { plan: object } {
  if (v.refusals.length > 0) {
    const why = v.refusals.map((r) => `${r.code}: ${r.detail}`).join("\n");
    throw new OpError("E_REFUSED", `This file cannot be installed.\n${why}`);
  }
  if (v.plan === null) throw new OpError("E_REFUSED", noPlan);
}

function checkLocal(d: DeviceDriver, bytes: Uint8Array, espTable?: Uint8Array): Verdict {
  try {
    return opsDeps().em.checkForeign(d.board.name, bytes, espTable);
  } catch (e) {
    throw fromEm(e, "E_BAD_IMAGE", "The file could not be checked");
  }
}

async function planLocalEsp(
  d: DeviceDriver,
  image: Extract<ImageSource, { verified: false }>,
  backedUp: boolean,
  table: Uint8Array | undefined,
  keepData: boolean,
): Promise<Planned<InstallImage>> {
  const own = ownLayoutEsp(d, image.bytes);
  const named = await checkEspFile(d, image.bytes, own?.app ?? null);
  if (own !== null) {
    return {
      img: own.img,
      asks: [
        unverifiedAsk(image.name, []),
        ...(named ? [] : planConfirmAsks(d, ["BoardUnverified"], "the bootloader")),
      ],
      note: `${image.name} carries EmberMesh's own table: installed like a release.`,
    };
  }
  // The node's table as it is now, not the backup's.
  const v = checkLocal(d, image.bytes, table);
  if (v.refusals.length === 0 && v.format === "EspApp" && !backedUp) {
    throw new OpError(
      "E_NO_BACKUP",
      "This is an app without a partition table, which goes into the layout the node has now: back up this device first.",
    );
  }
  refusedOrNoPlan(
    v,
    v.needsNodeTable
      ? "This is an app without a partition table, and this node's own table is not known."
      : "This file has no install plan.",
  );
  refuseDataRisk(d, v, keepData);
  const writes: { addr: number; data: Uint8Array }[] = [];
  let blankOtadata: Region | null = null;
  for (const st of v.plan.steps) {
    if (st.kind === "write") {
      writes.push({ addr: st.addr, data: sub(image.bytes, st.from, st.len) });
    } else if (st.kind === "eraseOtadata") {
      blankOtadata = { addr: st.addr, len: st.len };
    } else {
      throw new OpError("E_REFUSED", "This plan is not for an ESP32-S3.");
    }
  }
  return {
    img: { kind: "esp", writes, blankOtadata },
    asks: [
      unverifiedAsk(image.name, v.warnings),
      ...planConfirmAsks(d, v.confirm, "the bootloader and partition table"),
    ],
  };
}

async function planEsp(
  d: DeviceDriver,
  image: ImageSource,
  role: string | null,
  ota: VerifiedImage | null,
  /** There is a session backup of this node, or this run takes one before it writes. */
  backedUp: boolean,
  table: Uint8Array | undefined,
  keepData: boolean,
): Promise<Planned<InstallImage>> {
  checkAcknowledged(image);
  if (image instanceof VerifiedImage) {
    return { img: verifiedEsp(d, image, role, ota), asks: [] };
  }
  return planLocalEsp(d, image, backedUp, table, keepData);
}

/**
 * Build the install for an ESP image. Refuses before any write. Shared with restore.
 * `table` is the node's partition table, which an app-only file goes by; such a file also needs
 * `backup`, the session backup.
 * `keepData`: a local file that would write into (or put at risk) the data is refused.
 */
export async function prepareEspImage(
  d: DeviceDriver,
  image: ImageSource,
  role: string | null,
  ota: VerifiedImage | null,
  backup: SessionBackup | null,
  table: Uint8Array | undefined,
  keepData: boolean,
  ctx: RunCtx,
): Promise<InstallImage> {
  const p = await planEsp(d, image, role, ota, backup !== null, table, keepData);
  await askPlan(ctx, p);
  return p.img;
}

type NrfInstall = Extract<InstallImage, { kind: "nrf-dfu" }>;

/**
 * A release DFU zip, unzipped once from the verified bytes. Its init packet must be EmberMesh's
 * (device type, and the SoftDevice list the release manifest gives), and its one image the kind
 * the label needs: a bootloader for "bootloader" (with the unlock revision), an application otherwise.
 */
export function nrfZip(image: VerifiedImage, label: NrfInstall["label"]): NrfInstall {
  let z: ReturnType<typeof readDfuZip>;
  try {
    z = readDfuZip(image.bytes);
  } catch (e) {
    throw fromEm(e, "E_BAD_IMAGE", `${image.entry.path} is not a usable DFU package`);
  }
  const want = label === "bootloader" ? "bootloader" : "application";
  if (z.kind !== want) {
    throw new OpError(
      "E_BAD_IMAGE",
      `${image.entry.path} holds a${z.kind === "application" ? "n application" : " bootloader"} image; ${label} needs a${want === "application" ? "n application" : " bootloader"}.`,
    );
  }
  const init = parseInitPacket(z.dat);
  if (init.deviceType !== NRF52_DEVICE_TYPE) {
    throw new OpError(
      "E_BAD_IMAGE",
      `${image.entry.path} is not an EmberMesh nRF52 package (device type differs).`,
    );
  }
  if (want === "bootloader" && init.deviceRev !== NRF52840_UNLOCK_REV) {
    throw new OpError(
      "E_BAD_IMAGE",
      `${image.entry.path} lacks the nRF52840 unlock revision ${String(NRF52840_UNLOCK_REV)}, so the bootloader would refuse it.`,
    );
  }
  const sd = image.entry.dfu?.sdReq;
  if (
    sd !== undefined &&
    (sd.length !== init.sdReq.length || sd.some((x, i) => init.sdReq[i] !== x))
  ) {
    throw new OpError(
      "E_BAD_IMAGE",
      `${image.entry.path} requires a different SoftDevice than the manifest says.`,
    );
  }
  return { kind: "nrf-dfu", bin: z.bin, dat: z.dat, label };
}

/** A UF2 flattened from the board's app base and packaged with a generated init packet. */
async function nrfUf2(d: NrfDriver, bytes: Uint8Array): Promise<NrfInstall> {
  const app = d.board.app;
  let bin: Uint8Array;
  try {
    bin = uf2ToBin(bytes, app.addr, { maxEnd: app.addr + app.len });
  } catch (e) {
    throw fromEm(e, "E_BAD_IMAGE", "The UF2 file cannot be installed");
  }
  try {
    const pkg = await d.packageApp(bin);
    return { kind: "nrf-dfu", bin: pkg.bin, dat: pkg.dat, label: "app" };
  } finally {
    bin.fill(0);
  }
}

function verifiedNrf(d: NrfDriver, image: VerifiedImage, role: string | null): Promise<NrfInstall> {
  const e = image.entry;
  const board = d.board.name;
  if (e.board !== board) {
    throw new OpError(
      "E_BOARD_MISMATCH",
      `${e.path} is for ${e.board ?? "no board"}, not ${board}.`,
    );
  }
  if (role !== null && e.role !== role) {
    throw new OpError("E_BAD_IMAGE", `${e.path} is the ${e.role ?? "tool"} image, not ${role}.`);
  }
  if (e.kind === "nrf-dfu") {
    const img = nrfZip(image, "app");
    if (img.bin.length > d.board.app.len) {
      throw new OpError("E_BAD_IMAGE", "The app does not fit the app area.");
    }
    return Promise.resolve(img);
  }
  if (e.kind === "nrf-uf2") return nrfUf2(d, image.bytes);
  throw new OpError("E_BAD_IMAGE", `${e.path} is not an nRF52840 app image.`);
}

async function planLocalNrf(
  d: NrfDriver,
  image: Extract<ImageSource, { verified: false }>,
  keepData: boolean,
): Promise<Planned<NrfInstall>> {
  const v = checkLocal(d, image.bytes);
  refusedOrNoPlan(v, "This file has no install plan.");
  if (v.plan.format !== "Uf2") {
    throw new OpError(
      "E_UNSUPPORTED",
      `This is a ${v.plan.format} file. On ${d.board.chip}, only UF2 files can be installed here.`,
    );
  }
  refuseDataRisk(d, v, keepData);
  return {
    img: await nrfUf2(d, image.bytes),
    asks: [
      unverifiedAsk(image.name, v.warnings),
      ...planConfirmAsks(d, v.confirm, "the bootloader"),
    ],
  };
}

async function planNrf(
  d: NrfDriver,
  image: ImageSource,
  role: string | null,
  keepData: boolean,
): Promise<Planned<NrfInstall>> {
  checkAcknowledged(image);
  if (image instanceof VerifiedImage) {
    return { img: await verifiedNrf(d, image, role), asks: [] };
  }
  return planLocalNrf(d, image, keepData);
}

/** Build the install for an nRF52 app. Refuses before any write. Shared with restore and otafix. */
export async function prepareNrfImage(
  d: NrfDriver,
  image: ImageSource,
  role: string | null,
  keepData: boolean,
  ctx: RunCtx,
): Promise<NrfInstall> {
  const p = await planNrf(d, image, role, keepData);
  try {
    await askPlan(ctx, p);
  } catch (e) {
    p.img.bin.fill(0);
    throw e;
  }
  return p.img;
}

type Nrf54Install = Extract<InstallImage, { kind: "nrf54" }>;

function hexSpans(bytes: Uint8Array, name: string): HexSpan[] {
  try {
    return parseIntelHex(bytes);
  } catch (e) {
    if (e instanceof HexError)
      throw new OpError("E_BAD_IMAGE", `${name}: ${e.message}`, { cause: e });
    throw e;
  }
}

/**
 * The spans of a HEX file against the board: all inside the app area; with keepData, none in a
 * data window (that refusal comes first, so its message says how to go on).
 */
function checkNrf54Spans(d: DeviceDriver, spans: HexSpan[], keepData: boolean, name: string): void {
  if (spans.length === 0) throw new OpError("E_BAD_IMAGE", `${name} holds no data.`);
  const app = d.board.app;
  for (const sp of spans) {
    const r: Region = { addr: sp.addr, len: sp.data.length };
    const win = d.board.data.find((w) => overlaps(r, w));
    if (win !== undefined && keepData) throw dataRiskError([windowText(win)]);
    if (r.addr < app.addr || r.addr + r.len > app.addr + app.len) {
      throw new OpError(
        "E_BAD_IMAGE",
        `${name} has data at 0x${r.addr.toString(16)}+${String(r.len)}, outside the app area 0x${app.addr.toString(16)}..0x${(app.addr + app.len).toString(16)}.`,
      );
    }
  }
}

function verifiedNrf54(
  d: DeviceDriver,
  image: VerifiedImage,
  role: string | null,
  keepData: boolean,
): Nrf54Install {
  const e = image.entry;
  if (e.kind !== "nrf54-hex") {
    throw new OpError("E_BAD_IMAGE", `${e.path} is not an nRF54L15 HEX image.`);
  }
  if (e.board !== d.board.name) {
    throw new OpError(
      "E_BOARD_MISMATCH",
      `${e.path} is for ${e.board ?? "no board"}, not ${d.board.name}.`,
    );
  }
  if (role !== null && e.role !== role) {
    throw new OpError("E_BAD_IMAGE", `${e.path} is the ${e.role ?? "tool"} image, not ${role}.`);
  }
  const spans = hexSpans(image.bytes, e.path);
  checkNrf54Spans(d, spans, keepData, e.path);
  return { kind: "nrf54", spans };
}

/**
 * A local HEX file: em-web checks it and plans it, the bytes come from `parseIntelHex`, and the
 * two must agree on the spans before anything is written.
 */
function planLocalNrf54(
  d: DeviceDriver,
  image: Extract<ImageSource, { verified: false }>,
  keepData: boolean,
): Planned<Nrf54Install> {
  const v = checkLocal(d, image.bytes);
  refusedOrNoPlan(v, "This file has no install plan.");
  if (v.plan.format !== "IntelHex") {
    throw new OpError(
      "E_UNSUPPORTED",
      `This is a ${v.plan.format} file. On ${d.board.chip}, only Intel HEX files can be installed here.`,
    );
  }
  refuseDataRisk(d, v, keepData);
  const planned: Region[] = [];
  for (const st of v.plan.steps) {
    if (st.kind !== "program") throw new OpError("E_REFUSED", "This plan is not for an nRF54L15.");
    planned.push(...st.spans);
  }
  const spans = hexSpans(image.bytes, image.name);
  if (!sameSpans(spans, planned)) {
    for (const sp of spans) sp.data.fill(0);
    throw new OpError("E_BAD_IMAGE", "The file's contents differ from what its check planned.");
  }
  try {
    checkNrf54Spans(d, spans, keepData, image.name);
  } catch (e) {
    for (const sp of spans) sp.data.fill(0);
    throw e;
  }
  return {
    img: { kind: "nrf54", spans },
    asks: [
      unverifiedAsk(image.name, v.warnings),
      ...planConfirmAsks(d, v.confirm, "the bootloader"),
    ],
  };
}

function planNrf54(
  d: DeviceDriver,
  image: ImageSource,
  role: string | null,
  keepData: boolean,
): Planned<Nrf54Install> {
  checkAcknowledged(image);
  if (image instanceof VerifiedImage) {
    return { img: verifiedNrf54(d, image, role, keepData), asks: [] };
  }
  return planLocalNrf54(d, image, keepData);
}

/** Build the install for an nRF54L15 HEX image. Refuses before any write. Shared with restore. */
export async function prepareNrf54Image(
  d: DeviceDriver,
  image: ImageSource,
  role: string | null,
  keepData: boolean,
  ctx: RunCtx,
): Promise<Nrf54Install> {
  const p = planNrf54(d, image, role, keepData);
  try {
    await askPlan(ctx, p);
  } catch (e) {
    for (const sp of p.img.spans) sp.data.fill(0);
    throw e;
  }
  return p.img;
}

export function dataFiles(d: DeviceDriver): BackupFileName[] {
  const have = d.board.backupFiles.map((f) => f.name);
  const names: readonly BackupFileName[] = isEsp(d)
    ? ["bond.bin", "lfs.bin"]
    : ["ext.bin", "bond.bin", "lfs.bin"];
  return names.filter((n) => have.includes(n));
}

/**
 * ESP32-S3 "Start fresh": the data is blanked after the install, except where the install itself
 * wrote (a foreign plan may put its own data there). Files the install does not touch are erased;
 * a file it touches is written as 0xFF with the install's bytes kept.
 */
export function espFreshWrites(
  d: DeviceDriver,
  img: EspInstall,
): { erase: BackupFileName[]; write: { file: BackupFileName; data: Uint8Array }[] } {
  const erase: BackupFileName[] = [];
  const write: { file: BackupFileName; data: Uint8Array }[] = [];
  for (const name of dataFiles(d)) {
    const f = d.board.backupFiles.find((x) => x.name === name);
    if (f === undefined) continue;
    const win: Region = { addr: f.addr, len: f.size };
    const hits = img.writes.filter((w) => overlaps({ addr: w.addr, len: w.data.length }, win));
    if (hits.length === 0) {
      erase.push(name);
      continue;
    }
    const data = new Uint8Array(f.size).fill(0xff);
    for (const w of hits) {
      const from = Math.max(w.addr, f.addr);
      const to = Math.min(w.addr + w.data.length, f.addr + f.size);
      data.set(w.data.subarray(from - w.addr, to - w.addr), from - f.addr);
    }
    write.push({ file: name, data });
  }
  return { erase, write };
}

/**
 * nRF52, after the data or the app area may have changed: put the app back, and say what the node
 * holds. The driver puts none back over data that is half written or half erased. When the app
 * could not be put back, the original error (with its device state) is reported. `data`: what
 * happened to the data, if no run left it unfinished; `backup`: what has it, if one did (null:
 * there is no backup).
 */
export async function putBackAfter(
  d: DeviceDriver,
  e: unknown,
  data: string,
  ctx: RunCtx,
  op: "flash" | "erase" | "restore" = "flash",
  backup: string | null = "",
): Promise<never> {
  if (!(await leaveNrf(d, ctx))) throw e;
  const aborted = ctx.signal.aborted || (e instanceof OpError && e.code === "E_ABORTED");
  const what = e instanceof DeviceError && e.code === "ABORTED" ? "Stopped." : messageOf(e);
  const lead = aborted ? "Stopped at your request." : what;
  // The driver put no app back: say where the board waits, not that an app was put back.
  const left = d.leftWithoutApp ?? null;
  const where = left === "maint" ? "the maint tool" : "its bootloader";
  const again = `Run ${RUN_AGAIN[op]} again`;
  const rest =
    d.leftUnwritten === true
      ? "Nothing was written to the board, so there was no app to put back."
      : left === null
        ? `The app was put back. ${data}`
        : isNrf(d) && d.dataUnfinished
          ? `The data on the node is only partly written or erased. With its app the node would look complete, so the app was not put back. The board is waiting in ${where}. ${again} to finish${backup === null ? ". This run made no backup. If you have a backup file of this node, you can use Restore with it instead." : `, or use Restore with your backup file.${backup === "" ? "" : ` ${backup}`}`}`
          : `The ${op === "flash" ? "install" : op} was interrupted and the board is waiting in ${where} with no app. ${again}. ${data}`;
  throw new OpError(aborted ? "E_ABORTED" : "E_INTERRUPTED", `${lead} ${rest}`, { cause: e });
}

/**
 * nRF52840: the data of the backup file the user opened, in place of what the node holds. What is
 * there now is backed up first, which also reads the device id that the file must be from.
 */
async function fileWrites(
  d: NrfDriver,
  id: Identity,
  s: Session,
  file: OpenedFile,
  ctx: RunCtx,
): Promise<{ writes: { file: BackupFileName; data: Uint8Array }[]; deviceId: string }> {
  const safety = await takeBackup(d, id, s, ctx);
  if (!fromNode(file, safety.deviceId)) {
    throw new OpError(
      "E_DEVICE_MISMATCH",
      "The backup file you opened is from another node. Start again and open a file of this node, or go on with what is on the node.",
    );
  }
  const writes = DATA_ORDER.flatMap((f) => {
    const data = file.files.get(f);
    return data === undefined ? [] : [{ file: f, data }];
  });
  return { writes, deviceId: safety.deviceId };
}

/** A `backupFirst` that cannot be honoured is refused before the node is touched. */
function checkBackupFirst(d: DeviceDriver, r: FlashRequest): BackupFirst | null {
  const first = r.backupFirst;
  if (first === undefined) return null;
  if (r.skipBackup === true) {
    throw new OpError(
      "E_BAD_REQUEST",
      "An install cannot both take a backup first and go without one.",
    );
  }
  if (isNrf(d) && r.keepData) {
    throw new OpError(
      "E_BAD_REQUEST",
      `On ${d.board.chip}, an install that takes its own backup also erases the data. To keep the data, back up this device first, then install.`,
    );
  }
  // An untyped caller could still pass null, which would save the backup in plaintext.
  const pass: unknown = first.passphrase;
  if (typeof pass !== "string" || passphraseLength(pass) < MIN_PASSPHRASE_CODE_POINTS) {
    throw new OpError(
      "E_BAD_REQUEST",
      `The backup needs a passphrase of at least ${String(MIN_PASSPHRASE_CODE_POINTS)} characters.`,
    );
  }
  return first;
}

/**
 * `backupFirst`: read the node and have the backup saved. Returns only once both are done; until
 * then the run writes nothing, and on any failure or Stop the node is left as after Back up.
 */
async function backupBeforeWrite(
  d: DeviceDriver,
  id: Identity,
  s: Session,
  first: BackupFirst,
  run: Run,
  ctx: RunCtx,
): Promise<SessionBackup> {
  run.step("backup", false);
  let b: SessionBackup;
  try {
    b = await takeBackup(d, id, s, ctx);
  } catch (e) {
    // On nRF52, takeBackup has put the app back already.
    if (!isNrf(d)) await leaveUnwritten(d, false, ctx);
    throw e;
  }
  try {
    run.step("save backup", false);
    await saveBackup(b, first.passphrase, first.save, id.source, ctx);
    checkAbort(ctx);
  } catch (e) {
    await leaveUnwritten(d, b.savedSha256 !== null, ctx);
    throw e;
  }
  return b;
}

/**
 * The node was only read and the run ends: nRF52 gets its app back and an nRF54L15 is restarted
 * (its core was halted), both best effort. An ESP32-S3 on its own USB stays in its loader, as after
 * Back up. Behind a USB-UART bridge its app is started again, unless the backup was `saved`: that
 * one can serve the next try only while the node does not run and change its data.
 */
async function leaveUnwritten(d: DeviceDriver, saved: boolean, ctx: RunCtx): Promise<void> {
  if (isNrf(d)) {
    await leaveNrf(d, ctx);
  } else if (isNrf54(d)) {
    try {
      await d.reset(cleanupCtx(ctx));
    } catch (e) {
      ctx.log("warn", `Nothing was written, but the node could not be restarted: ${messageOf(e)}`);
    }
  } else if (d.board.usb !== "uart-bridge") {
    sayWaitsInLoader(d, ctx);
  } else if (saved) {
    ctx.log("info", WAITS_IN_LOADER);
  } else {
    await d.startApp?.();
    ctx.log(
      "info",
      "The new firmware was not installed. If the node does not start its firmware by itself, press RST.",
    );
  }
}

/** `FlashRequest.accepts` said no to the backup that the install would go by. */
function notAccepted(): OpError {
  return new OpError(
    "E_NO_BACKUP",
    "The page can't tell that the newest backup of this node in this tab was saved as a file. The new firmware was not installed. Take a new backup, then install.",
  );
}

export async function flash(
  d: DeviceDriver,
  r: FlashRequestEsp,
  s: Session,
  ctx: RunCtx,
): Promise<void> {
  const nrf = isNrf(d);
  const nrf54 = isNrf54(d);
  if (!isEsp(d) && !nrf && !nrf54) {
    throw new OpError("E_UNSUPPORTED", `Installing on ${d.board.chip} is not available yet.`);
  }
  checkAcknowledged(r.image);
  const first = checkBackupFirst(d, r);
  preflightDataRisk(d, r);
  // identify only: the one confirm comes after every check, the backup requirement included, so
  // an install that cannot go on is refused before the user is asked anything.
  const id = await identifyBoard(d, ctx);
  refuseUnverified(id, r.image);
  if (nrf54 && id.deviceId === null) {
    throw new OpError(
      "E_NO_DEVICE_ID",
      "The nRF54L15's debug access is locked, so it cannot be backed up or flashed. Recover (a full chip erase) is the only way in.",
    );
  }
  // ESP32-S3: a node that runs another board's image is refused here, whatever the backup.
  const espUnproven = espFlashGate(d, id);
  // What Back up refuses to read, this run must not read either.
  if (first !== null) requireEspBoard(d, id);
  // nRF52 before maint ran: a candidate found by app.bin (from memory, no device read).
  // With `first` the run relies on its own backup only, never on an older one.
  const backup = first === null ? await sessionBackupFor(d, s, id, ctx) : null;
  if (backup !== null && r.accepts?.(backup) === false) throw notAccepted();
  // Every check of the image and its plan comes before the backup requirement, so a file that
  // cannot go on is refused at once, not after the user has taken a backup for it.
  const plan = nrf
    ? await planNrf(d, r.image, r.role, r.keepData)
    : nrf54
      ? planNrf54(d, r.image, r.role, r.keepData)
      : await planEsp(
          d,
          r.image,
          r.role,
          r.ota ?? null,
          backup !== null || first !== null,
          id.espTable,
          r.keepData,
        );
  const img = plan.img;
  // Before the "new node" box and the keep-data rule: neither lifts this one.
  if (espUnproven && first === null) requireEspBackup(id, backup);
  // Addendum 10: nothing about an nRF54L15's app proves it is EmberMesh, so a backup is always
  // required there, whatever the image and keepData say.
  const skip = r.skipBackup === true && !nrf54;
  // No app on the node and its data kept: the install writes only the app area and leaves the
  // data alone, so there is nothing to back up. Start fresh still needs a backup or the box.
  const blankKept = r.keepData && id.firmware === "blank" && !nrf54;
  const why = unproven(d, id);
  const needed = nrf54 || (!skip && !blankKept && needsBackup(r.image, r.keepData, id));
  if (needed && backup === null && first === null) {
    throw new OpError(
      "E_NO_BACKUP",
      `Back up this device first. Installing here can erase its identity and contacts.${why === null ? "" : " If you have a backup file of this node, you can also open it on the Restore tab."}`,
    );
  }
  if (blankKept && !skip && backup === null && first === null) {
    ctx.log("info", "No firmware on the node, and its data is kept: no backup needed.");
  }
  // ESP32-S3: a backup this install relies on must hold what is on the node now.
  if (isEsp(d) && backup !== null && (espUnproven || needed || !r.keepData)) {
    const data = !r.keepData || !(r.image instanceof VerifiedImage) || id.firmware !== "embermesh";
    await requireCurrentEspBackup(d, id, backup, data, espUnproven, ctx);
    checkAbort(ctx);
  }
  // Keeping data that the node does not prove to be complete: ask first (unproven.ts).
  let file: OpenedFile | null = null;
  if (why !== null && r.keepData) {
    try {
      file = await askForData(d, { step: "install", why, deviceId: deviceIdOf(d, id) }, ctx);
    } catch (e) {
      // Out of the bootloader, so that the next run sees the app start, as the question advises.
      if (!hasNoApp(id)) await leaveNrf(d, ctx);
      throw e;
    }
  }
  try {
    await confirmAndInstall(d, r, s, { id, img, plan, backup, first, file, needed, skip }, ctx);
  } finally {
    dropBackup(file);
  }
}

/** Where the data is that a backup file replaced: before it does, and after. */
const ONLY_IN_TAB_FIRST = "The data that is on the node now is backed up first, in this tab only.";
const ONLY_IN_TAB = "The data that was on the node is backed up in this tab only.";

/** What `flash` settled before its one confirm. */
interface Settled {
  id: Identity;
  img: InstallImage;
  plan: Planned<InstallImage>;
  backup: SessionBackup | null;
  /** The backup this run takes and saves before it writes; `backup` is null then. */
  first: BackupFirst | null;
  /** nRF52840: the backup file whose data goes on before the app, in place of the node's own. */
  file: OpenedFile | null;
  needed: boolean;
  skip: boolean;
}

async function confirmAndInstall(
  d: DeviceDriver,
  r: FlashRequestEsp,
  s: Session,
  { id, img, plan, backup: tabBackup, first, file, needed, skip }: Settled,
  ctx: RunCtx,
): Promise<void> {
  const nrf = isNrf(d);
  let backup = tabBackup;
  // One confirm for the one decision: the facts, then each thing the user agrees to.
  const noBackup = skip && backup === null && file === null;
  const parts = [
    ...plan.asks,
    ...(first === null ? [] : [backupFirstAsk(unproven(d, id), nrf)]),
    ...(noBackup ? [skipBackupAsk(id.firmware === "blank")] : []),
    ...(file === null
      ? []
      : [
          {
            title: "Data from your backup file",
            body: `It replaces the data on the node, before the app goes on. ${ONLY_IN_TAB_FIRST}`,
          },
        ]),
    ...(r.keepData
      ? []
      : [
          noBackup
            ? {
                title: "Erase contacts and identity",
                body: `${erasedText(id)} There is no backup.`,
              }
            : first !== null
              ? freshAfterBackupAsk(id, unproven(d, id) !== null)
              : startFreshAsk(
                  id,
                  backup !== null && backup.savedSha256 !== null,
                  backup?.unverified !== undefined,
                ),
        ]),
  ];
  await askFirst(d, id, ctx, {
    title: "Install firmware",
    body: [
      `This will write firmware to the ${d.board.name} you connected.`,
      factsText(id, backup?.deviceId ?? null),
      ...partsText(parts),
    ].join("\n\n"),
  });
  checkAbort(ctx);
  if (plan.note !== undefined) ctx.log("info", plan.note);
  const run = new Run("flash", d.board, ctx);
  await run.exec(async () => {
    if (first !== null) backup = await backupBeforeWrite(d, id, s, first, run, ctx);
    if (nrf) {
      // maint runs from here on: on a refusal, a Stop or a failure the app goes back, unless the
      // data is half written or half erased.
      const kept =
        backup === null ? "There is no backup of it." : "Your session backup has what was there.";
      let data = "Its data was not touched.";
      let held = file === null ? (backup === null ? null : kept) : "";
      try {
        if (file !== null) {
          run.step("safety backup", true);
          const { writes, deviceId } = await fileWrites(d, id, s, file, ctx);
          held = ONLY_IN_TAB;
          run.step("write", true);
          // From here the node holds the file's data: no earlier backup goes back unasked, and
          // Finish asks for this file.
          const used = fileForFinish(s, d.board.name, deviceId);
          markForFinish(s, d.board.name, deviceId, nameForFinish(d, file, used));
          // Of a part that the file lacks, the user was told that it stays as it is.
          await d.writeData(writes, ctx, { settled: true });
          data = `Its data now comes from the backup file you opened. ${ONLY_IN_TAB}`;
        } else if (needed && backup !== null) {
          run.step("check device", true);
          // It may be another one than the backup found by the app.
          const used = await confirmBackupDevice(d, id, s, backup, ctx);
          if (r.accepts?.(used) === false) {
            await leaveNrf(d, ctx);
            throw notAccepted();
          }
        }
        if (!r.keepData) {
          // nRF52 erases through maint, which takes the app area: erase first, then the app.
          run.step("erase data", true);
          // Nor is what is erased on purpose put back unasked, also when this run stops. Only on
          // this node: another one of its kind may have an update to finish.
          const deviceId = deviceIdOf(d, id) ?? (await d.learnDeviceId(ctx));
          clearForFinish(s, d.board.name, deviceId);
          await d.eraseData(dataFiles(d), ctx);
          data = `Its data is erased. ${kept}`;
        }
        run.step("install", true);
        await d.install(img, ctx, {
          // Keeping data that is not proven: the user was asked (`flash`), so the app may go on it.
          settled: r.keepData && unproven(d, id) !== null,
          // But without the device id, that was about the node whose drive was opened.
          byDrive: r.keepData && file === null && id.deviceId === null,
        });
        clearForFinish(s, d.board.name, deviceIdOf(d, id));
      } catch (e) {
        if (e instanceof OpError && e.code === "E_NO_BACKUP") throw e; // already put back
        await putBackAfter(d, e, data, ctx, "flash", held);
      }
    } else {
      run.step("install", true);
      await d.install(img, ctx);
      if (!r.keepData) {
        run.step("erase data", true);
        if (img.kind === "esp") {
          const fresh = espFreshWrites(d, img);
          if (fresh.write.length > 0) await d.writeData(fresh.write, ctx);
          if (fresh.erase.length > 0) await d.eraseData(fresh.erase, ctx);
        } else {
          await d.eraseData(dataFiles(d), ctx);
        }
      }
    }
    run.step("reset", false);
    await restartAfter(d, "Installed", ctx);
  });
}
