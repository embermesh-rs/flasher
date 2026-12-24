// An nRF52840 rig for the operation tests: the simulated board of the driver tests (read-only
// use), the real Nrf52 driver, the real em-web, and signed release images. On top of the fake
// board this adds what the tool images do when they run: the OTAFIX updater rewrites the
// bootloader (INFO_UF2.TXT shows the new version) and drops to it; the wipe tool erases the data
// regions and drops to the bootloader. The drive's CURRENT.UF2 is as measured: it holds all of the
// bond store and the first 22 of the 32 sectors of /lfs.
import type { VerifiedImage } from "../../src/catalog/manifest";
import type { GdfuBootloader, OtafixBootloader } from "../../src/catalog/types";
import { Nrf52, type Nrf52Options } from "../../src/drivers/nrf52/driver";
import type { RunCtx } from "../../src/drivers/types";
import { backup } from "../../src/ops/backup";
import { newSession, type MemorySession } from "../../src/ops/session";
import type { BoardInfo } from "../../src/wasm/types";
import * as em from "../../vendor/em-web/em_web.js";
import { FakeBoard, currentUf2, dfuZip, type BoardOptions } from "../drivers/nrf52/fake-nrf";
import { APP_TEXT, emImage } from "../drivers/nrf52/images";
import { asSerial } from "../transport/fake-serial";
import { PASS } from "./setup";
import { verified } from "./verified";

export const RAK = "rak3401-1w";
const RAK_BOOT = { bootVid: 0x239a, bootPid: 0x00b3 };
/**
 * What CURRENT.UF2 covers, from the SoftDevice on, and the family id in it, which differs between
 * boards: measured on T-Echo, Heltec T1 and RAK3401 with OTAFIX 0.9.2.
 */
const DRIVE_START = 0x1000;
const DRIVE_END = 0xea000;
const DRIVE_FAMILY = 0x239a0029;

export function infoText(
  version: string,
  boardId = "RAK4631-R",
  model = "RAK4631",
  softdevice?: string,
): string {
  const sd = softdevice === undefined ? "" : `SoftDevice: ${softdevice}\n`;
  return `UF2 Bootloader ${version} lib/nrfx (v2.0.0)\nModel: ${model}\nBoard-ID: ${boardId}\n${sd}`;
}
export const STOCK = "0.6.1";
/** The Board-ID the stock RAK bootloader reports (OTAFIX reports PIN.boardId). */
export const STOCK_ID = "WisBlock-RAK4631-Board";
export const PIN: OtafixBootloader = {
  name: "OTAFIX",
  version: "0.9.2-OTAFIX2.3-BP1.4",
  boardId: "RAK4631-R",
  replacesBoardIds: [STOCK_ID],
  softdevice: "S140 6.1.1",
  upstreamUrl: "https://example.invalid/update-rak4631_bootloader.uf2",
  upstreamSha256: "a".repeat(64),
};

export const GDFU_PIN: GdfuBootloader = {
  ...PIN,
  name: "GDFU",
  version: "gdfu-2026.12.3-em1",
  band: "915",
};
export const SD = "S140 version 6.1.1";

function pattern(n: number, seed: number): Uint8Array {
  return Uint8Array.from({ length: n }, (_, i) => (i * seed + 11) & 0xff);
}

/** What lies below the app, as far as the drive shows it. */
const SOFTDEVICE = pattern(0x2_6000, 53);

export function startsWith(area: Uint8Array, img: Uint8Array): boolean {
  return Buffer.compare(img, area.subarray(0, img.length)) === 0;
}

export const OPTS = (b: FakeBoard): Nrf52Options => ({
  serial: asSerial(b.serial),
  dfuTiming: {
    ackTimeoutMs: 40,
    startAckTimeoutMs: 40,
    pageWriteMs: 0,
    pageEraseMs: 0,
    minEraseWaitMs: 0,
    frameGapMs: 0,
  },
  maintTimeouts: { replyMs: 150, writeMs: 150, extShaMs: 400, tries: 3, gapMs: 5 },
  touch: { holdMs: 0, settleMs: 0 },
  portGraceMs: 60,
  goneMs: 60,
  versionQuery: { budgetMs: 150, quietMs: 0 },
  bootloaderCopyMs: 0,
  doubleTapMs: 60,
});

export interface Images {
  maint: VerifiedImage;
  app: VerifiedImage;
  wipe: VerifiedImage;
  updater: VerifiedImage;
}

export interface RigOptions {
  board?: Partial<BoardOptions>;
  pin?: Partial<OtafixBootloader>;
  /** INFO_UF2.TXT version before the update. */
  bootVersion?: string;
  /** INFO_UF2.TXT Board-ID before the update (default: the stock one). */
  bootBoardId?: string;
  /** INFO_UF2.TXT Model (default: the RAK4631's). */
  model?: string;
  /** The updater is GDFU's, and the drive prints a `SoftDevice:` line. */
  gdfu?: boolean;
}

