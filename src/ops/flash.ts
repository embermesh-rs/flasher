// Flash: install a release image (or a local one, with checks) on a node.
// ESP32-S3: boot and app written in place. nRF52840: the release DFU zip (or a release/local UF2
// flattened and packaged) sent to the bootloader; with keepData=false the data is erased through
// maint first, then the app goes on.
import { VerifiedImage } from "../catalog/manifest";
import { NRF52_DEVICE_TYPE, parseInitPacket, readDfuZip, uf2ToBin } from "../drivers/nrf52/dfupkg";
import { HexError, parseIntelHex, sameSpans, type HexSpan } from "../drivers/nrf54/hex";
import type { DeviceDriver, Identity, InstallImage, RunCtx } from "../drivers/types";
import type { BackupFileName, EspReleaseLayout, Region, Verdict } from "../wasm/types";
import {
  OpError,
  Run,
  ask,
  begin,
  fromEm,
  isEsp,
  isNrf,
  isNrf54,
  sessionBackupFor,
  tableOf,
  type NrfDriver,
} from "./common";
import { opsDeps } from "./deps";
import type { FlashRequest, ImageSource, Session, SessionBackup } from "./types";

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

function sub(b: Uint8Array, addr: number, len: number): Uint8Array {
  if (addr < 0 || len < 0 || addr + len > b.length) {
    throw new OpError("E_BAD_IMAGE", "The image is shorter than its layout says.");
  }
  return b.subarray(addr, addr + len);
}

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
  return {
    kind: "esp",
    writes: [
      { addr: layout.boot.addr, data: sub(image.bytes, layout.boot.addr, layout.boot.len) },
      { addr: layout.appSlot.addr, data: app },
    ],
    blankOtadata: layout.otadata,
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
  const why = [
    ...(hit === undefined
      ? []
      : [
          `it writes into the data at 0x${hit.addr.toString(16)}..0x${(hit.addr + hit.len).toString(16)}`,
        ]),
    ...risk.map((w) => `${w.code}: ${w.detail}`),
  ].join("\n");
  throw new OpError(
    "E_PLAN_OVERWRITES_DATA",
    `This file cannot be installed while keeping the node's identity and contacts:\n${why}\nBack up the node, then choose "Start fresh" to install it.`,
  );
}

async function askUnverified(
  ctx: RunCtx,
  name: string,
  warnings: Verdict["warnings"],
): Promise<void> {
  await ask(ctx, {
    title: "Install an unverified file",
    body: `${name} is not from a signed release. Nobody has checked it. It can stop the node from working, erase its contacts or expose its keys.${
      warnings.length > 0 ? `\n\n${warnings.map((w) => w.detail).join("\n")}` : ""
    }`,
  });
}

/**
 * A local file that is an EmberMesh merged image for this board (its own partition table): the
 * same boot + app slot + otadata install as a release, so the data windows are left alone. Null
 * when the file is anything else.
 */
function ownLayoutEsp(d: DeviceDriver, bytes: Uint8Array): InstallImage | null {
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
  return {
    kind: "esp",
    writes: [
      { addr: layout.boot.addr, data: sub(bytes, layout.boot.addr, layout.boot.len) },
      { addr: layout.appSlot.addr, data: app },
    ],
    blankOtadata: layout.otadata,
  };
}

async function localEsp(
  d: DeviceDriver,
  image: Extract<ImageSource, { verified: false }>,
  backup: SessionBackup | null,
  keepData: boolean,
  ctx: RunCtx,
): Promise<InstallImage> {
  const own = ownLayoutEsp(d, image.bytes);
  if (own !== null) {
    await askUnverified(ctx, image.name, []);
    ctx.log("info", `${image.name} carries EmberMesh's own table: installed like a release.`);
    return own;
  }
  let v: Verdict;
  try {
    v = opsDeps().em.checkForeign(d.board.name, image.bytes, tableOf(backup));
  } catch (e) {
    throw fromEm(e, "E_BAD_IMAGE", "The file could not be checked");
  }
  if (v.refusals.length > 0) {
    const why = v.refusals.map((r) => `${r.code}: ${r.detail}`).join("\n");
    throw new OpError("E_REFUSED", `This file cannot be installed.\n${why}`);
  }
  if (v.plan === null) {
    throw new OpError(
      "E_REFUSED",
      v.needsNodeTable
        ? "This is an app without a partition table, and no backup of this node's table is available."
        : "This file has no install plan.",
    );
  }
  refuseDataRisk(d, v, keepData);
  await askUnverified(ctx, image.name, v.warnings);
  for (const c of v.confirm) {
    await ask(ctx, {
      title: c === "ReplaceBootloader" ? "Replace the bootloader" : "Board not confirmed",
      body:
        c === "ReplaceBootloader"
          ? "This file replaces the bootloader and partition table. Your backup is the way back."
          : `The file does not say which board it is for. Continue only if it was built for ${d.board.name}.`,
    });
  }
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
  return { kind: "esp", writes, blankOtadata };
}

