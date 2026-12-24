// What the tests of the rule "the node decides whether its data is proven" share: the states a
// node can be in, and short ways to run an operation (test/ops/unproven-*.test.ts).
import { expect } from "vitest";
import type { AppVerdict } from "../../src/drivers/nrf52/app-proof";
import { DeviceError, type DataChoice } from "../../src/drivers/types";
import { buildBackup, parseBackup } from "../../src/backup/archive";
import { backup } from "../../src/ops/backup";
import { OpError } from "../../src/ops/common";
import type { OtafixFinishRequestNrf } from "../../src/ops/otafix";
import type { RestoreRequest, SaveFile } from "../../src/ops/types";
import type { BackupFileName } from "../../src/wasm/types";
import * as em from "../../vendor/em-web/em_web.js";
import {
  FORMATTER_TEXT,
  MAINT_TEXT,
  MESHCORE_TEXT,
  ZEPHCORE_TEXT,
  emImage,
  foreignImage,
  putImage,
} from "../drivers/nrf52/images";
import { NrfRig, PIN, RAK, type Images } from "./nrf-rig";

export type Regions = ReturnType<NrfRig["regions"]>;
export type Driver = ReturnType<NrfRig["driver"]>;

/** The start of the error for a drive that is not of the node on the port. */
export const OTHER_DRIVE =
  "The drive you opened belongs to another node. Unplug the other node and start again.";

export const HAND: DataChoice = { from: "hand" };
export const NODE_Q = "Is the node's data complete?";
export const FILE_Q = "This backup file is unverified";
export const file = (bytes: Uint8Array, name = "mine.tar"): DataChoice => ({
  from: "file",
  name,
  // A copy: what the user opened is zeroed once it is read.
  bytes: bytes.slice(),
  passphrase: null,
});

export async function failure(p: Promise<unknown>): Promise<OpError | DeviceError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof OpError || e instanceof DeviceError) return e;
    throw e;
  }
  throw new Error("expected a failure");
}

/** A node with the bootloader an action needs: Finish wants the new one, Update an older one. */
export async function rig(boot: "new" | "old", o: ConstructorParameters<typeof NrfRig>[0] = {}) {
  const at = boot === "new" ? { bootVersion: PIN.version, bootBoardId: PIN.boardId } : {};
  const r = new NrfRig({ ...at, ...o });
  await r.sign();
  return r;
}

/** `rig` with its signed images made once, for the tables. */
const images = new Map<string, Images>();
export async function signed(
  boot: "new" | "old",
  o: ConstructorParameters<typeof NrfRig>[0] = {},
): Promise<NrfRig> {
  const at = boot === "new" ? { bootVersion: PIN.version, bootBoardId: PIN.boardId } : {};
  const r = new NrfRig({ ...at, ...o });
  r.images = images.get(boot) ?? (await r.sign());
  images.set(boot, r.images);
  return r;
}

/** `rig` for a XIAO nRF52840: the browser does not list MeshCore's port there. */
export async function xiao(): Promise<NrfRig> {
  const info = em.boards().find((b) => b.name === "xiao-nrf52840");
  const board = { bootVid: 0x2886, bootPid: 0x0044 };
  const r = new NrfRig(
    { board, bootVersion: PIN.version, bootBoardId: "Seeed_XIAO_nRF52840_Sense" },
    info,
  );
  r.fb.maintBoard = "xiao";
  await r.sign();
  return r;
}

/** Saves to a list, without a passphrase (each one costs a real key derivation). */
export function saving(): { names: string[]; files: Uint8Array[]; save: SaveFile } {
  const names: string[] = [];
  const files: Uint8Array[] = [];
  return {
    names,
    files,
    save: (n, b) => {
      names.push(n);
      files.push(b.slice());
      return Promise.resolve();
    },
  };
}

export function req(r: NrfRig, o: Partial<OtafixFinishRequestNrf> = {}): OtafixFinishRequestNrf {
  return {
    updater: r.images.updater,
    wipe: r.images.wipe,
    install: r.images.app,
    after: "restore",
    passphrase: null,
    save: () => Promise.resolve(),
    ...o,
  };
}

export const restoreReq = (
  archive: Uint8Array,
  o: Partial<RestoreRequest> = {},
): RestoreRequest => ({
  archive,
  passphrase: null,
  mode: "data-only",
  app: "keep",
  cloneIdentity: false,
  name: "mine.tar",
  ...o,
});

/** A file of the whole node, made in another tab before anything went wrong. */
export async function goodFile(r: NrfRig): Promise<Uint8Array> {
  const s = saving();
  await backup(r.driver(), { passphrase: null, save: s.save }, r.session, r.ctx().ctx);
  r.session.clear();
  r.fb.dfus = [];
  const [f] = s.files;
  if (f === undefined || s.names[0]?.startsWith("UNVERIFIED") === true) throw new Error("not good");
  return f;
}
/** The file with other contents, and without a mark: as a page before this rule made it. */
export async function remade(
  bytes: Uint8Array,
  change: (files: Map<BackupFileName, Uint8Array>) => void,
): Promise<Uint8Array> {
  const all = await parseBackup(em, RAK, bytes, null);
  change(all.files);
  const head = new TextEncoder().encode(em.boardText(RAK, "test", all.meta.device));
  const codec = {
    ...em,
    packArchive: (b: string, f: Record<string, Uint8Array>) =>
      em.packArchive(b, { "board.txt": head, ...f }),
  };
  const it = { board: RAK, deviceId: all.meta.device, files: all.files, passphrase: null };
  return (await buildBackup(codec, it)).bytes;
}

export const fail = (): never => {
  throw new Error("unused");
};