export class NrfRig {
  readonly fb: FakeBoard;
  readonly session: MemorySession = newSession();
  readonly appBin: Uint8Array;
  readonly wipeBin: Uint8Array;
  readonly updaterBin = pattern(16_000, 41);
  /** What the user typed or answered, per confirm. */
  readonly confirms: { title: string; typed?: string }[] = [];
  /** The body of each confirm, in order. */
  readonly bodies: string[] = [];
  /** Confirm titles (substrings) answered "no". */
  decline: string[] = [];
  /** The version the updater writes; null: it fails silently (the old bootloader stays). */
  updaterWrites: string | null;
  /** The Board-ID the updated bootloader reports. */
  updaterBoardId = PIN.boardId;
  readonly #model: string;
  readonly gdfu: boolean;
  /** The wipe tool erases the data (false: a broken wipe that leaves it). */
  wipeErases = true;
  /** CURRENT.UF2 covers the bond store (false: only the app area, like a short drive). */
  fullDrive = true;
  /** Where CURRENT.UF2 ends, with `fullDrive`. */
  driveEnd = DRIVE_END;
  /** Flip a byte of the bond store as CURRENT.UF2 shows it. */
  tamperBond = false;
  /**
   * OTAFIX with no valid app starts in Bluetooth DFU mode: off USB until a double-press. The
   * updater leaves the app area erased, so it lands there (false: back in UF2 mode by itself).
   */
  bleAfterUpdate = true;
  /** The wipe tool lands in Bluetooth DFU mode too (as if GPREGRET 0x57 were not honoured). */
  wipeLandsInBle = false;
  /** How long the wipe tool runs (off USB) before it drops to the bootloader (an external flash erase). */
  wipeTakesMs = 0;
  /** The board is in Bluetooth DFU mode (no port, no drive). */
  inBle = false;
  /** "Double-press reset" acknowledgements that do not bring the board back (presses too slow). */
  missedTaps = 0;
  /** The user closes the "Double-press reset" instruction. */
  closeTap = false;
  /** Every "Double-press reset" instruction, in order: [title, body]. */
  readonly taps: { title: string; body: string }[] = [];
  updates = 0;
  wipes = 0;
  images!: Images;

