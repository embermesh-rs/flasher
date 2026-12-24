// A simulated nRF52840 board for the driver tests: one board, three USB personalities (app,
// bootloader, maint), each a FakePort on one FakeSerial. No hardware.
// - app: a 1200-baud open+close sends it to the bootloader.
// - bootloader: legacy serial DFU (HCI over SLIP, acks per packet); after STOP it runs the image:
//   the maint image becomes the maint port, anything else the app port.
// - maint: speaks em-maint protocol 1 frames (request decoded here, response encoded here with
//   the em-maint CRC-32); the driver's side is the real em-web codec.
import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { strToU8, zipSync } from "fflate";
import { slipDecode, slipEncode } from "../../../src/drivers/nrf52/dfu";
import { crc16, makeInitPacket } from "../../../src/drivers/nrf52/dfupkg";
import type { DataChoice, RunCtx, UserPort } from "../../../src/drivers/types";
import { matchesFilters } from "../../../src/transport/serial";
import type { BoardInfo } from "../../../src/wasm/types";
import { FakePort, FakeSerial, asPort } from "../../transport/fake-serial";
import { APP_TEXT, MAINT_TEXT, emImage, putImage } from "./images";

// ---- em-maint frames -------------------------------------------------------------------------

export function respFrame(status: number, seq: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.length + 4);
  out.set([0x5a, status, seq, payload.length & 0xff, payload.length >> 8]);
  out.set(payload, 5);
  new DataView(out.buffer).setUint32(
    5 + payload.length,
    crc32(out.subarray(0, 5 + payload.length)),
    true,
  );
  return out;
}

export interface Req {
  cmd: number;
  seq: number;
  payload: Uint8Array;
}

export function parseReq(f: Uint8Array): Req | null {
  if (f.length < 9 || f[0] !== 0xa5) return null;
  const len = (f[3] ?? 0) | ((f[4] ?? 0) << 8);
  if (f.length !== 9 + len) return null;
  const crc = new DataView(f.buffer, f.byteOffset, f.byteLength).getUint32(5 + len, true);
  if (crc !== crc32(f.subarray(0, 5 + len))) return null;
  return { cmd: f[1] ?? 0, seq: f[2] ?? 0, payload: f.slice(5, 5 + len) };
}

export interface InfoSpec {
  protocol?: number;
  flags?: number;
  deviceId: Uint8Array;
  wdtMs?: number;
  regions: { code: number; base: number; len: number }[];
  board: string;
}

export function infoPayload(i: InfoSpec): Uint8Array {
  const name = new TextEncoder().encode(i.board);
  const out = new Uint8Array(18 + 9 * i.regions.length + 1 + name.length);
  const v = new DataView(out.buffer);
  out[0] = i.protocol ?? 1;
  out[1] = i.flags ?? 0;
  out.set(i.deviceId, 2);
  v.setUint32(13, i.wdtMs ?? 0, true);
  out[17] = i.regions.length;
  i.regions.forEach((r, k) => {
    const at = 18 + 9 * k;
    out[at] = r.code;
    v.setUint32(at + 1, r.base, true);
    v.setUint32(at + 5, r.len, true);
  });
  out[18 + 9 * i.regions.length] = name.length;
  out.set(name, 19 + 9 * i.regions.length);
  return out;
}

const sha = (b: Uint8Array): Uint8Array => new Uint8Array(createHash("sha256").update(b).digest());

// ---- UF2 and DFU packages --------------------------------------------------------------------

/** CURRENT.UF2 as the bootloader shows it: every 256-byte block of `app`, which starts at `base`. */
export function currentUf2(app: Uint8Array, base: number, family = 0xada52840): Uint8Array {
  const n = app.length / 256;
  const out = new Uint8Array(n * 512);
  const v = new DataView(out.buffer);
  for (let b = 0; b < n; b++) {
    const at = b * 512;
    v.setUint32(at, 0x0a324655, true);
    v.setUint32(at + 4, 0x9e5d5157, true);
    v.setUint32(at + 8, 0x2000, true);
    v.setUint32(at + 12, base + b * 256, true);
    v.setUint32(at + 16, 256, true);
    v.setUint32(at + 20, b, true);
    v.setUint32(at + 24, n, true);
    v.setUint32(at + 28, family, true);
    out.set(app.subarray(b * 256, b * 256 + 256), at + 32);
    v.setUint32(at + 508, 0x0ab16f30, true);
  }
  return out;
}

