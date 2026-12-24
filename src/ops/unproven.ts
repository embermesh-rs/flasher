// The question before a step that would write a node's own data back, or keep it, while the node
// does not prove that the data is complete (common.ts `unproven`), and the same question about a
// backup file made of such a node. It never refuses: a backup file, what is at hand, or cancel.
import { parseBackup, savedApp, type ParsedBackup } from "../backup/archive";
import { judgeApp, noProofText, type AppVerdict } from "../drivers/nrf52/app-proof";
import type { DataChoice, DeviceDriver, RunCtx } from "../drivers/types";
import { boardLabel } from "../drivers/util";
import { boardUsb, listsArduinoApps } from "../transport/usb-ids";
import type { BackupFileName } from "../wasm/types";
import {
  DATA_ORDER,
  OpError,
  UNVERIFIED_MARK,
  UNVERIFIED_NAME,
  ask,
  boardFileNames,
  checkAbort,
  errText,
} from "./common";
import { opsDeps } from "./deps";
import type { SessionBackup } from "./types";

type Why = Extract<AppVerdict, { proven: false }>;

/** A backup file the user opened, with its name ("" when it has none). */
export type OpenedFile = ParsedBackup & { name: string };

/** The step the data is for. Update and Finish wipe the node; Install and Restore do not. */
export type DataStep = "update" | "finish" | "install" | "restore";

interface Question {
  title: string;
  body: string;
  open: string;
  goOn: string;
  goOnFirst?: boolean;
}

const OPEN = "Open the backup file";
const GO_ON = "Go on with what is on the node";
const STOPPED =
  "Did a run on this page stop before it was finished? Then open the backup file you saved.";

const PART: Partial<Record<BackupFileName, string>> = {
  "ext.bin": "the external flash",
  "bond.bin": "the Bluetooth pairings",
  "lfs.bin": "the identity, contacts and settings",
};

/** MeshCore on a board whose MeshCore port the browser never lists: the page can't see it run. */
function cannotSeeRun(board: string, why: Why): boolean {
  if (why.why !== "not-seen-running" || why.name !== "MeshCore") return false;
  const usb = boardUsb(board);
  return usb !== null && !listsArduinoApps(usb);
}

/** The question about the data on the node. `wiped`: all of it is erased. `used`: see `askForData`. */
function nodeQuestion(
  board: string,
  why: Why,
  step: Exclude<DataStep, "restore">,
  wiped: boolean,
  used: string | null,
): Question {
  const keeps = wiped
    ? "The node's data is already erased. If you go on, nothing comes back and the node gets a new identity."
    : "If you go on, only what the node holds now goes back. Anything missing there is lost.";
  const what =
    step === "install"
      ? "If you open a backup file, its data replaces the data on the node. If you go on, this install keeps the data that is on the node now. If a part is missing there, the node may start with a new identity."
      : `This ${step === "finish" ? "wipes the node to finish the update" : "update wipes the node"}. ${keeps}`;
  const q = { title: "Is the node's data complete?", open: OPEN, goOn: GO_ON };
  // After a stopped update there is a file to open, so Finish keeps its own advice.
  if (step !== "finish" && cannotSeeRun(board, why)) {
    return {
      ...q,
      body: `This page can't see MeshCore run on a ${boardLabel(board)}, because the browser does not list its port. So it can't tell whether the data is complete.\n\nDid the node work until now, with its own name and contacts? Then go on with what is on the node.\n\nDid an install, restore or bootloader update on this page stop before it was finished? Then open the backup file you saved.\n\n${what}`,
      goOnFirst: true,
    };
  }
  if (step === "install" && why.why === "unknown") {
    return {
      ...q,
      body: `The page doesn't know the app on this node. Is it other firmware, such as Meshtastic or the program the board came with? Then cancel and choose Start fresh: EmberMesh may not be able to use its data.\n\n${STOPPED}\n\n${what}`,
    };
  }
  if (step === "install" && why.why === "blank") {
    return {
      ...q,
      body: `The node has no app. Is it new? Then there is no data to keep: go on.\n\n${STOPPED}\n\n${what}`,
    };
  }
  const best =
    step === "finish" && used !== null
      ? `Best: open ${used === "" ? "the same backup file" : used} again: you opened it for this node before. A file that the page had you save after that is only a copy of what the node held then, and may lack a part.`
      : step === "finish"
        ? "Best: open the backup file you opened for the bootloader update. If you opened none, open the one that the update had you save. An older file of this node also works, but may lack newer contacts."
        : "Best: open the backup file you saved before that run.";
  const none =
    step === "install"
      ? "Is this a new node, or do you have no such file? Then go on."
      : "If you have no such file, go on.";
  const running =
    why.why === "not-seen-running"
      ? "\n\nDoes that app still start? Then cancel, unplug any other node, restart the node so that the app runs, and begin again. If the page then sees the app run, it does not ask."
      : "";
  return {
    ...q,
    body: `${noProofText(why)} An earlier run may have stopped before all of its data was back.\n\n${what}\n\n${best} ${none}${running}`,
  };
}