  constructor(o: RigOptions = {}, info?: BoardInfo) {
    const b = info ?? em.boards().find((x) => x.name === RAK);
    if (b === undefined) throw new Error("no board");
    this.fb = new FakeBoard(b, { ...RAK_BOOT, ...o.board });
    this.appBin = emImage(b.app.addr, 40_000, 7, APP_TEXT);
    this.wipeBin = emImage(b.app.addr, 12_000, 29);
    this.#model = o.model ?? "RAK4631";
    this.gdfu = o.gdfu === true;
    const sd = this.gdfu ? SD : undefined;
    this.fb.infoText = infoText(o.bootVersion ?? STOCK, o.bootBoardId ?? STOCK_ID, this.#model, sd);
    this.updaterWrites = this.gdfu ? GDFU_PIN.version : PIN.version;
    const fb = this.fb;
    const become = fb.become.bind(fb);
    fb.become = (p) => {
      if (p === "app" && startsWith(fb.appArea, this.updaterBin)) {
        this.updates++;
        if (this.updaterWrites !== null) {
          fb.infoText = infoText(this.updaterWrites, this.updaterBoardId, this.#model, sd);
        }
        // The bootloader self-update leaves the app area erased.
        fb.appArea.fill(0xff);
        this.inBle = this.bleAfterUpdate;
        become(this.inBle ? "off" : "boot");
        return;
      }
      if (p === "app" && startsWith(fb.appArea, this.wipeBin)) {
        this.wipes++;
        if (this.wipeErases) for (const r of fb.regions.values()) r.fill(0xff);
        this.inBle = this.wipeLandsInBle;
        if (this.inBle || this.wipeTakesMs === 0) {
          become(this.inBle ? "off" : "boot");
          return;
        }
        become("off");
        setTimeout(() => {
          if (fb.now === "off") become("boot");
        }, this.wipeTakesMs);
        return;
      }
      become(p);
    };
    const instruct = fb.ui.instruct.bind(fb.ui);
    fb.ui.instruct = (r) => {
      // The second title is for a board without a reset button.
      if (!/^(Double-press|Open the bootloader drive)/.test(r.title)) return instruct(r);
      this.taps.push({ title: r.title, body: r.body });
      if (this.closeTap) return Promise.reject(new Error("The user closed the dialog."));
      if (this.missedTaps > 0) {
        this.missedTaps--;
        return Promise.resolve();
      }
      if (this.inBle) {
        // A double reset: OTAFIX asks for UF2 mode, so the drive and the port come back.
        this.inBle = false;
        fb.doubleTap();
      } else if (fb.now === "serial") fb.doubleTap(); // An Arduino-core app's touch: no drive yet.
      return Promise.resolve();
    };
    fb.ui.pickDrive = () => {
      fb.drives++;
      if (fb.now !== "boot") return Promise.reject(new Error("no drive"));
      const base = DRIVE_START;
      const app = fb.board.app.addr;
      const flat = new Uint8Array(
        (this.fullDrive ? this.driveEnd : app + fb.appArea.length) - base,
      );
      flat.fill(0xff);
      flat.set(SOFTDEVICE.subarray(0, app - base), 0);
      flat.set(fb.appArea, app - base);
      if (this.fullDrive) {
        for (const [code, r] of fb.regions) {
          const at = (fb.regionBase.get(code) ?? 0) - base;
          if (code === 3 || at >= flat.length) continue;
          flat.set(r.subarray(0, Math.min(r.length, flat.length - at)), at);
        }
        const bond = fb.board.backupFiles.find((f) => f.name === "bond.bin");
        if (this.tamperBond && bond !== undefined) {
          const at = bond.addr - base + 5;
          flat[at] = (flat[at] ?? 0) ^ 0xff;
        }
      }
      const uf2 = currentUf2(flat, base, DRIVE_FAMILY);
      return Promise.resolve({ infoUf2: fb.infoText, currentUf2: uf2 });
    };
    fb.ui.confirm = (r) => {
      this.bodies.push(r.body);
      this.confirms.push(
        r.typed === undefined ? { title: r.title } : { title: r.title, typed: r.typed },
      );
      return Promise.resolve(!this.decline.some((t) => r.title.includes(t)));
    };
  }

  /** Sign the release images (maint, companion app, wipe, updater) for this board. */
  async sign(pin: Partial<OtafixBootloader> = {}): Promise<Images> {
    const board = this.fb.board.name;
    const [maint, app, wipe, updater] = await verified([
      {
        path: `tools/${board}_maint-ota.zip`,
        bytes: dfuZip(this.fb.maintBin),
        kind: "maint-dfu",
        board,
        role: null,
        extra: { maintProtocol: 1 },
      },
      {
        path: `${board}_companion-ota.zip`,
        bytes: dfuZip(this.appBin),
        kind: "nrf-dfu",
        board,
        role: "companion",
        extra: { dfu: { sdReq: [0xb6] } },
      },
      {
        path: `tools/${board}_wipe-ota.zip`,
        bytes: dfuZip(this.wipeBin),
        kind: "wipe-dfu",
        board,
        role: null,
        extra: { dfu: { sdReq: [0xb6] } },
      },
      {
        path: `tools/${board}_update-${this.gdfu ? "gdfu" : "otafix"}.zip`,
        bytes: dfuZip(this.updaterBin, [0xb6], "bootloader"),
        kind: this.gdfu ? "gdfu-dfu" : "otafix-dfu",
        board,
        role: null,
        extra: { dfu: { sdReq: [0xb6] }, bootloader: { ...(this.gdfu ? GDFU_PIN : PIN), ...pin } },
      },
    ]);
    if (!maint || !app || !wipe || !updater) throw new Error("images missing");
    this.images = { maint, app, wipe, updater };
    return this.images;
  }

  /** A fresh driver for the board (a new connection). */
  driver(o: Partial<Nrf52Options> = {}): Nrf52 {
    const maint = this.images.maint;
    return new Nrf52(
      this.fb.board,
      em,
      { maint: () => Promise.resolve(maint) },
      { ...OPTS(this.fb), ...o },
    );
  }

  ctx(signal?: AbortSignal): {
    ctx: RunCtx;
    logs: { level: string; text: string }[];
  } {
    const t = this.fb.ctx(signal);
    return { ctx: t.ctx, logs: t.logs };
  }

  /** Copies of the data regions (bond, lfs). */
  regions(): Map<number, Uint8Array> {
    return new Map([...this.fb.regions].map(([k, v]) => [k, v.slice()]));
  }

  /** Bins sent over DFU, as names. */
  dfuNames(): string[] {
    return this.fb.dfus.map((x) =>
      startsWith(x.bin, this.fb.maintBin)
        ? "maint"
        : startsWith(x.bin, this.updaterBin)
          ? "updater"
          : startsWith(x.bin, this.wipeBin)
            ? "wipe"
            : startsWith(x.bin, this.appBin)
              ? "release-app"
              : "app",
    );
  }

  /** Take a backup with the backup op; returns the saved file. */
  async backup(d: Nrf52, passphrase: string | null = PASS): Promise<Uint8Array> {
    const saved: Uint8Array[] = [];
    await backup(
      d,
      {
        passphrase,
        save: (_n, b) => {
          saved.push(b.slice());
          return Promise.resolve();
        },
      },
      this.session,
      this.ctx().ctx,
    );
    const out = saved[0];
    if (out === undefined) throw new Error("nothing saved");
    return out;
  }
}