/**
 * A legacy DFU zip. `kind` "bootloader" is what xtask otafix-pack writes for the OTAFIX updater:
 * manifest key "bootloader" and the nRF52840 unlock revision 52840.
 */
export function dfuZip(
  bin: Uint8Array,
  sdReq: number[] = [0xb6],
  kind: "application" | "bootloader" = "application",
): Uint8Array {
  const rev = kind === "bootloader" ? 52840 : 0xffff;
  const manifest = JSON.stringify({
    manifest: {
      [kind]: {
        bin_file: "m.bin",
        dat_file: "m.dat",
        init_packet_data: {
          application_version: 0xffff_ffff,
          device_revision: rev,
          device_type: 0x52,
          firmware_crc16: crc16(bin),
          softdevice_req: sdReq,
        },
      },
      dfu_version: 0.5,
    },
  });
  return zipSync({
    "manifest.json": strToU8(manifest),
    "m.bin": bin,
    "m.dat": makeInitPacket({ bin, sdReq, deviceRev: rev }),
  });
}

// ---- ports -----------------------------------------------------------------------------------

export class DevPort extends FakePort {
  onBytes: (b: Uint8Array) => void = () => undefined;
  onClosed: (lastBaud: number | undefined) => void = () => undefined;

  override async open(o: SerialOptions): Promise<void> {
    await super.open(o);
    this.writable = new WritableStream<Uint8Array>({
      write: (chunk) => {
        this.onBytes(chunk.slice());
      },
    });
  }

  override async close(): Promise<void> {
    const baud = this.openCalls.at(-1)?.baudRate;
    await super.close();
    this.onClosed(baud);
  }

  /** Bytes from the device (a fresh copy: the host may zero what it reads). */
  send(b: Uint8Array): void {
    if (!this.opened) return;
    try {
      this.push(b.slice());
    } catch {
      // the host already cancelled the stream
    }
  }

  attach(granted: boolean): void {
    if (granted) this.owner.granted.add(this);
    this.replug();
  }
}

// ---- the board -------------------------------------------------------------------------------

export const DEVICE_HEX = "0123456789ABCDEF";
const DEVICE_ID = Uint8Array.from(Buffer.from(DEVICE_HEX, "hex"));

/** "serial": the bootloader's serial-only DFU mode (CDC, no drive), as an Arduino-core app's touch gives. */
export type Personality = "app" | "boot" | "serial" | "maint" | "off";

export interface BoardOptions {
  appVid?: number;
  appPid?: number;
  bootVid: number;
  bootPid: number;
  /** Whether the app port was granted on an earlier visit. */
  appGranted?: boolean;
  bootGranted?: boolean;
  maintGranted?: boolean;
  start?: Personality;
  /** The serial-only bootloader's PID (VID 239a); default 0x002a. */
  serialOnlyPid?: number;
  /** Where the 1200-baud touch sends the app: "boot" (EmberMesh) or "serial" (Arduino core). */
  touchTo?: "boot" | "serial";
  serialGranted?: boolean;
}

export class FakeBoard {
  readonly serial = new FakeSerial();
  readonly appPort: DevPort;
  readonly bootPort: DevPort;
  readonly serialOnlyPort: DevPort;
  readonly maintPort: DevPort;
  now: Personality = "off";
  appArea: Uint8Array;
  readonly regions = new Map<number, Uint8Array>();
  readonly regionBase = new Map<number, number>();
  maintBin: Uint8Array;

  // what happened
  touches = 0;
  /** Each completed DFU, with the START mode (2 bootloader, 4 application) and sizes. */
  dfus: { bin: Uint8Array; dat: Uint8Array; mode: number; sizes: number[] }[] = [];
  requests: { cmd: number; region?: number; offset?: number; len?: number }[] = [];

