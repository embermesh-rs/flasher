// The state machine behind "Update a T-Deck over Bluetooth". No DOM: it drives a `Transport`
// (Web Bluetooth, or a simulated T-Deck in tests and the demo) and publishes immutable snapshots
// for the view to render.
//
// The page never decides trust. The T-Deck checks the header, the signature and the version, and
// for a custom, unsigned, foreign-key or not-newer image waits for the owner on its own screen;
// this machine only follows what STATUS says. Rules it enforces:
//
//  - Nothing is sent until INFO has been read and STATUS subscribed.
//  - DATA is credit-paced: never more than `window` bytes unacknowledged, and none before the
//    device says `receiving` for this session.
//  - A redacted STATE (`mine` unset) carries no progress: it is never shown as progress.
//  - A STATE left over from an earlier session on this link is ignored.
//  - There is no Cancel once the T-Deck is waiting for its owner (`await_decision`).
//  - An upload never resumes: after a disconnect it starts again from byte 0.
//  - A link that drops while connected (before an upload) is re-opened by the page itself, a few
//    times, to the same device; it goes through `#bringUp`, so INFO and STATUS come first again.
import type { InspectOta, OtaInspected } from "../wasm/ota-inspect";
import {
  fileProblemFor,
  isBlockReason,
  type FileProblem,
  type IdleNote,
  type LocalFailure,
  type WrongDeviceKind,
} from "./messages";
import {
  HEADER_LEN,
  ProtocolError,
  TDECK_BOARD,
  UnsupportedProtoError,
  encodeBegin,
  encodeCancel,
  encodeCheck,
  encodeData,
  headerChunkFor,
  headerPuts,
  parseInfo,
  parseStatus,
  reasonName,
  type CheckStatus,
  type Info,
  type ReasonName,
  type StateStatus,
  type Status,
} from "./protocol";
import { TransportError, type Link, type Transport, type UpdateDevice } from "./transport";

export type Phase =
  | "unsupported"
  | "idle"
  | "connecting"
  | "pairing"
  | "wrong_device"
  | "blocked"
  | "connected"
  | "uploading"
  | "verifying"
  | "await_decision"
  | "installed"
  | "restarting"
  | "failed"
  | "interrupted";

export type FileView =
  | { kind: "none" }
  | { kind: "reading" }
  | { kind: "bad"; problem: FileProblem }
  | { kind: "checking"; local: OtaInspected }
  | { kind: "refused"; reason: ReasonName }
  | {
      kind: "ready";
      local: OtaInspected;
      verdict: CheckStatus;
      size: number;
      /** Older, the same, or of unknown version: the T-Deck will ask its owner. */
      downgrade: boolean;
      /** The T-Deck will wait for its owner (not signed by its key, or not newer). */
      needsConfirm: boolean;
    };

export type Failure =
  { kind: "reason"; reason: ReasonName } | { kind: "local"; local: LocalFailure };

export interface Snapshot {
  phase: Phase;
  note: IdleNote | null;
  /** The chosen device's name, sanitised to printable ASCII. Untrusted. */
  deviceName: string;
  info: Info | null;
  wrong: { kind: WrongDeviceKind; detail: string } | null;
  /** Why the T-Deck cannot take an update now (phase `blocked`). */
  blocked: ReasonName | null;
  file: FileView;
  progress: { acked: number; total: number; percent: number } | null;
  /** The T-Deck is waiting for its owner and the image is custom (the owner types hash digits). */
  custom: boolean;
  /** Seconds left to confirm, counted down once a second between STATE updates. */
  leftS: number | null;
  /** 30 or 10 when the countdown has just crossed that mark; for the live region. Null before. */
  announcedLeftS: number | null;
  failure: Failure | null;
  /** Percent reached when the link dropped mid-upload. */
  interruptedAt: number | null;
  /** The disconnect happened during the upload itself, so nothing can have been installed. */
  interruptedUpload: boolean;
  reconnectFailed: boolean;
  /** The link dropped before an upload and the page is opening it again (attempt of `of`). */
  reconnecting: { attempt: number; of: number } | null;
  /** Idle after the page gave up reconnecting: "Connect again" needs no chooser. */
  canConnectAgain: boolean;
  /** Installed: the version the T-Deck reported in its check. */
  installedVersion: string;
  /** The link closed after install without a restart notice; probably the T-Deck restarting. */
  closedAfterInstall: boolean;
  /** After a restart notice: the page offers "Connect again" once the T-Deck has had time. */
  canReconnect: boolean;
  canCancel: boolean;
  cancelling: boolean;
  cancelFailed: boolean;
}