/** Whether a backup was read from a node that did not prove its data, as far as the file shows. */
function isUnverified(d: DeviceDriver, b: ParsedBackup, name: string): boolean {
  if (b.meta.source.startsWith(UNVERIFIED_MARK)) return true;
  // "PARTIAL-": what an earlier version of this page put there.
  if (name.startsWith(UNVERIFIED_NAME) || name.startsWith("PARTIAL-")) return true;
  // A file of an older version has no mark, but its app.bin shows what the node held then.
  const app = b.files.get("app.bin");
  return app !== undefined && holdsNoApp(app, d.board.app.addr);
}

/**
 * The identity file in it is erased. Not session.ts `isWiped`: the identity is written last, so a
 * restore that stopped may have left the external flash and the pairings there without it.
 */
function holdsNoIdentity(b: ParsedBackup): boolean {
  return b.files.get("lfs.bin")?.every((x) => x === 0xff) ?? true;
}

/** The reason in the file's own mark (app-proof.ts `NoProof`), or null without one. */
function markedReason(b: ParsedBackup): string | null {
  const { source } = b.meta;
  if (!source.startsWith(UNVERIFIED_MARK)) return null;
  return source.slice(UNVERIFIED_MARK.length).split(";")[0] ?? null;
}

/** What the file's app calls itself, as far as the page knows it. */
function appName(d: DeviceDriver, b: ParsedBackup): string {
  const app = b.files.get("app.bin");
  return (app && judgeApp(app, d.board.app.addr, false).name) ?? "its app";
}

/** The app area is erased, or holds a tool or half an app. */
function holdsNoApp(app: Uint8Array, base: number): boolean {
  const v = judgeApp(app, base, false);
  return !v.proven && ["blank", "maint", "wipe", "cut-off"].includes(v.why);
}

/** nRF52840: the app that a backup can put back. Erased flash, a tool and half an app are none. */
export function appToPutBack(
  files: ReadonlyMap<BackupFileName, Uint8Array>,
  base: number,
): Uint8Array | undefined {
  const app = savedApp(files);
  return app === undefined || holdsNoApp(app, base) ? undefined : app;
}

/** The question about a backup file, or null when there is nothing to ask. */
function fileQuestion(
  d: DeviceDriver,
  b: ParsedBackup,
  name: string,
  step: DataStep,
  /** The node's data is unproven too, so a part that the file lacks matters. */
  why: Why | null,
): Question | null {
  const open = "Open another backup file";
  const goOn = "Go on with this file";
  if (isUnverified(d, b, name)) {
    const title = "This backup file is unverified";
    const file = name === "" ? "The file" : name;
    const then =
      step === "update" || step === "finish"
        ? "This run wipes the node. If you go on, only what is in this file goes back."
        : "If you go on, what is in this file replaces the data on the node.";
    // No run had stopped then, as far as anyone knows: there is no better file to look for.
    // One without an identity is still not the way on that the page proposes.
    if (markedReason(b) === "not-seen-running") {
      return {
        title,
        body: `${file} was made while the page could not see ${appName(d, b)} run, so it could not tell whether the node's data was complete. If the node worked then, the file is good: go on with it.\n\n${then}`,
        open,
        goOn,
        goOnFirst: !holdsNoIdentity(b),
      };
    }
    return {
      title,
      body: `${file} was made while the page could not tell whether the node's data was complete. It may hold only a part of it.\n\n${then}\n\nBest: open a backup file you saved before the run that stopped. If you have none, go on.`,
      open,
      goOn,
    };
  }
  const missing =
    why === null
      ? []
      : DATA_ORDER.filter((f) => boardFileNames(d).includes(f) && !b.files.has(f)).map(
          (f) => PART[f] ?? f,
        );
  if (why === null || missing.length === 0) return null;
  const parts = missing.join(" and ");
  return {
    title: "This backup file does not hold everything",
    body: `It does not hold ${parts}.\n\n${
      step === "update" || step === "finish"
        ? "This run wipes the node, so that part stays empty."
        : `${noProofText(why)} So that part stays as it is on the node now, and it may not be complete.`
    }\n\nBest: open a backup file that holds everything. If you have none, go on.`,
    open,
    goOn,
  };
}

/**
 * The name by which a later Finish asks for `file`, whose data a run is about to put on the node
 * (session.ts `markForFinish`). Finish calls that file the best one, so one that Finish itself
 * would doubt does not take the place of the name known before (`used`).
 */
export function nameForFinish(
  d: DeviceDriver,
  file: OpenedFile,
  used: string | null,
): string | null {
  const why = { proven: false, why: "unknown" } as const;
  const doubt = fileQuestion(d, file, file.name, "finish", why);
  return doubt === null || doubt.goOnFirst === true ? file.name : used;
}

