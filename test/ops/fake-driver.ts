// An in-memory ESP32-S3 driver and a scripted UserPort, for the operation tests.
import { boards } from "../../src/wasm/em";
import { readEspNode } from "../../src/drivers/esp-board";
import { opsDeps } from "../../src/ops/deps";
import {
  DeviceError,
  type DeviceDriver,
  type Identity,
  type InstallImage,
  type RunCtx,
  type UserPort,
  type WriteOptions,
} from "../../src/drivers/types";
import type { BackupFileName, BoardInfo } from "../../src/wasm/types";
import { BOARD } from "./esp-image";

export const MAC = "3CDC75AABB01";

export function board(): BoardInfo {
  const b = boards().find((x) => x.name === BOARD);
  if (b === undefined) throw new Error("board missing");
  return b;
}

const defaultBoard = board;

export class FakeUi implements UserPort {
  asked: { title: string; body: string; typed?: string }[] = [];
  /** Titles (substrings) that get "no". */
  decline: string[] = [];
  pickPort(): Promise<SerialPort> {
    return Promise.reject(new Error("unused"));
  }
  pickDrive(): Promise<{ infoUf2: string; currentUf2: Uint8Array }> {
    return Promise.reject(new Error("unused"));
  }
  instruct(): Promise<void> {
    return Promise.resolve();
  }
  confirm(r: { title: string; body: string; typed?: string }): Promise<boolean> {
    this.asked.push(r);
    return Promise.resolve(!this.decline.some((t) => r.title.includes(t)));
  }
  chooseData(): Promise<never> {
    return Promise.reject(new Error("no question about the data expected"));
  }
  titles(): string[] {
    return this.asked.map((a) => a.title);
  }
}

export interface TestCtx {
  ctx: RunCtx;
  ui: FakeUi;
  ac: AbortController;
  logs: { level: string; text: string }[];
}
export function makeCtx(): TestCtx {
  const ui = new FakeUi();
  const ac = new AbortController();
  const logs: { level: string; text: string }[] = [];
  const ctx: RunCtx = {
    signal: ac.signal,
    progress: () => undefined,
    log: (level, text) => logs.push({ level, text }),
    ui,
  };
  return { ctx, ui, ac, logs };
}

export class FakeEsp implements DeviceDriver {
  readonly caps = { appReadable: true, eraseChip: true };
  flash: Uint8Array;
  mac = MAC;
  calls: string[] = [];
  /** Throw this from the next call of the named method. */
  failOn: { method: string; error: Error } | null = null;
  /** Flip a bit in what the next `read` returns (for the second-read check). */
  corruptReadNumber: number | null = null;
  reads = 0;
  /** writeData's data does not stick: its read-back check fails (as the real driver's would). */
  dropWrites = false;
  /** The options of each writeData call. */
  writeOptions: (WriteOptions | undefined)[] = [];
  installed: InstallImage[] = [];
  /** The next install stops (a pulled cable) after this many of its writes. */
  stopAfter: number | null = null;

  constructor(
    flash?: Uint8Array,
    readonly board: BoardInfo = defaultBoard(),
  ) {
    this.flash = flash ?? new Uint8Array(this.board.flashSize).fill(0xff);
  }

  #maybeFail(m: string): void {
    this.calls.push(m);
    if (this.failOn?.method === m) {
      const e = this.failOn.error;
      this.failOn = null;
      throw e;
    }
  }
  #spec(f: BackupFileName): { addr: number; size: number } {
    const s = this.board.backupFiles.find((x) => x.name === f);
    if (s === undefined) throw new Error(`no ${f}`);
    return s;
  }

  async identify(): Promise<Identity> {
    this.#maybeFail("identify");
    const em = opsDeps().em;
    const table = this.flash.slice(0x8000, 0x9000);
    const kind = em.espTableKind(this.board.name, table);
    const got =
      em.espChecks === null
        ? null
        : await readEspNode(this.board, table, em, em.espChecks, (at, len) =>
            Promise.resolve(this.flash.slice(at, at + len)),
          );
    return {
      chip: "ESP32-S3",
      board: this.board.name,
      deviceId: this.mac,
      firmware: kind.kind === "ours" ? "embermesh" : kind.kind === "blank" ? "blank" : "foreign",
      facts: [{ label: "MAC", value: this.mac }],
      source: "test",
      espNode: got?.node ?? null,
      espTable: table,
    };
  }
  read(files: BackupFileName[]): Promise<Map<BackupFileName, Uint8Array>> {
    this.#maybeFail("read");
    this.reads++;
    const out = new Map<BackupFileName, Uint8Array>();
    for (const f of files) {
      const s = this.#spec(f);
      out.set(f, this.flash.slice(s.addr, s.addr + s.size));
    }
    if (this.corruptReadNumber === this.reads) {
      const first = out.values().next().value;
      if (first) first[0] = (first[0] ?? 0) ^ 1;
    }
    return Promise.resolve(out);
  }
  writeData(
    w: { file: BackupFileName; data: Uint8Array }[],
    _ctx?: RunCtx,
    o?: WriteOptions,
  ): Promise<void> {
    this.#maybeFail("writeData");
    this.writeOptions.push(o);
    if (this.dropWrites) {
      return Promise.reject(
        new DeviceError(
          "VERIFY_FAILED",
          "interrupted",
          "Read-back does not match what was written.",
        ),
      );
    }
    for (const x of w) this.flash.set(x.data, this.#spec(x.file).addr);
    return Promise.resolve();
  }
  eraseData(files: BackupFileName[]): Promise<void> {
    this.#maybeFail("eraseData");
    for (const f of files) {
      const s = this.#spec(f);
      this.flash.fill(0xff, s.addr, s.addr + s.size);
    }
    return Promise.resolve();
  }
  install(img: InstallImage): Promise<void> {
    this.#maybeFail("install");
    this.installed.push(img);
    if (img.kind !== "esp") throw new DeviceError("BAD_IMAGE", "untouched", "not esp");
    const stop = this.stopAfter;
    this.stopAfter = null;
    for (const [i, w] of img.writes.entries()) {
      if (i === stop) {
        return Promise.reject(new DeviceError("SERIAL_LOST", "interrupted", "Install: gone."));
      }
      this.flash.set(w.data, w.addr);
    }
    if (img.blankOtadata) {
      this.flash.fill(0xff, img.blankOtadata.addr, img.blankOtadata.addr + img.blankOtadata.len);
    }
    return Promise.resolve();
  }
  eraseChip(): Promise<void> {
    this.#maybeFail("eraseChip");
    this.flash.fill(0xff);
    return Promise.resolve();
  }
  reset(): Promise<void> {
    this.#maybeFail("reset");
    return Promise.resolve();
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
  wrote(): boolean {
    return this.calls.some((c) => ["writeData", "eraseData", "install", "eraseChip"].includes(c));
  }
}