/** The part of a `File` the machine reads. */
export interface FileLike {
  readonly size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface MachineDeps {
  /** Null when the browser has no Web Bluetooth. */
  transport: Transport | null;
  inspect: InspectOta;
  /**
   * Resolves when `inspect` can be used (the wasm is loaded); awaited before each file check, so a
   * failed load is tried again at the next file. Absent: `inspect` is always ready.
   */
  ready?: () => Promise<void>;
}

/** How long to wait for the T-Deck to answer CHECK. */
export const CHECK_TIMEOUT_MS = 10_000;
/** The T-Deck allows a new (uncached) CHECK once a second per link. */
export const CHECK_GAP_MS = 1000;
/** BEGIN runs a signature check on the T-Deck; give it time. */
export const BEGIN_TIMEOUT_MS = 15_000;
/** The T-Deck notifies at least once a second while receiving. */
export const STALL_TIMEOUT_MS = 15_000;
/** How often the page opens a dropped link again before it gives up. */
export const RECONNECT_ATTEMPTS = 3;
/** The pause before each of those attempts. */
export const RECONNECT_PAUSE_MS = 1500;
/** A link that stayed up this long starts the attempt count again. */
export const RECONNECT_STABLE_MS = 30_000;
/** How long the T-Deck gets to restart before the page offers "Connect again". */
export const RESTART_WAIT_MS = 20_000;

const NO_PROGRESS: Pick<Snapshot, "progress" | "custom" | "leftS" | "announcedLeftS"> = {
  progress: null,
  custom: false,
  leftS: null,
  announcedLeftS: null,
};

const FRESH: Snapshot = {
  phase: "idle",
  note: null,
  deviceName: "",
  info: null,
  wrong: null,
  blocked: null,
  file: { kind: "none" },
  ...NO_PROGRESS,
  failure: null,
  interruptedAt: null,
  interruptedUpload: false,
  reconnectFailed: false,
  reconnecting: null,
  canConnectAgain: false,
  installedVersion: "",
  closedAfterInstall: false,
  canReconnect: false,
  canCancel: false,
  cancelling: false,
  cancelFailed: false,
};

/** What a BEGIN would be refused for, from INFO. The device's own answer wins; flags only add. */
export function blockerFor(info: Info): ReasonName | null {
  const r = reasonName(info.refuse);
  if (r !== null) return r;
  if (info.flags.pinDefault) return "pin_default";
  if (info.flags.pinRestart) return "pin_restart";
  if (info.flags.bleLocked) return "locked";
  if (!info.flags.bonded) return info.bondStored ? "not_trusted" : "not_bonded";
  return null;
}

function cleanName(s: string): string {
  return s.replace(/[^\x20-\x7e]/g, "?").slice(0, 40);
}

function errorCode(e: unknown): string {
  if (typeof e === "object" && e !== null && "code" in e && typeof e.code === "string") {
    return e.code;
  }
  return "";
}

function percentOf(acked: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.floor((acked / total) * 100)));
}

type BringUp = { ok: true } | { ok: false; note: IdleNote } | { ok: "stopped" };

const SESSION_PHASES: readonly Phase[] = ["uploading", "verifying", "await_decision"];
const TERMINAL_PHASES: readonly Phase[] = ["installed", "restarting"];

export class UpdateMachine {
  readonly #transport: Transport | null;
  readonly #inspect: InspectOta;
  readonly #ready: (() => Promise<void>) | undefined;
  readonly #listeners = new Set<(s: Snapshot) => void>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();

  #snap: Snapshot = FRESH;
  #epoch = 0;
  #link: Link | null = null;
  #device: UpdateDevice | null = null;
  #choosing = false;

  // The chosen file, kept out of the snapshot (it is megabytes).
  #pkg: Uint8Array | null = null;

  // The upload session.
  #awaitingBegin = false;
  #session: number | null = null;
  /** The session id STATUS showed before BEGIN; a STATE still carrying it is old news. */
  #staleSession: number | null = null;
  /** The newest session id seen on this link, for the next upload's stale check. */
  #lastSession: number | null = null;
  #sent = 0;
  #acked = 0;
  /** Image bytes in all: the file less its header. */
  #total = 0;
  /** The link's DATA payload size and credit window for this session (INFO, read at BEGIN). */
  #chunk = 0;
  #window = 0;
  #pumping = false;
  /** Held while the page reopens a dropped link; dispose and a new choice drop it. */
  #recovery: object | null = null;
  /** Ends the recovery's pause early; set only while the pause runs. */
  #wakeRecovery: (() => void) | null = null;
  #reconnectsUsed = 0;
  #connectedAt = 0;
  /** The session this page's own BEGIN started, and the device it ran on (for the held file). */
  #ownSession: { id: number; device: UpdateDevice } | null = null;
  #stopPump = false;

  /** The CHECK being waited for. Each owns its timer; only the owner clears it. */
  #check: { resolve(c: CheckStatus): void; reject(e: Error): void } | null = null;
  /** Links left open because a newer bring-up shares their device; closed when none holds it. */
  #orphans: Link[] = [];
  /** A CHECK timed out on this link: a late reply could be taken for the next file's answer. */
  #checkTimedOut = false;
  /** Bring-ups in progress (a superseded one is still counted until its connect settles). */
  #bringUps = 0;
  #lastCheckAt = 0;
  #announced30 = false;
  #announced10 = false;

  constructor(deps: MachineDeps) {
    this.#transport = deps.transport;
    this.#inspect = deps.inspect;
    this.#ready = deps.ready;
  }

  get snapshot(): Snapshot {
    return this.#snap;
  }

  subscribe(fn: (s: Snapshot) => void): () => void {
    this.#listeners.add(fn);
    return () => {
      this.#listeners.delete(fn);
    };
  }

  // ---- public actions ----

  /** Decide the first screen. */
  async start(): Promise<void> {
    if (this.#transport === null) {
      this.#set({ phase: "unsupported" });
      return;
    }
    const on = await this.#transport.availability();
    if (on === false) this.#set({ note: "bluetooth_off" });
  }