/** What a cut-off run leaves: the first half of the identity file, the rest erased. */
export function halfData(r: NrfRig): Regions {
  r.fb.regions.get(2)?.fill(0xff, 4096);
  return r.regions();
}

/** Where stock MeshCore repeaters, room servers and sensors begin to keep their data, in lfs.bin. */
const REPEATER_AT = 0xe_d000 - 0xd_4000;
/**
 * The data of such a node: all of it out of reach of CURRENT.UF2, which so shows erased flash.
 * `sectors`: 2 for all of it, 1 for what a cut-off run left, 0 for a node without data.
 */
export function repeaterData(r: NrfRig, sectors: 0 | 1 | 2): Regions {
  for (const x of r.fb.regions.values()) x.fill(0xff);
  r.fb.regions.get(2)?.fill(0x42, REPEATER_AT, REPEATER_AT + sectors * 4096);
  return r.regions();
}

/** The bootloader drive, reached by a double-press (and its port granted before). */
export function toDrive(r: NrfRig): void {
  r.inBle = false;
  r.fb.doubleTap();
  r.fb.serial.granted.add(r.fb.bootPort);
}

export const base = (r: NrfRig): number => r.fb.board.app.addr;
export const older = (r: NrfRig): Uint8Array => emImage(base(r), 90_000, 3, "EmberMesh v1.18.0.1");

export interface State {
  name: string;
  why: Extract<AppVerdict, { proven: false }>["why"] | null;
  put: (r: NrfRig) => void;
  board?: ConstructorParameters<typeof NrfRig>[0];
}
export const inDrive =
  (img: (r: NrfRig) => Uint8Array, upTo?: number, under?: (r: NrfRig) => Uint8Array) =>
  (r: NrfRig): void => {
    r.fb.appArea.fill(0xff);
    if (under) r.fb.appArea.set(under(r));
    putImage(r.fb.appArea, img(r), upTo);
    toDrive(r);
  };
export const running = (img: (r: NrfRig) => Uint8Array) => (r: NrfRig) => {
  r.fb.appArea.fill(0xff);
  r.fb.appArea.set(img(r));
};
export const meshcore = (r: NrfRig): Uint8Array => foreignImage(base(r), 70_000, 9, MESHCORE_TEXT);
export const zephcore = (r: NrfRig): Uint8Array => foreignImage(base(r), 90_000, 17, ZEPHCORE_TEXT);
export const ARDUINO = { board: { appVid: 0x239a, appPid: 0x8029, touchTo: "serial" as const } };

export const PROVEN: State[] = [
  { name: "EmberMesh running", why: null, put: () => undefined },
  { name: "EmberMesh in its bootloader", why: null, put: toDrive },
  { name: "an older EmberMesh in its bootloader", why: null, put: inDrive(older) },
  { name: "MeshCore running", why: null, put: running(meshcore), board: ARDUINO },
  { name: "ZephCore running", why: null, put: running(zephcore) },
];
export const UNPROVEN: State[] = [
  { name: "an erased app area", why: "blank", put: inDrive(() => new Uint8Array(0)) },
  {
    name: "this release's maintenance tool",
    why: "maint",
    put: inDrive((r) => r.fb.maintBin, undefined, older),
  },
  {
    name: "an older release's maintenance tool, running",
    why: "maint",
    put: (r) => {
      running(() => emImage(base(r), 22_000, 33, MAINT_TEXT))(r);
      r.fb.serial.granted.add(r.fb.maintPort);
      r.fb.become("maint");
    },
  },
  {
    name: "this release's wipe tool",
    why: "wipe",
    put: inDrive((r) => r.wipeBin, undefined, older),
  },
  {
    name: "an older release's wipe tool",
    why: "wipe",
    put: inDrive((r) => emImage(base(r), 7_552, 37), undefined, older),
  },
  { name: "half an app", why: "cut-off", put: inDrive(older, 40_000) },
  {
    name: "half a maintenance tool over an app",
    why: "cut-off",
    put: inDrive((r) => r.fb.maintBin, 9_000, older),
  },
  {
    name: "a tool of which nothing was written yet",
    why: "cut-off",
    put: inDrive((r) => r.fb.maintBin, 0, older),
  },
  { name: "MeshCore in its bootloader", why: "not-seen-running", put: inDrive(meshcore) },
  { name: "ZephCore in its bootloader", why: "not-seen-running", put: inDrive(zephcore) },
  {
    name: "ZephCore's flash formatter running over ZephCore",
    why: "unknown",
    put: (r) => {
      running(zephcore)(r);
      putImage(r.fb.appArea, foreignImage(base(r), 47_000, 21, FORMATTER_TEXT));
    },
  },
  {
    name: "a tool without a name running over MeshCore",
    why: "unknown",
    put: (r) => {
      running(meshcore)(r);
      putImage(r.fb.appArea, foreignImage(base(r), 47_000, 21));
    },
    board: ARDUINO,
  },
  { name: "bytes that say nothing", why: "unknown", put: inDrive(() => new Uint8Array(9_000)) },
];

/** The question asked, and that nothing was written to the node's data or bootloader before it. */
export function asksOnce(r: NrfRig, title = NODE_Q): void {
  expect(r.fb.dataAsks.map((q) => q.title)).toEqual([title]);
}
/** When the question comes, the node still has all it had. */
export function watch(r: NrfRig, now: Regions): void {
  const choose = r.fb.ui.chooseData.bind(r.fb.ui);
  r.fb.ui.chooseData = (q) => {
    expect(r.regions()).toEqual(now);
    expect([r.updates, r.wipes]).toEqual([0, 0]);
    return choose(q);
  };
}