  // behaviour
  wdtMs = 0;
  writeDisabled = false;
  /** WRITE_SECTOR requests whose reply is lost (the write itself happens). */
  dropWriteReplies = 0;
  /** WRITE_SECTOR requests that are lost entirely (nothing written, no reply). */
  loseWrites = 0;
  /** The DFU goes silent after this many data packets. */
  dfuSilentAfterData: number | null = null;
  /**
   * Called at each step that changes the flash: a DFU's START, its third data packet and its STOP,
   * and each WRITE_SECTOR. "cut": the step itself is done, but the host hears nothing more of it.
   */
  onStep: (step: string) => "cut" | undefined = () => undefined;
  /** maint takes and answers nothing (after a "cut" WRITE_SECTOR, until this is cleared). */
  maintSilent = false;
  /** The maint board name and protocol reported by INFO. */
  maintBoard = "rak3401";
  protocol = 1;
  deviceId = DEVICE_ID;
  /** A power cycle clears the watchdog (and with it the write-disabled flag). */
  powerCycleClears = true;
  /** maint ignores TO_BOOTLOADER (the board must be double-tapped). */
  ignoreToBootloader = false;

  // DFU receiver state
  #expected = 1;
  #image: Uint8Array[] = [];
  #dat: Uint8Array = new Uint8Array(0);
  #start: number[] = [0, 0, 0, 0];
  #dataPackets = 0;
  #silent = false;

  constructor(
    readonly board: BoardInfo,
    o: BoardOptions,
  ) {
    this.appPort = new DevPort(o.appVid ?? 0x2fe3, o.appPid ?? 0x0006, this.serial);
    this.bootPort = new DevPort(o.bootVid, o.bootPid, this.serial);
    this.maintPort = new DevPort(0x2fe3, 0x0008, this.serial);
    this.serialOnlyPort = new DevPort(0x239a, o.serialOnlyPid ?? 0x002a, this.serial);
    if (o.serialGranted === true) this.serial.granted.add(this.serialOnlyPort);
    const touchTo = o.touchTo ?? "boot";
    if (o.appGranted ?? true) this.serial.granted.add(this.appPort);
    if (o.bootGranted === true) this.serial.granted.add(this.bootPort);
    if (o.maintGranted === true) this.serial.granted.add(this.maintPort);
    this.appArea = new Uint8Array(board.app.len).fill(0xff);
    this.appArea.set(emImage(board.app.addr, 50_000, 13, APP_TEXT));
    for (const f of board.backupFiles) {
      const code =
        f.name === "bond.bin" ? 1 : f.name === "lfs.bin" ? 2 : f.name === "ext.bin" ? 3 : 0;
      if (code === 0) continue;
      const r = new Uint8Array(f.size).fill(0xff);
      for (let i = 0; i < Math.min(f.size, 9000); i++) r[i] = (i * 31 + code) & 0xff;
      this.regions.set(code, r);
      this.regionBase.set(code, f.addr);
    }
    this.maintBin = emImage(board.app.addr, 30_000, 5, MAINT_TEXT);
    this.appPort.onClosed = (baud) => {
      if (baud === 1200 && this.now === "app") {
        this.touches++;
        setTimeout(() => {
          this.become(touchTo);
        }, 1);
      }
    };
    this.bootPort.onBytes = (b) => {
      this.#dfuBytes(b);
    };
    this.maintPort.onBytes = (b) => {
      this.#maintBytes(b);
    };
    this.become(o.start ?? "app");
  }