/** Parse a backup, check the board, show the plaintext warning. The caller zeroes the files. */
export async function openBackup(
  d: DeviceDriver,
  archive: Uint8Array,
  passphrase: string | null,
  ctx: RunCtx,
): Promise<ParsedBackup> {
  const deps = opsDeps();
  const parsed = await parseBackup(deps.em, d.board.name, archive, passphrase, deps.envelope);
  try {
    if (parsed.meta.board !== d.board.name) {
      throw new OpError(
        "E_BOARD_MISMATCH",
        `This backup is for ${parsed.meta.board}, not ${d.board.name}.`,
      );
    }
    if (parsed.unencrypted) {
      await ask(ctx, {
        title: "Unencrypted backup",
        body: `${parsed.warning ?? ""}\n\nA restore cannot tell whether this file was changed. Continue only if you trust where it came from.`,
      });
    }
    return parsed;
  } catch (e) {
    dropBackup(parsed);
    throw e;
  }
}

export function dropBackup(b: ParsedBackup | null): void {
  if (b !== null) for (const f of b.files.values()) f.fill(0);
}

export function fromNode(b: ParsedBackup, deviceId: string): boolean {
  return b.meta.device !== null && b.meta.device.toUpperCase() === deviceId.toUpperCase();
}

interface DataFor {
  step: DataStep;
  why: Why | null;
  /** The node's id, once known: a file of another node is then refused in the dialog. */
  deviceId: string | null;
}

/**
 * Open the file chosen in the dialog; what is wrong with it comes back as text to show there. The
 * file's bytes are zeroed: what is opened from it is a copy.
 */
async function openChosen(
  d: DeviceDriver,
  c: Extract<DataChoice, { from: "file" }>,
  o: DataFor,
  ctx: RunCtx,
): Promise<OpenedFile | string> {
  let b: OpenedFile;
  try {
    b = { ...(await openBackup(d, c.bytes, c.passphrase, ctx)), name: c.name };
  } catch (e) {
    checkAbort(ctx);
    return e instanceof OpError && e.code === "E_CANCELLED"
      ? "That file was not opened."
      : `That file cannot be used. ${errText(e)}`;
  } finally {
    c.bytes.fill(0);
  }
  if (o.deviceId === null || fromNode(b, o.deviceId)) return b;
  dropBackup(b);
  return "That backup file is from another node. Open one of this node.";
}

/** Ask until the user goes on with something. `held` is the file the question is about, if any. */
async function settle(
  d: DeviceDriver,
  first: Question,
  held: OpenedFile | null,
  o: DataFor,
  ctx: RunCtx,
): Promise<OpenedFile | null> {
  let question = first;
  let current = held;
  let error: string | undefined;
  try {
    for (;;) {
      const c = await ctx.ui.chooseData(error === undefined ? question : { ...question, error });
      checkAbort(ctx);
      if (c === null) throw new OpError("E_CANCELLED", "Cancelled.");
      if (c.from === "hand") return current;
      const next = await openChosen(d, c, o, ctx);
      if (typeof next === "string") {
        error = next;
        continue;
      }
      error = undefined;
      dropBackup(current);
      current = next;
      const again = fileQuestion(d, next, next.name, o.step, o.why);
      if (again === null) return next;
      question = again;
    }
  } catch (e) {
    dropBackup(current);
    throw e;
  }
}

/**
 * The node's data is unproven: ask. Null: go on with what is on the node. `wiped`: that is known
 * to be nothing. `used` (Finish): the name of the file opened for this node (`fileForFinish`).
 */
export function askForData(
  d: DeviceDriver,
  o: DataFor & {
    why: Why;
    step: Exclude<DataStep, "restore">;
    wiped?: boolean;
    used?: string | null;
  },
  ctx: RunCtx,
): Promise<OpenedFile | null> {
  const question = nodeQuestion(d.board.name, o.why, o.step, o.wiped === true, o.used ?? null);
  return settle(d, question, null, o, ctx);
}

/**
 * A backup file the user had opened before the run: asked about when it is unverified, or lacks a
 * part of an unproven node's data. Returns the file to use (`b`, or another one opened now).
 */
export async function checkFile(
  d: DeviceDriver,
  b: ParsedBackup,
  name: string,
  o: DataFor,
  ctx: RunCtx,
): Promise<OpenedFile> {
  const file = { ...b, name };
  const question = fileQuestion(d, file, name, o.step, o.why);
  return question === null ? file : ((await settle(d, question, file, o, ctx)) ?? file);
}

const SECTOR = 4096;

/**
 * Whether `own` holds everything that `now`, read from the same node, still does: each sector is
 * erased or the same. Then the wipe loses nothing that `own` does not bring back.
 */
export function holdsAllOf(own: SessionBackup, now: SessionBackup): boolean {
  return DATA_ORDER.every((name) => {
    const b = now.files.get(name);
    if (b === undefined) return true;
    const a = own.files.get(name);
    for (let at = 0; at < b.length; at += SECTOR) {
      const is = b.subarray(at, at + SECTOR);
      if (is.every((x) => x === 0xff)) continue;
      const was = a?.subarray(at, at + SECTOR);
      if (was === undefined || !is.every((x, i) => was[i] === x)) return false;
    }
    return true;
  });
}