  /** Open the browser's chooser and connect to the T-Deck picked. */
  async choose(): Promise<void> {
    const transport = this.#transport;
    if (transport === null || this.#choosing || !this.#canChoose()) return;
    this.#choosing = true;
    const epoch = this.#epoch;
    let device: UpdateDevice | null;
    try {
      device = await transport.request();
    } catch (e) {
      // A chooser that fails after the link dropped (and maybe came back) must not undo that.
      if (epoch !== this.#epoch) return;
      const blocked = e instanceof TransportError && e.kind === "blocked";
      this.#set({ phase: "idle", note: blocked ? "blocked" : "connect_failed" });
      return;
    } finally {
      this.#choosing = false;
    }
    // Closing the chooser is not an error: stay where we were.
    if (device === null) return;
    // The user's choice wins over a recovery of the earlier device that began while the chooser
    // was open.
    this.#endRecovery();
    this.#pkg = null;
    this.#ownSession = null;
    this.#device = device;
    this.#reconnectsUsed = 0;
    const r = await this.#bringUp(device, false);
    if (r.ok === false) this.#set({ phase: "idle", note: r.note });
  }

  /** After the page gave up reconnecting: connect to the same T-Deck, without the chooser. */
  async connectAgain(): Promise<void> {
    const device = this.#device;
    if (device === null || this.#choosing || !this.#snap.canConnectAgain) return;
    if (this.#snap.phase !== "idle") return;
    this.#endRecovery();
    this.#reconnectsUsed = 0;
    const r = await this.#bringUp(device, false);
    if (r.ok === false) this.#set({ phase: "idle", note: r.note, canConnectAgain: true });
  }

  /** Re-read INFO on the current link and re-evaluate (also used after a failure or install). */
  async recheck(): Promise<void> {
    const link = this.#link;
    const p = this.#snap.phase;
    if (!["blocked", "failed", "installed", "connected"].includes(p)) return;
    if (link === null) {
      this.#set({ phase: "idle", note: "link_lost", file: { kind: "none" } });
      return;
    }
    const epoch = this.#epoch;
    try {
      const info = parseInfo(await link.readInfo());
      if (epoch !== this.#epoch) return;
      this.#pkg = null;
      this.#applyInfo(info);
    } catch {
      if (epoch !== this.#epoch) return;
      this.#dropLink();
      this.#set({ ...FRESH, deviceName: this.#snap.deviceName, note: this.#pairNote() });
    }
  }

  /** The user picked a file (or cleared the choice with null). */
  async chooseFile(file: FileLike | null): Promise<void> {
    if (this.#snap.phase !== "connected" || this.#snap.info === null || this.#link === null) return;
    const busy = this.#snap.file.kind;
    if (busy === "reading" || busy === "checking") return;
    const device = this.#device;
    if (file !== null && this.#checkTimedOut && device !== null) {
      // The T-Deck never answered the last CHECK on this link, and a CHECK has no number: its
      // late reply could be taken for the answer to this file's. Use a fresh link.
      const r = await this.#bringUp(device, false);
      if (r.ok === false) this.#set({ phase: "idle", note: r.note, canConnectAgain: true });
      if (r.ok !== true) return;
    }
    // Read through a method: the bring-up above changed all of this, which TypeScript cannot see.
    const now = this.#current();
    const info = now.info;
    const link = this.#linkNow();
    if (now.phase !== "connected" || info === null || link === null) return;
    this.#pkg = null;
    this.#ownSession = null; // a new choice is not the file any session was started with
    if (file === null) {
      this.#set({ file: { kind: "none" } });
      return;
    }
    const epoch = this.#epoch;
    const bad = (problem: FileProblem): void => {
      if (epoch === this.#epoch) this.#set({ file: { kind: "bad", problem } });
    };
    this.#set({ file: { kind: "reading" } });
    if (file.size < HEADER_LEN) {
      bad("not_ota");
      return;
    }
    // slot_max is the room for the image; the header is not written to the slot.
    if (file.size - HEADER_LEN > info.slotMax) {
      bad("too_large");
      return;
    }
    let pkg: Uint8Array;
    try {
      pkg = new Uint8Array(await file.arrayBuffer());
    } catch {
      bad("unreadable");
      return;
    }
    if (epoch !== this.#epoch) return;
    await this.#checkPackage(pkg, info, link, epoch);
  }

  /**
   * Inspect the package locally and ask the T-Deck about its header (CHECK). Used for a file the
   * user just chose, and again for a kept file on a new link: the board, the role, the verdict
   * and the owner-confirm text always come from the INFO and CHECK of the link in hand.
   */
  async #checkPackage(pkg: Uint8Array, info: Info, link: Link, epoch: number): Promise<void> {
    const bad = (problem: FileProblem): void => {
      if (epoch !== this.#epoch) return;
      this.#pkg = null;
      this.#set({ file: { kind: "bad", problem } });
    };
    // The selection is held from here, apart from its verdict, so a link that drops during the
    // check does not lose it (a recovery checks it again). Every refusal below lets it go.
    this.#pkg = pkg;
    if (this.#ready !== undefined) {
      try {
        await this.#ready();
      } catch {
        // The wasm did not load: that is the page's trouble, not the file's. The next file retries.
        bad("unavailable");
        return;
      }
      if (epoch !== this.#epoch) return;
    }
    let local: OtaInspected;
    try {
      local = this.#inspect(pkg, info.board, info.role);
    } catch (e) {
      bad(fileProblemFor(errorCode(e)));
      return;
    }
    if (local.bodyLen + HEADER_LEN !== pkg.length) {
      bad("damaged");
      return;
    }

    this.#set({ file: { kind: "checking", local } });
    // The T-Deck refuses (ATT 0x84) a CHECK that misses its cache within a second of the last one,
    // so CHECKs are spaced by CHECK_GAP_MS. INFO was read before this point and showed no blocker.
    const send = async (): Promise<CheckStatus> => {
      const wait = this.#lastCheckAt + CHECK_GAP_MS - Date.now();
      if (wait > 0) await new Promise<void>((r) => setTimeout(r, wait));
      if (epoch !== this.#epoch) throw new Error("stale");
      this.#lastCheckAt = Date.now();
      const answer = this.#expectCheck(CHECK_TIMEOUT_MS);
      answer.catch(() => undefined); // handled by the caller; an early timeout is not "unhandled"
      for (const frame of headerPuts(pkg.subarray(0, HEADER_LEN), headerChunkFor(info.attMtu))) {
        await link.writeCtrl(frame);
      }
      await link.writeCtrl(encodeCheck(pkg.length));
      return answer;
    };
    const sendOnce = async (): Promise<CheckStatus> => {
      try {
        return await send();
      } catch (e) {
        this.#abandonCheck(); // a failed write leaves no waiter behind
        throw e;
      }
    };
    let verdict: CheckStatus;
    try {
      verdict = await sendOnce();
    } catch (e) {
      if (epoch !== this.#epoch) return;
      // A dropped link is reported by its own handler.
      if (e instanceof TransportError && e.kind === "disconnected") return;
      if (!(e instanceof TransportError)) {
        this.#checkTimedOut = true;
        bad("no_answer");
        return;
      }
      // A refused CHECK write (ATT 0x84): the T-Deck's state may have changed under us. Read INFO
      // again and show the blocker; if there is none, try once more after a second.
      try {
        const fresh = parseInfo(await link.readInfo());
        if (epoch !== this.#epoch) return;
        const blocker = blockerFor(fresh);
        if (blocker !== null) {
          this.#pkg = null;
          this.#set({
            ...FRESH,
            phase: "blocked",
            deviceName: this.#snap.deviceName,
            info: fresh,
            blocked: blocker,
          });
          return;
        }
        verdict = await sendOnce();
      } catch {
        this.#checkTimedOut = true;
        if (epoch === this.#epoch) bad("no_answer");
        return;
      }
    }
    if (epoch !== this.#epoch) return;
    const reason = reasonName(verdict.reason);
    if (reason !== null) {
      this.#pkg = null;
      if (isBlockReason(reason))
        this.#set({ phase: "blocked", blocked: reason, file: { kind: "none" } });
      else this.#set({ file: { kind: "refused", reason } });
      return;
    }
    const downgrade = verdict.newer !== "newer";
    this.#pkg = pkg;
    this.#set({
      file: {
        kind: "ready",
        local,
        verdict,
        size: pkg.length,
        downgrade,
        needsConfirm: downgrade || verdict.trust !== "signed",
      },
    });
  }

  /** Header, BEGIN, then credit-paced DATA. Needs a checked file. */
  async upload(): Promise<void> {
    const { phase, info, file } = this.#snap;
    const link = this.#link;
    const pkg = this.#pkg;
    if (phase !== "connected" || info === null || link === null || pkg === null) return;
    if (file.kind !== "ready") return;
    const epoch = this.#epoch;
    this.#sent = 0;
    this.#acked = 0;
    // DATA carries the image only (offset 0 is the first byte after the 160-byte header), and
    // the session's length, the credit and STATE's acked and total are all the image's.
    this.#total = pkg.length - HEADER_LEN;
    this.#chunk = info.maxChunk;
    this.#window = info.window;
    this.#session = null;
    this.#staleSession = this.#lastSession;
    this.#awaitingBegin = true;
    this.#stopPump = false;
    this.#set({
      phase: "uploading",
      ...NO_PROGRESS,
      progress: { acked: 0, total: this.#total, percent: 0 },
      failure: null,
      canCancel: false,
      cancelling: false,
      cancelFailed: false,
    });
    try {
      // The header is sent again here: the T-Deck zeroes its buffer on link loss and on BEGIN.
      for (const frame of headerPuts(pkg.subarray(0, HEADER_LEN), headerChunkFor(info.attMtu))) {
        await link.writeCtrl(frame);
      }
      if (epoch !== this.#epoch) return;
      // The T-Deck judges every DATA write by the link's MTU as it is now, which can have grown
      // since INFO was first read (the OS negotiates it): chunk and window come from a fresh INFO.
      const fresh = parseInfo(await link.readInfo());
      if (epoch !== this.#epoch) return;
      this.#chunk = fresh.maxChunk;
      this.#window = fresh.window;
      await link.writeCtrl(encodeBegin(pkg.length));
    } catch (e) {
      this.#ctrlFailed(epoch, e);
      return;
    }
    if (epoch !== this.#epoch || !this.#stillAwaitingBegin()) return;
    this.#timer("begin", BEGIN_TIMEOUT_MS, () => {
      if (this.#awaitingBegin) this.#failLocal("no_answer");
    });
  }

  /** Cancel an upload in progress. Never available once the T-Deck waits for its owner. */
  async cancel(): Promise<void> {
    const p = this.#snap.phase;
    const link = this.#link;
    const session = this.#session;
    if ((p !== "uploading" && p !== "verifying") || link === null || session === null) return;
    if (this.#snap.cancelling) return;
    this.#stopPump = true;
    this.#set({ cancelling: true, cancelFailed: false, canCancel: false });
    try {
      await link.writeCtrl(encodeCancel(session));
    } catch {
      // The T-Deck refuses a CANCEL it cannot honour (for example once it has moved on to
      // await_decision), and a dropped link is reported by its own handler.
      if (this.#snap.phase === p) {
        this.#stopPump = false;
        this.#set({ cancelling: false, cancelFailed: true, canCancel: true });
        void this.#pump();
      }
    }
  }

  /** Reconnect to the same T-Deck without the chooser. */
  async reconnect(): Promise<void> {
    const device = this.#device;
    const before = this.#snap;
    if (device === null || !["interrupted", "restarting", "installed"].includes(before.phase)) {
      return;
    }
    const resumeUpload = before.phase === "interrupted" && before.interruptedUpload;
    this.#endRecovery();
    const r = await this.#bringUp(device, true);
    if (r.ok === false) {
      this.#set({ ...before, reconnectFailed: true });
      return;
    }
    if (r.ok === true && resumeUpload && this.#fresherVerdictIsNoWorse(before.file)) {
      await this.upload();
    }
  }

  /**
   * "Upload again" starts the upload by itself only when the new CHECK says no more than the old
   * one did. A verdict that newly says downgrade, or needs the owner's confirmation, stops at the
   * checked file, so the person sees it and presses Upload.
   */
  #fresherVerdictIsNoWorse(was: FileView): boolean {
    const now = this.#snap.file;
    if (was.kind !== "ready" || now.kind !== "ready") return false;
    return (!now.downgrade || was.downgrade) && (!now.needsConfirm || was.needsConfirm);
  }

  /** Tear down: timers, listeners and the link. */
  dispose(): void {
    this.#epoch++;
    this.#endRecovery();
    for (const t of this.#timers.values()) clearTimeout(t);
    this.#timers.clear();
    this.#abandonCheck();
    this.#dropLink(); // closes the stale links left open as well
    this.#listeners.clear();
  }

  // ---- connecting ----

  #canChoose(): boolean {
    return [
      "idle",
      "connected",
      "blocked",
      "wrong_device",
      "failed",
      "installed",
      "interrupted",
      "restarting",
    ].includes(this.#snap.phase);
  }

  async #bringUp(
    device: UpdateDevice,
    keepFile: boolean,
    reconnecting: Snapshot["reconnecting"] = null,
  ): Promise<BringUp> {
    this.#bringUps++;
    try {
      return await this.#bringUpInner(device, keepFile, reconnecting);
    } finally {
      this.#bringUps--;
      // The newer bring-up that was to own a stale link has ended without a link.
      if (this.#bringUps === 0 && this.#link === null) this.#closeOrphans();
    }
  }

  /** Whether a link to `device` would share its GATT server with the one the machine now wants. */
  #wantsSameDevice(device: UpdateDevice): boolean {
    const mine = this.#device;
    if (mine === null) return false;
    return mine === device || (mine.isSame?.(device) ?? false);
  }

  async #bringUpInner(
    device: UpdateDevice,
    keepFile: boolean,
    reconnecting: Snapshot["reconnecting"],
  ): Promise<BringUp> {
    const epoch = ++this.#epoch;
    this.#checkTimedOut = false;
    this.#clearTimers();
    this.#abandonCheck();
    this.#dropLink();
    this.#awaitingBegin = false;
    this.#session = null;
    const name = cleanName(device.name);
    const file = this.#snap.file;
    // A held selection (its bytes) is kept through the reconnect, and its view with it, so the
    // page does not clear the file input; the verdict is asked for again below.
    const held = keepFile && this.#pkg !== null;
    const keptReady = held && file.kind === "ready" ? file : null;
    if (!held) this.#pkg = null;
    this.#set({
      ...FRESH,
      phase: "connecting",
      deviceName: name,
      reconnecting,
      file: held ? file : { kind: "none" },
    });

    let link: Link;
    try {
      link = await device.connect();
    } catch (e) {
      if (epoch !== this.#epoch) return { ok: "stopped" };
      if (e instanceof TransportError && e.kind === "no_service") {
        this.#pkg = null;
        this.#set({
          ...FRESH,
          phase: "wrong_device",
          deviceName: name,
          wrong: { kind: "no_service", detail: name },
        });
        return { ok: "stopped" };
      }
      return { ok: false, note: "connect_failed" };
    }
    if (epoch !== this.#epoch) {
      // Two links to one physical device share one GATT server: closing the stale one would drop
      // a newer link to the same device. Close it only when nothing newer wants this device.
      const newerOwnsIt =
        this.#wantsSameDevice(device) && (this.#link !== null || this.#bringUps > 1);
      if (newerOwnsIt) this.#orphans.push(link);
      else link.close();
      return { ok: "stopped" };
    }
    this.#link = link;
    link.onDisconnect(() => {
      this.#linkDown(epoch);
    });

    // Reading INFO is what makes the OS ask for the PIN: this is the "pairing" wait.
    this.#set({ phase: "pairing" });
    let info: Info;
    try {
      info = parseInfo(await link.readInfo());
    } catch (e) {
      if (epoch !== this.#epoch) return { ok: "stopped" };
      this.#dropLink();
      if (e instanceof UnsupportedProtoError) {
        return this.#wrong(name, "proto", String(e.proto));
      }
      if (e instanceof ProtocolError) return this.#wrong(name, "bad_info", "");
      return { ok: false, note: this.#pairNote() };
    }
    // A newer bring-up (or a drop) may have taken over while INFO was read.
    if (epoch !== this.#epoch) return { ok: "stopped" };
    if (info.board !== TDECK_BOARD) {
      this.#dropLink();
      return this.#wrong(name, "board", info.board);
    }

    let baseline: StateStatus | null = null;
    try {
      await link.subscribe((bytes) => {
        this.#onStatusBytes(epoch, bytes);
      });
      const first = await link.readStatus();
      try {
        const st = parseStatus(first);
        if (st.kind === "state") baseline = st;
      } catch {
        // No usable baseline: every later STATE is judged on its own.
      }
    } catch {
      if (epoch !== this.#epoch) return { ok: "stopped" };
      this.#dropLink();
      return { ok: false, note: this.#pairNote() };
    }
    if (epoch !== this.#epoch) return { ok: "stopped" };
    this.#lastSession = baseline?.mine === true ? baseline.session : null;
    this.#connectedAt = Date.now();
    const pkg = this.#pkg;
    this.#applyInfo(info, held ? { kind: "reading" } : null);
    // A page that reconnects sees its own staged image and countdown.
    if (baseline?.mine === true && this.#snap.phase === "connected") {
      if (baseline.state === "await_decision" || baseline.state === "verifying") {
        this.#session = baseline.session;
        this.#total = baseline.total;
        this.#applyDecisionState(baseline);
        // The owner compares the version and hash on the T-Deck with what this page shows: keep
        // them for the staged session. The bytes are not kept, so no upload can start from it.
        // Only for the session this page started with this very file, on this device, and with
        // the image's length the T-Deck says it holds (the file less its 160-byte header). A
        // staged image of the same length that this page did not upload shows no file data, nor
        // does a file that had no verdict.
        const own = this.#ownSession;
        const bound =
          keptReady !== null &&
          own !== null &&
          own.id === baseline.session &&
          (own.device === device || (own.device.isSame?.(device) ?? false)) &&
          baseline.total === keptReady.size - HEADER_LEN;
        this.#set({ file: bound ? keptReady : { kind: "none" } });
      }
    }
    if (this.#snap.phase !== "connected") {
      this.#pkg = null;
    } else if (pkg !== null && held) {
      // The file was checked against the old link. Check it again against this one: the size
      // against this T-Deck's slot, the board and role from this INFO, and a fresh CHECK, so the
      // verdict and the confirm text are never from the old state.
      if (pkg.length - HEADER_LEN > info.slotMax) {
        this.#pkg = null;
        this.#set({ file: { kind: "bad", problem: "too_large" } });
      } else {
        await this.#checkPackage(pkg, info, link, epoch);
        if (epoch !== this.#epoch) return { ok: "stopped" };
      }
    }
    return { ok: true };
  }

  #current(): Snapshot {
    return this.#snap;
  }

  #linkNow(): Link | null {
    return this.#link;
  }

  /** Read through a method: TypeScript cannot see that STATUS handlers flip this during an await. */
  #stillAwaitingBegin(): boolean {
    return this.#awaitingBegin;
  }

  #wrong(name: string, kind: WrongDeviceKind, detail: string): BringUp {
    this.#pkg = null;
    this.#set({
      ...FRESH,
      phase: "wrong_device",
      deviceName: name,
      wrong: { kind, detail: cleanName(detail) },
    });
    return { ok: "stopped" };
  }

  /** A failure while pairing or reading: from the user's side it is the same thing. */
  #pairNote(): IdleNote {
    return "pair_failed";
  }

  #applyInfo(info: Info, keep: FileView | null = null): void {
    const reason = blockerFor(info);
    if (reason !== null) {
      this.#set({
        ...FRESH,
        phase: "blocked",
        deviceName: this.#snap.deviceName,
        info,
        blocked: reason,
      });
      return;
    }
    this.#set({
      ...FRESH,
      phase: "connected",
      deviceName: this.#snap.deviceName,
      info,
      file: keep ?? { kind: "none" },
    });
  }

  // ---- link events ----

  #linkDown(epoch: number): void {
    if (epoch !== this.#epoch) return;
    this.#epoch++;
    this.#link = null;
    this.#stopPump = true;
    this.#awaitingBegin = false;
    this.#abandonCheck();
    this.#clearTimers();
    const s = this.#snap;
    switch (s.phase) {
      case "uploading":
        this.#set({
          phase: "interrupted",
          interruptedAt: s.progress?.percent ?? 0,
          interruptedUpload: true,
          canCancel: false,
          cancelling: false,
          reconnectFailed: false,
          ...NO_PROGRESS,
        });
        return;
      case "verifying":
      case "await_decision":
        this.#set({
          phase: "interrupted",
          interruptedAt: 100,
          interruptedUpload: false,
          canCancel: false,
          cancelling: false,
          reconnectFailed: false,
          ...NO_PROGRESS,
        });
        return;
      case "installed":
        this.#set({ closedAfterInstall: true });
        return;
      case "restarting":
        this.#startRestartTimer();
        return;
      case "connected":
        if (this.#startRecovery(s)) return;
        this.#linkLost(s.deviceName);
        return;
      case "pairing":
      case "connecting":
        // While the page is reopening the link, the attempt in `#bringUp` ends and the recovery
        // loop counts it.
        if (this.#recovery !== null) return;
        this.#linkLost(s.deviceName);
        return;
      case "blocked":
        this.#linkLost(s.deviceName);
        return;
      default:
        return;
    }
  }

  /** Back to the start with the "closed" note; the same T-Deck can be connected again without the chooser. */
  #linkLost(deviceName: string): void {
    this.#pkg = null;
    this.#set({
      ...FRESH,
      deviceName,
      note: "link_lost",
      canConnectAgain: this.#device !== null,
    });
  }

  /**
   * The link dropped while connected (the user may still be picking a file): open it again, to
   * the same device, a bounded number of times. False when there is nothing to try.
   */
  #startRecovery(was: Snapshot): boolean {
    const device = this.#device;
    if (device === null) return false;
    if (Date.now() - this.#connectedAt >= RECONNECT_STABLE_MS) this.#reconnectsUsed = 0;
    if (this.#reconnectsUsed >= RECONNECT_ATTEMPTS) return false;
    // A held selection (its bytes are in `#pkg`) survives the drop, whatever its verdict was.
    const kept = this.#pkg !== null ? was.file : null;
    const token = {};
    this.#endRecovery();
    this.#recovery = token;
    void this.#recover(token, device, was.deviceName, kept);
    return true;
  }

  /** Stop a running recovery: its pause ends now and its loop sees that it is no longer wanted. */
  #endRecovery(): void {
    this.#recovery = null;
    this.#clearTimer("reconnect");
    const wake = this.#wakeRecovery;
    this.#wakeRecovery = null;
    wake?.();
  }

  async #recover(
    token: object,
    device: UpdateDevice,
    deviceName: string,
    kept: FileView | null,
  ): Promise<void> {
    while (this.#recovery === token && this.#reconnectsUsed < RECONNECT_ATTEMPTS) {
      const attempt = ++this.#reconnectsUsed;
      const reconnecting = { attempt, of: RECONNECT_ATTEMPTS };
      this.#set({
        ...FRESH,
        phase: "connecting",
        deviceName,
        file: kept ?? { kind: "none" },
        reconnecting,
      });
      await new Promise<void>((resolve) => {
        this.#wakeRecovery = resolve;
        this.#timer("reconnect", RECONNECT_PAUSE_MS, resolve);
      });
      this.#wakeRecovery = null;
      if (this.#recovery !== token) return;
      const r = await this.#bringUp(device, kept !== null, reconnecting);
      if (this.#recovery !== token) return;
      // Connected, blocked, or the wrong device: whatever it is, the page shows it as usual.
      if (r.ok === true || this.#snap.phase === "wrong_device") break;
    }
    if (this.#recovery !== token) return;
    this.#recovery = null;
    if (this.#snap.phase === "connecting" || this.#snap.phase === "pairing") {
      this.#pkg = null;
      this.#set({
        ...FRESH,
        deviceName,
        note: "link_lost",
        canConnectAgain: true,
      });
    }
  }

  #onStatusBytes(epoch: number, bytes: Uint8Array): void {
    if (epoch !== this.#epoch) return;
    let st: Status;
    try {
      st = parseStatus(bytes);
    } catch {
      // A malformed notification carries nothing we may act on. A device that keeps sending them
      // during an upload trips the stall timer.
      return;
    }
    if (st.kind === "check") {
      this.#check?.resolve(st);
      return;
    }
    this.#onState(st);
  }

  #onState(s: StateStatus): void {
    const phase = this.#snap.phase;
    const inSession = SESSION_PHASES.includes(phase);
    const terminal = TERMINAL_PHASES.includes(phase);
    if (!inSession && !terminal) return;

    if (this.#awaitingBegin) {
      if (s.refused) {
        this.#beginRefused(s);
        return;
      }
      // Redacted (not ours) or left over from the previous session: not the answer to our BEGIN.
      if (!s.mine || s.session === this.#staleSession) return;
      this.#session = s.session;
      // This page's own BEGIN started it, for the file held now, on this device.
      this.#ownSession = this.#device === null ? null : { id: s.session, device: this.#device };
      this.#awaitingBegin = false;
      this.#clearTimer("begin");
    } else if (terminal) {
      // After the end, the only news is the restart notice for the same session.
      if (s.mine && s.session === this.#session && s.state === "activated" && s.restarting) {
        this.#enterRestarting();
      }
      return;
    } else if (!s.mine) {
      this.#failLocal("lost_session");
      return;
    } else if (s.session !== this.#session) {
      return;
    }

    switch (s.state) {
      case "checking":
        this.#timer("stall", STALL_TIMEOUT_MS, () => {
          this.#failLocal("stalled");
        });
        return;
      case "receiving": {
        if (phase !== "uploading") return;
        this.#acked = Math.max(this.#acked, Math.min(s.acked, this.#total));
        const total = this.#total;
        this.#set({
          progress: { acked: this.#acked, total, percent: percentOf(this.#acked, total) },
          canCancel: !this.#snap.cancelling,
        });
        this.#timer("stall", STALL_TIMEOUT_MS, () => {
          this.#failLocal("stalled");
        });
        void this.#pump();
        return;
      }
      case "verifying":
      case "await_decision":
        this.#applyDecisionState(s);
        return;
      case "activated":
        this.#finishSession();
        this.#lastSession = this.#session;
        if (s.restarting) this.#enterRestarting();
        else
          this.#set({
            ...NO_PROGRESS,
            phase: "installed",
            installedVersion: this.#installedVersion(),
            canCancel: false,
          });
        return;
      case "failed": {
        const reason = reasonName(s.reason) ?? "other";
        this.#failReason(reason);
        return;
      }
      case "idle":
        this.#failLocal("lost_session");
        return;
    }
  }

  #applyDecisionState(s: StateStatus): void {
    this.#stopPump = true;
    this.#clearTimer("stall");
    if (s.state === "verifying") {
      this.#set({
        phase: "verifying",
        progress: { acked: this.#total, total: this.#total, percent: 100 },
        canCancel: !this.#snap.cancelling,
        custom: false,
        leftS: null,
        announcedLeftS: null,
      });
      return;
    }
    const entering = this.#snap.phase !== "await_decision";
    if (entering) {
      this.#announced30 = false;
      this.#announced10 = false;
    }
    this.#set({
      phase: "await_decision",
      custom: s.custom,
      canCancel: false,
      cancelling: false,
      cancelFailed: false,
      progress: { acked: this.#total, total: this.#total, percent: 100 },
      announcedLeftS: entering ? null : this.#snap.announcedLeftS,
    });
    this.#setLeft(s.leftS);
    this.#startCountdown();
  }

  // ---- countdown ----

  #setLeft(left: number | null): void {
    let announced = this.#snap.announcedLeftS;
    if (left !== null) {
      if (left <= 10 && !this.#announced10) {
        this.#announced10 = true;
        this.#announced30 = true;
        announced = 10;
      } else if (left <= 30 && !this.#announced30) {
        this.#announced30 = true;
        announced = 30;
      }
    }
    this.#set({ leftS: left, announcedLeftS: announced });
  }

  #startCountdown(): void {
    this.#clearTimer("tick");
    const tick = (): void => {
      if (this.#snap.phase !== "await_decision") return;
      const left = this.#snap.leftS;
      if (left !== null && left > 0) this.#setLeft(left - 1);
      this.#timer("tick", 1000, tick);
    };
    this.#timer("tick", 1000, tick);
  }

  // ---- the DATA pump ----

  async #pump(): Promise<void> {
    const link = this.#link;
    const info = this.#snap.info;
    const pkg = this.#pkg;
    if (this.#pumping || link === null || info === null || pkg === null) return;
    if (this.#snap.phase !== "uploading" || this.#session === null) return;
    const epoch = this.#epoch;
    this.#pumping = true;
    try {
      while (!this.#stopPump && this.#sent < this.#total) {
        // Always full max_chunk chunks except the last: the T-Deck's window guarantee assumes it.
        const chunk = this.#chunk;
        const len = Math.min(chunk, this.#total - this.#sent);
        // Credit: what is in the T-Deck's ring is what was sent and not yet acknowledged.
        if (this.#sent - this.#acked + len > this.#window) break;
        const at = HEADER_LEN + this.#sent;
        const frame = encodeData(this.#sent, pkg.subarray(at, at + len), chunk);
        // Counted as in flight before the write resolves, so a browser that queues writes
        // cannot let us go past the window.
        this.#sent += len;
        await link.writeData(frame);
        if (epoch !== this.#epoch) return;
      }
    } catch (e) {
      if (epoch === this.#epoch) this.#ctrlFailed(epoch, e);
    } finally {
      this.#pumping = false;
    }
  }

  // ---- ends ----

  #ctrlFailed(epoch: number, e: unknown): void {
    if (epoch !== this.#epoch) return;
    if (e instanceof TransportError && e.kind === "disconnected") return; // the link handler speaks
    this.#failLocal("write_failed");
  }

  #beginRefused(s: StateStatus): void {
    this.#awaitingBegin = false;
    this.#clearTimer("begin");
    const code = reasonName(s.reason);
    if (code !== null) {
      this.#failReason(code);
      return;
    }
    // A refusal that came back redacted: INFO says what a BEGIN would get now.
    const link = this.#link;
    const epoch = this.#epoch;
    if (link === null) return;
    void link
      .readInfo()
      .then((b) => parseInfo(b))
      .then(
        (info) => reasonName(info.refuse) ?? "other",
        () => "other" as const,
      )
      .then((reason) => {
        if (epoch === this.#epoch) this.#failReason(reason);
      });
  }

  #failReason(reason: ReasonName): void {
    this.#finishSession();
    this.#lastSession = this.#session ?? this.#lastSession;
    if (isBlockReason(reason) && this.#snap.info !== null) {
      this.#set({
        ...NO_PROGRESS,
        phase: "blocked",
        blocked: reason,
        file: { kind: "none" },
        canCancel: false,
        cancelling: false,
      });
      return;
    }
    this.#set({
      ...NO_PROGRESS,
      phase: "failed",
      failure: { kind: "reason", reason },
      canCancel: false,
      cancelling: false,
    });
  }

  #failLocal(local: LocalFailure): void {
    this.#finishSession();
    this.#set({
      ...NO_PROGRESS,
      phase: "failed",
      failure: { kind: "local", local },
      canCancel: false,
      cancelling: false,
    });
  }

  #finishSession(): void {
    this.#stopPump = true;
    this.#awaitingBegin = false;
    this.#pkg = null;
    this.#clearTimer("begin");
    this.#clearTimer("stall");
    this.#clearTimer("tick");
  }

  #installedVersion(): string {
    const f = this.#snap.file;
    return f.kind === "ready" ? f.verdict.version : "";
  }

  #enterRestarting(): void {
    this.#finishSession();
    this.#set({
      ...NO_PROGRESS,
      phase: "restarting",
      installedVersion: this.#installedVersion(),
      canReconnect: false,
    });
    this.#startRestartTimer();
  }

  #startRestartTimer(): void {
    this.#timer("restart", RESTART_WAIT_MS, () => {
      this.#set({ canReconnect: true });
    });
  }

  // ---- plumbing ----

  #expectCheck(ms: number): Promise<CheckStatus> {
    return new Promise<CheckStatus>((resolve, reject) => {
      const slot = {
        resolve: (c: CheckStatus): void => {
          settle();
          resolve(c);
        },
        reject: (e: Error): void => {
          settle();
          reject(e);
        },
      };
      // Only this CHECK's own timer and answer clear its slot; a newer CHECK's slot stays.
      const settle = (): void => {
        clearTimeout(t);
        if (this.#check === slot) this.#check = null;
      };
      const t = setTimeout(() => {
        slot.reject(new Error("no answer to CHECK"));
      }, ms);
      this.#check = slot;
    });
  }

  /** Settle the CHECK being waited for (the link it was sent on is gone, or the write failed). */
  #abandonCheck(): void {
    const c = this.#check;
    this.#check = null;
    c?.reject(new TransportError("disconnected", "the link closed during CHECK"));
  }

  #timer(name: string, ms: number, fn: () => void): void {
    this.#clearTimer(name);
    this.#timers.set(
      name,
      setTimeout(() => {
        this.#timers.delete(name);
        fn();
      }, ms),
    );
  }

  #clearTimer(name: string): void {
    const t = this.#timers.get(name);
    if (t !== undefined) clearTimeout(t);
    this.#timers.delete(name);
  }

  #clearTimers(): void {
    for (const t of this.#timers.values()) clearTimeout(t);
    this.#timers.clear();
  }

  #dropLink(): void {
    const link = this.#link;
    this.#link = null;
    link?.close();
    this.#closeOrphans();
  }

  #closeOrphans(): void {
    const stale = this.#orphans;
    this.#orphans = [];
    for (const l of stale) l.close();
  }

  #set(patch: Partial<Snapshot>): void {
    this.#snap = { ...this.#snap, ...patch };
    for (const fn of [...this.#listeners]) fn(this.#snap);
  }
}