  #port(p: Personality): DevPort | null {
    return p === "app"
      ? this.appPort
      : p === "boot"
        ? this.bootPort
        : p === "serial"
          ? this.serialOnlyPort
          : p === "maint"
            ? this.maintPort
            : null;
  }

  /** Re-enumerate as another personality. */
  become(p: Personality): void {
    const old = this.#port(this.now);
    if (old && this.serial.attached.has(old)) old.unplug();
    this.now = p;
    if (p === "boot") {
      this.#expected = 1;
      this.#image = [];
      this.#dataPackets = 0;
      this.#silent = false;
    }
    this.#port(p)?.attach(false);
  }

  /** The app area's image as the maint image (what the board runs after the maint DFU). */
  runsMaint(): boolean {
    return Buffer.compare(this.maintBin, this.appArea.subarray(0, this.maintBin.length)) === 0;
  }

  /** A double-tap of reset: the bootloader. */
  doubleTap(): void {
    this.become("boot");
  }

  /** One press of reset: the app starts again (it is valid). */
  resetOnce(): void {
    this.become(this.runsMaint() ? "maint" : "app");
  }

  /** Unplug and plug back: the app area runs (maint if it holds maint), watchdog gone. */
  powerCycle(): void {
    if (this.powerCycleClears) {
      this.wdtMs = 0;
      this.writeDisabled = false;
    }
    this.become(this.runsMaint() ? "maint" : "app");
  }

  // ---- bootloader -----------------------------------------------------------------------------

  #dfuBytes(data: Uint8Array): void {
    if (this.#silent) return;
    if (data[0] !== 0xc0 || data[data.length - 1] !== 0xc0) return;
    const dec = slipDecode(data.subarray(1, data.length - 1));
    if (dec === null || dec.length < 6) return;
    if (
      crc16(dec.subarray(0, dec.length - 2)) !==
      (dec[dec.length - 2] ?? 0) + ((dec[dec.length - 1] ?? 0) << 8)
    ) {
      return;
    }
    const seq = (dec[0] ?? 0) & 7;
    const payload = dec.subarray(4, dec.length - 2);
    const op = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(
      0,
      true,
    );
    let stop = false;
    if (seq === this.#expected) {
      this.#expected = (this.#expected + 1) % 8;
      if (op === 3) {
        const pv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        this.#start = [4, 8, 12, 16].map((o) => pv.getUint32(o, true));
        if (this.onStep("dfu start") === "cut") {
          this.#silent = true;
          return;
        }
      }
      if (op === 1) this.#dat = payload.slice(4, payload.length - 2);
      if (op === 4) {
        this.#dataPackets++;
        if (this.#dataPackets === 3 && this.onStep("dfu data") === "cut") {
          this.dfuSilentAfterData = 2;
        }
        if (this.dfuSilentAfterData !== null && this.#dataPackets > this.dfuSilentAfterData) {
          // The image is half written, over the erased pages of all of it.
          const size = this.#start[3] ?? 0;
          if (this.#start[0] === 4) putImage(this.appArea, new Uint8Array(size), 0);
          this.appArea.set(Buffer.concat(this.#image).subarray(0, size));
          this.#silent = true;
          return;
        }
        this.#image.push(payload.slice(4));
      }
      if (op === 5) stop = true;
    }
    if (stop && this.onStep("dfu stop") === "cut") this.#silent = true;
    const b0 = this.#expected << 3;
    if (!this.#silent) {
      this.bootPort.send(
        Uint8Array.of(0xc0, ...slipEncode(Uint8Array.of(b0, 0, 0, -b0 & 0xff)), 0xc0),
      );
    }
    if (stop) {
      const bin = new Uint8Array(Buffer.concat(this.#image));
      const [mode = 0, ...sizes] = this.#start;
      this.dfus.push({ bin, dat: this.#dat, mode, sizes });
      putImage(this.appArea, bin);
      setTimeout(() => {
        this.become(this.runsMaint() ? "maint" : "app");
      }, 1);
    }
  }

  // ---- maint ----------------------------------------------------------------------------------

  info(): Uint8Array {
    const regions = [...this.regions.entries()].map(([code, r]) => ({
      code,
      base: this.regionBase.get(code) ?? 0,
      len: r.length,
    }));
    return infoPayload({
      protocol: this.protocol,
      flags: (this.wdtMs > 0 ? 1 : 0) | (this.writeDisabled ? 2 : 0),
      deviceId: this.deviceId,
      wdtMs: this.wdtMs,
      regions,
      board: this.maintBoard,
    });
  }

  #maintBytes(frame: Uint8Array): void {
    const req = parseReq(frame);
    if (req === null || this.maintSilent) return;
    const p = req.payload;
    const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
    const reply = (status: number, payload: Uint8Array = new Uint8Array(0)): void => {
      this.maintPort.send(respFrame(status, req.seq, payload));
    };
    switch (req.cmd) {
      case 1:
        this.requests.push({ cmd: 1 });
        reply(0, this.info());
        return;
      case 2: {
        const region = p[0] ?? 0;
        const offset = v.getUint32(1, true);
        const len = v.getUint16(5, true);
        this.requests.push({ cmd: 2, region, offset, len });
        const r = this.regions.get(region);
        if (!r) {
          reply(3);
          return;
        }
        if (offset + len > r.length) {
          reply(4);
          return;
        }
        reply(0, r.slice(offset, offset + len));
        return;
      }
      case 3: {
        const region = p[0] ?? 0;
        const offset = v.getUint32(1, true);
        this.requests.push({ cmd: 3, region, offset, len: p.length - 5 });
        if (this.loseWrites > 0) {
          this.loseWrites--;
          return;
        }
        if (this.writeDisabled) {
          reply(7);
          return;
        }
        const r = this.regions.get(region);
        if (!r) {
          reply(3);
          return;
        }
        if (offset % 4096 !== 0) {
          reply(5);
          return;
        }
        r.set(p.subarray(5), offset);
        if (this.onStep("write") === "cut") {
          this.maintSilent = true;
          return;
        }
        if (this.dropWriteReplies > 0) {
          this.dropWriteReplies--;
          return;
        }
        reply(0);
        return;
      }
      case 4: {
        const region = p[0] ?? 0;
        const offset = v.getUint32(1, true);
        const len = v.getUint32(5, true);
        this.requests.push({ cmd: 4, region, offset, len });
        const r = this.regions.get(region);
        if (!r) {
          reply(3);
          return;
        }
        reply(0, sha(r.subarray(offset, offset + len)));
        return;
      }
      case 5:
        this.requests.push({ cmd: 5 });
        if (this.ignoreToBootloader) return;
        reply(0);
        setTimeout(() => {
          this.become("boot");
        }, 1);
        return;
      default:
        reply(1);
    }
  }

  // ---- user ---------------------------------------------------------------------------------

  infoText = "UF2 Bootloader 0.9.2 lib/nrfx (v2.0.0)\nModel: RAK4631\nBoard-ID: RAK4631-R\n";
  picks: { purpose: string; got: Personality | null }[] = [];
  drives = 0;
  instructions: string[] = [];
  confirms: string[] = [];
  /** Each confirm's button labels: [no, yes] (undefined: the dialog's defaults). */
  confirmButtons: [string | undefined, string | undefined][] = [];
  confirmAnswer = true;
  /** What the user does when instructed (by title substring). */
  onInstruct: (title: string) => void = (title) => {
    if (title.includes("bootloader")) this.doubleTap();
    if (title.includes("Power-cycle")) this.powerCycle();
  };
  /** Each question about which data to go on with, in order. */
  dataAsks: Parameters<UserPort["chooseData"]>[0][] = [];
  /** The answers to them (null: cancel). One more question than answers fails the test. */
  dataAnswers: (DataChoice | null)[] = [];
  /** The user cancels the next pick. */
  cancelPick = false;

  readonly ui: UserPort = {
    pickPort: (r) => {
      const cur = this.#port(this.now);
      const ok =
        cur !== null && this.serial.attached.has(cur) && matchesFilters(asPort(cur), r.filters);
      this.picks.push({ purpose: r.purpose, got: ok ? this.now : null });
      if (this.cancelPick || !ok) {
        return Promise.reject(new DOMException("No port selected by the user.", "NotFoundError"));
      }
      this.serial.granted.add(cur);
      return Promise.resolve(asPort(cur));
    },
    pickDrive: () => {
      this.drives++;
      if (this.now !== "boot") return Promise.reject(new Error("no drive"));
      return Promise.resolve({
        infoUf2: this.infoText,
        currentUf2: currentUf2(this.appArea, this.board.app.addr),
      });
    },
    instruct: (r) => {
      this.instructions.push(r.title);
      this.onInstruct(r.title);
      return Promise.resolve();
    },
    confirm: (r) => {
      this.confirms.push(r.title);
      this.confirmButtons.push([r.cancel, r.action]);
      return Promise.resolve(this.confirmAnswer);
    },
    chooseData: (r) => {
      this.dataAsks.push(r);
      const a = this.dataAnswers.shift();
      return a === undefined
        ? Promise.reject(new Error(`no question about the data expected: ${r.title}`))
        : Promise.resolve(a);
    },
  };

  ctx(signal: AbortSignal = new AbortController().signal): {
    ctx: RunCtx;
    logs: { level: string; text: string }[];
    progress: { step: string; done: number; total: number }[];
  } {
    const logs: { level: string; text: string }[] = [];
    const progress: { step: string; done: number; total: number }[] = [];
    return {
      ctx: {
        signal,
        progress: (p) => progress.push(p),
        log: (level, text) => logs.push({ level, text }),
        ui: this.ui,
      },
      logs,
      progress,
    };
  }
}