/**
 * Build the install for an ESP image. Refuses before any write. Shared with restore.
 * `backup` is the session backup (its table is the node's table for an app-only file).
 * `keepData`: a local file that would write into (or put at risk) the data is refused.
 */
export async function prepareEspImage(
  d: DeviceDriver,
  image: ImageSource,
  role: string | null,
  ota: VerifiedImage | null,
  backup: SessionBackup | null,
  keepData: boolean,
  ctx: RunCtx,
): Promise<InstallImage> {
  checkAcknowledged(image);
  if (image instanceof VerifiedImage) return verifiedEsp(d, image, role, ota);
  return localEsp(d, image, backup, keepData, ctx);
}

type NrfInstall = Extract<InstallImage, { kind: "nrf-dfu" }>;

/** A release DFU zip, unzipped once from the verified bytes; its init packet must be EmberMesh's. */
export function nrfZip(image: VerifiedImage, label: NrfInstall["label"]): NrfInstall {
  let z: ReturnType<typeof readDfuZip>;
  try {
    z = readDfuZip(image.bytes);
  } catch (e) {
    throw fromEm(e, "E_BAD_IMAGE", `${image.entry.path} is not a usable DFU package`);
  }
  const init = parseInitPacket(z.dat);
  if (init.deviceType !== NRF52_DEVICE_TYPE) {
    throw new OpError(
      "E_BAD_IMAGE",
      `${image.entry.path} is not an EmberMesh nRF52 package (device type differs).`,
    );
  }
  const want = image.entry.dfu?.sdReq;
  if (
    want !== undefined &&
    (want.length !== init.sdReq.length || want.some((x, i) => init.sdReq[i] !== x))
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

async function localNrf(
  d: NrfDriver,
  image: Extract<ImageSource, { verified: false }>,
  keepData: boolean,
  ctx: RunCtx,
): Promise<NrfInstall> {
  let v: Verdict;
  try {
    v = opsDeps().em.checkForeign(d.board.name, image.bytes);
  } catch (e) {
    throw fromEm(e, "E_BAD_IMAGE", "The file could not be checked");
  }
  if (v.refusals.length > 0) {
    const why = v.refusals.map((r) => `${r.code}: ${r.detail}`).join("\n");
    throw new OpError("E_REFUSED", `This file cannot be installed.\n${why}`);
  }
  if (v.plan === null) throw new OpError("E_REFUSED", "This file has no install plan.");
  if (v.plan.format !== "Uf2") {
    throw new OpError(
      "E_UNSUPPORTED",
      `This is a ${v.plan.format} file. On ${d.board.chip}, only UF2 files can be installed here.`,
    );
  }
  refuseDataRisk(d, v, keepData);
  await askUnverified(ctx, image.name, v.warnings);
  for (const c of v.confirm) {
    await ask(ctx, {
      title: c === "ReplaceBootloader" ? "Replace the bootloader" : "Board not confirmed",
      body:
        c === "ReplaceBootloader"
          ? "This file replaces the bootloader. Your backup is the way back."
          : `The file does not say which board it is for. Continue only if it was built for ${d.board.name}.`,
    });
  }
  return nrfUf2(d, image.bytes);
}

/** Build the install for an nRF52 app. Refuses before any write. Shared with restore and otafix. */
export async function prepareNrfImage(
  d: NrfDriver,
  image: ImageSource,
  role: string | null,
  keepData: boolean,
  ctx: RunCtx,
): Promise<NrfInstall> {
  checkAcknowledged(image);
  if (image instanceof VerifiedImage) return verifiedNrf(d, image, role);
  return localNrf(d, image, keepData, ctx);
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
    if (win !== undefined && keepData) {
      throw new OpError(
        "E_PLAN_OVERWRITES_DATA",
        `This file cannot be installed while keeping the node's identity and contacts:\nit writes into the data at 0x${win.addr.toString(16)}..0x${(win.addr + win.len).toString(16)}\nBack up the node, then choose "Start fresh" to install it.`,
      );
    }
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
async function localNrf54(
  d: DeviceDriver,
  image: Extract<ImageSource, { verified: false }>,
  keepData: boolean,
  ctx: RunCtx,
): Promise<Nrf54Install> {
  let v: Verdict;
  try {
    v = opsDeps().em.checkForeign(d.board.name, image.bytes);
  } catch (e) {
    throw fromEm(e, "E_BAD_IMAGE", "The file could not be checked");
  }
  if (v.refusals.length > 0) {
    const why = v.refusals.map((r) => `${r.code}: ${r.detail}`).join("\n");
    throw new OpError("E_REFUSED", `This file cannot be installed.\n${why}`);
  }
  if (v.plan === null) throw new OpError("E_REFUSED", "This file has no install plan.");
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
    await askUnverified(ctx, image.name, v.warnings);
    for (const c of v.confirm) {
      await ask(ctx, {
        title: c === "ReplaceBootloader" ? "Replace the bootloader" : "Board not confirmed",
        body:
          c === "ReplaceBootloader"
            ? "This file replaces the bootloader. Your backup is the way back."
            : `The file does not say which board it is for. Continue only if it was built for ${d.board.name}.`,
      });
    }
  } catch (e) {
    for (const sp of spans) sp.data.fill(0);
    throw e;
  }
  return { kind: "nrf54", spans };
}

/** Build the install for an nRF54L15 HEX image. Refuses before any write. Shared with restore. */
export async function prepareNrf54Image(
  d: DeviceDriver,
  image: ImageSource,
  role: string | null,
  keepData: boolean,
  ctx: RunCtx,
): Promise<Nrf54Install> {
  checkAcknowledged(image);
  if (image instanceof VerifiedImage) return verifiedNrf54(d, image, role, keepData);
  return localNrf54(d, image, keepData, ctx);
}

function dataFiles(d: DeviceDriver): BackupFileName[] {
  const have = d.board.backupFiles.map((f) => f.name);
  const names: readonly BackupFileName[] = isEsp(d)
    ? ["bond.bin", "lfs.bin"]
    : ["ext.bin", "bond.bin", "lfs.bin"];
  return names.filter((n) => have.includes(n));
}

export async function flash(
  d: DeviceDriver,
  r: FlashRequestEsp,
  s: Session,
  ctx: RunCtx,
): Promise<void> {
  const id = await begin(
    d,
    "Install firmware",
    `This will write firmware to the ${d.board.name} you connected.`,
    ctx,
  );
  const nrf = isNrf(d);
  const nrf54 = isNrf54(d);
  if (!isEsp(d) && !nrf && !nrf54) {
    throw new OpError("E_UNSUPPORTED", `Installing on ${d.board.chip} is not available yet.`);
  }
  checkAcknowledged(r.image);
  if (nrf54 && id.deviceId === null) {
    throw new OpError(
      "E_NO_DEVICE_ID",
      "The nRF54L15's debug access is locked, so it cannot be backed up or flashed. Recover (a full chip erase) is the only way in.",
    );
  }
  const backup = await sessionBackupFor(d, s, id, ctx);
  // Addendum 10: nothing about an nRF54L15's app proves it is EmberMesh, so a backup is always
  // required there, whatever the image and keepData say.
  if ((nrf54 || needsBackup(r.image, r.keepData, id)) && backup === null) {
    throw new OpError(
      "E_NO_BACKUP",
      "Back up this device first. Installing here can erase its identity and contacts.",
    );
  }
  const img = nrf
    ? await prepareNrfImage(d, r.image, r.role, r.keepData, ctx)
    : nrf54
      ? await prepareNrf54Image(d, r.image, r.role, r.keepData, ctx)
      : await prepareEspImage(d, r.image, r.role, r.ota ?? null, backup, r.keepData, ctx);
  if (!r.keepData) {
    await ask(ctx, {
      title: "Erase contacts and identity",
      body: "This install also erases the node's keys and contacts. Your session backup is the only copy.",
    });
  }
  const run = new Run("flash", d.board.name, ctx);
  await run.exec(async () => {
    // nRF52 erases through maint, which takes the app area: erase first, then the app goes on.
    if (nrf && !r.keepData) {
      run.step("erase data", true);
      await d.eraseData(dataFiles(d), ctx);
    }
    run.step("install", true);
    await d.install(img, ctx);
    if (!nrf && !r.keepData) {
      run.step("erase data", true);
      await d.eraseData(dataFiles(d), ctx);
    }
    run.step("reset", false);
    await d.reset(ctx);
  });
}
