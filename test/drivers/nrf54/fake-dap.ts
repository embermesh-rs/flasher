// A fake XIAO nRF54L15: a WebUSB device with a CMSIS-DAP v2 bulk interface in front of an SWD
// target model (DP, two AHB-APs, the CTRL-AP) with RRAM, an RRAMC with CONFIG/READY/BUFSTATUS and a
// write buffer, FICR, the boot-marker words and the core's DHCSR/AIRCR.
//
// The model is strict where the driver could go wrong: RRAM writes fault unless CONFIG.WEN is set;
// buffered writes are lost unless committed; MEM-AP TAR auto-increment wraps inside a 1 KiB page (as
// ADIv5 allows), so a block that crosses a page boundary without a new TAR lands in the wrong place;
// a DAP command longer than the packet size is an error; banked AP registers are only reachable with
// the right APBANKSEL in SELECT.
import type { UsbConfigLike, UsbDeviceLike } from "../../../src/drivers/nrf54/usb";

type Endpoint = { endpointNumber: number; direction: USBDirection; type: USBEndpointType };

export const RRAM_SIZE = 0x17_d000;
export const PACKET = 64;
const RRAMC = 0x5004_b000;
const FICR_INFO = 0x00ff_c300;

const ACK_OK = 1;
const ACK_FAULT = 4;

class Fault extends Error {}

export interface ProbeLog {
  tarWrites: number[];
  /** Block transfers: start address (from TAR) and word count. */
  blocks: { dir: "r" | "w"; addr: number; count: number }[];
  /** Times auto-increment wrapped inside a 1 KiB page. */
  wraps: number;
  selectConfiguration: number;
  ctrlResets: number[];
  eraseAllStarts: number;
  sysResets: number;
  commits: number;
  dhcsrWrites: number[];
  maxCommand: number;
  /** DHCSR writes and system resets, in order ("dhcsr:<hex>" / "sysreset"). */
  debugEvents: string[];
  /** DAP_WriteABORT requests, as sent. */
  writeAborts: Uint8Array[];
  /** WAIT retries from the last DAP_TransferConfigure. */
  waitRetry: number;
}

export class FakeTarget {
  rram = new Uint8Array(RRAM_SIZE).fill(0xff);
  /** Other memory: RAM, POWER, FICR, debug registers. */
  mem = new Map<number, number>();
  locked = false;
  eraseProtect = false;
  deviceId: [number, number] = [0x89abcdef, 0x01234567]; // DEVICEID[0], DEVICEID[1]
  part = 0x0005_4b15;
  rramKb = 1524;
  ctrlApIdr = 0x3288_0000;
  /** ERASEALL outcomes per attempt (1 = ready to reset, anything else = error); default success. */
  eraseAllPlan: number[] = [];
  eraseAllBusyPolls = 2;
  /** Flip a bit in the next committed RRAM word (verify failure). */
  corruptNextCommit = false;
  /** READY reads that return busy after a commit. */
  readyBusyPolls = 2;
  /** Fail the AIRCR write as the core resets before acknowledging. */
  aircrNoAck = false;
  halted = false;
  log: ProbeLog = {
    tarWrites: [],
    blocks: [],
    wraps: 0,
    selectConfiguration: 0,
    ctrlResets: [],
    eraseAllStarts: 0,
    sysResets: 0,
    commits: 0,
    dhcsrWrites: [],
    maxCommand: 0,
    debugEvents: [],
    writeAborts: [],
    waitRetry: 0,
  };
  /** DHCSR.S_RESET_ST: set by a system reset, cleared by reading DHCSR. */
  #resetSticky = false;

  // DP/AP state
  #select = 0;
  #ctrlStat = 0;
  #csw = 0;
  #tar = 0;
  /** TAR wrapped inside its page and was not written since. */
  #wrapped = false;
  // RRAMC
  #config = 0;
  #buffer = new Map<number, number>();
  #readyBusy = 0;
  // CTRL-AP
  #eraseStatus = 0;
  #eraseBusy = 0;
  #eraseResult = 0;
  #pendingErase = false;

  // ---- memory --------------------------------------------------------------------------------

  #inRram(a: number): boolean {
    return a >= 0 && a + 4 <= RRAM_SIZE;
  }

  readMem(a: number): number {
    if (this.locked) throw new Fault("locked");
    if (this.#inRram(a)) {
      return new DataView(this.rram.buffer).getUint32(a, true);
    }
    if (a === FICR_INFO + 0x04) return this.deviceId[0];
    if (a === FICR_INFO + 0x08) return this.deviceId[1];
    if (a === FICR_INFO + 0x1c) return this.part;
    if (a === FICR_INFO + 0x2c) return this.rramKb;
    if (a === RRAMC + 0x400) {
      if (this.#readyBusy > 0) {
        this.#readyBusy--;
        return 0;
      }
      return 1;
    }
    if (a === RRAMC + 0x418) return this.#buffer.size === 0 ? 1 : 0;
    if (a === RRAMC + 0x500) return this.#config;
    if (a === 0xe000_edf0) {
      const st = this.#resetSticky ? 1 << 25 : 0;
      this.#resetSticky = false;
      return (st | (this.halted ? (1 << 17) | 1 : 0)) >>> 0;
    }
    return this.mem.get(a) ?? 0;
  }

  writeMem(a: number, v: number): void {
    if (this.locked) throw new Fault("locked");
    if (this.#inRram(a)) {
      if ((this.#config & 1) === 0) throw new Fault("RRAM write with WEN off");
      if (this.#config >> 8 === 0) this.#apply(a, v);
      else this.#buffer.set(a, v);
      return;
    }
    if (a >= 0x00ff_c000 && a < 0x00ff_e000) throw new Fault("FICR/UICR write");
    if (a === RRAMC + 0x500) {
      this.#config = v;
      if ((v & 1) === 0) this.#buffer.clear(); // uncommitted data is lost
      return;
    }
    if (a === RRAMC + 0x008) {
      if (v === 1) {
        this.log.commits++;
        for (const [addr, w] of this.#buffer) this.#apply(addr, w);
        this.#buffer.clear();
        this.#readyBusy = this.readyBusyPolls;
      }
      return;
    }
    if (a === 0xe000_edf0) {
      this.log.dhcsrWrites.push(v >>> 0);
      this.log.debugEvents.push(`dhcsr:${(v >>> 0).toString(16)}`);
      if (v >>> 16 === 0xa05f) this.halted = (v & 2) !== 0;
      return;
    }
    if (a === 0xe000_ed0c) {
      if (v >>> 0 === 0x05fa_0004) {
        this.log.sysResets++;
        this.log.debugEvents.push("sysreset");
        // A warm reset clears C_HALT (no reset vector catch is set); S_RESET_ST records it.
        this.halted = false;
        this.#resetSticky = true;
        this.mem.delete(0x2003_9fec);
        if (this.aircrNoAck) throw new Fault("no ack");
      }
      return;
    }
    this.mem.set(a, v >>> 0);
  }

  #apply(a: number, v: number): void {
    if (this.corruptNextCommit) {
      this.corruptNextCommit = false;
      v ^= 1;
    }
    new DataView(this.rram.buffer).setUint32(a, v >>> 0, true);
  }

  // ---- DP / AP -------------------------------------------------------------------------------

  dp(read: boolean, reg: number, v: number): number {
    switch (reg) {
      case 0x0:
        return read ? 0x6ba0_2477 : 0; // IDR / ABORT
      case 0x4:
        if (!read) {
          this.#ctrlStat = v & 0x5000_0000;
          return 0;
        }
        // ACKs mirror the requests.
        return (this.#ctrlStat | (this.#ctrlStat << 1)) >>> 0;
      case 0x8:
        if (!read) this.#select = v >>> 0;
        return 0;
      default:
        return 0; // RDBUFF
    }
  }

  ap(read: boolean, a32: number, v: number): number {
    const apsel = this.#select >>> 24;
    const addr = (this.#select & 0xf0) | a32;
    if (apsel === 2) return this.#ctrlAp(read, addr, v);
    if (apsel > 2) throw new Fault("no such AP");
    if (addr === 0xfc) return read ? 0x8477_0001 : 0;
    if (apsel === 1) return 0;
    switch (addr) {
      case 0x00:
        if (!read) {
          this.#csw = v >>> 0;
          return 0;
        }
        return ((this.#csw & ~0x40) | (this.locked ? 0 : 0x40)) >>> 0;
      case 0x04:
        if (!read) {
          this.#tar = v >>> 0;
          this.#wrapped = false;
          this.log.tarWrites.push(this.#tar);
        }
        return this.#tar;
      case 0x0c: {
        if ((this.#csw & 7) !== 2) throw new Fault("CSW size is not 32-bit");
        // An access at a wrapped TAR goes to the start of the same page, not the next one.
        if (this.#wrapped) this.log.wraps++;
        const r = read ? this.readMem(this.#tar) : (this.writeMem(this.#tar, v), 0);
        this.#increment();
        return r;
      }
      default:
        throw new Fault(`unmodelled MEM-AP register 0x${addr.toString(16)}`);
    }
  }

  #increment(): void {
    if ((this.#csw & 0x30) !== 0x10) return;
    const next = (this.#tar & ~0x3ff) | ((this.#tar + 4) & 0x3ff);
    if ((next & 0x3ff) === 0) this.#wrapped = true;
    this.#tar = next >>> 0;
  }

  #ctrlAp(read: boolean, addr: number, v: number): number {
    switch (addr) {
      case 0x000:
        if (!read) {
          this.log.ctrlResets.push(v);
          if (v === 0 && this.#pendingErase) {
            this.#pendingErase = false;
            this.rram.fill(0xff);
            this.locked = false;
            this.mem.clear();
          }
          if (v === 2 || v === 4) this.#eraseStatus = 0;
        }
        return 0;
      case 0x004:
        if (!read && v === 1) {
          this.log.eraseAllStarts++;
          this.#eraseBusy = this.eraseAllBusyPolls;
          this.#eraseResult = this.eraseAllPlan.shift() ?? 1;
          this.#eraseStatus = 2;
          if (this.eraseProtect) this.#eraseResult = 3;
        }
        return 0;
      case 0x008:
        if (this.#eraseStatus === 2) {
          if (this.#eraseBusy > 0) {
            this.#eraseBusy--;
          } else {
            this.#eraseStatus = this.#eraseResult;
            if (this.#eraseResult === 1) this.#pendingErase = true;
          }
        }
        return this.#eraseStatus;
      case 0x018:
        return this.eraseProtect ? 1 : 0;
      case 0x0fc:
        return this.ctrlApIdr;
      default:
        return 0;
    }
  }

  /** The MEM-AP's current TAR. */
  get tar(): number {
    return this.#tar;
  }

  get rramWriteEnabled(): boolean {
    return (this.#config & 1) !== 0;
  }
}

/** CMSIS-DAP over a fake USBDevice. Answers come back in their own buffer, like Chrome's. */
export class FakeProbe implements UsbDeviceLike {
  readonly vendorId: number;
  readonly productId: number;
  opened = false;
  configuration: UsbConfigLike | null = null;
  claimed = new Set<number>();
  lost = false;
  #answers: Uint8Array[] = [];
  readonly config: UsbConfigLike;

  constructor(
    readonly target: FakeTarget = new FakeTarget(),
    o: { vid?: number; pid?: number; configured?: boolean; packet?: number } = {},
  ) {
    this.vendorId = o.vid ?? 0x2886;
    this.productId = o.pid ?? 0x0066;
    this.packet = o.packet ?? PACKET;
    const ep = (endpointNumber: number, direction: USBDirection, type: USBEndpointType) => ({
      endpointNumber,
      direction,
      type,
    });
    const iface = (interfaceNumber: number, interfaceClass: number, endpoints: Endpoint[]) => ({
      interfaceNumber,
      alternates: [{ interfaceClass, endpoints }],
    });
    this.config = {
      interfaces: [
        iface(0, 0x03, [ep(1, "in", "interrupt"), ep(1, "out", "interrupt")]), // HID (v1)
        iface(1, 0xff, [ep(3, "out", "bulk"), ep(4, "in", "bulk")]), // CMSIS-DAP v2
        iface(2, 0x02, [ep(5, "in", "interrupt")]), // CDC control
        iface(3, 0x0a, [ep(6, "out", "bulk"), ep(6, "in", "bulk")]), // CDC data
      ],
    };
    if (o.configured ?? true) this.configuration = this.config;
  }

  readonly packet: number;

  open(): Promise<void> {
    if (this.lost) return Promise.reject(new DOMException("gone", "NotFoundError"));
    this.opened = true;
    return Promise.resolve();
  }
  close(): Promise<void> {
    this.opened = false;
    this.claimed.clear();
    return Promise.resolve();
  }
  selectConfiguration(v: number): Promise<void> {
    this.target.log.selectConfiguration++;
    if (this.configuration !== null) {
      return Promise.reject(new DOMException("busy", "InvalidStateError"));
    }
    if (v !== 1) return Promise.reject(new Error("no such configuration"));
    this.configuration = this.config;
    return Promise.resolve();
  }
  claimInterface(n: number): Promise<void> {
    this.claimed.add(n);
    return Promise.resolve();
  }
  releaseInterface(n: number): Promise<void> {
    this.claimed.delete(n);
    return Promise.resolve();
  }

  transferOut(
    ep: number,
    data: BufferSource,
  ): Promise<{ status: USBTransferStatus; bytesWritten: number }> {
    if (this.lost)
      return Promise.reject(new DOMException("The device was disconnected.", "NetworkError"));
    if (ep !== 3 || !this.claimed.has(1)) return Promise.reject(new Error("bad OUT endpoint"));
    const req = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()
      : new Uint8Array(data).slice();
    this.target.log.maxCommand = Math.max(this.target.log.maxCommand, req.length);
    if (req.length > this.packet) return Promise.reject(new Error("command longer than a packet"));
    const ans = this.#command(req);
    if (ans.length > this.packet) return Promise.reject(new Error("answer longer than a packet"));
    this.#answers.push(ans);
    return Promise.resolve({ status: "ok", bytesWritten: req.length });
  }

  transferIn(ep: number, length: number): Promise<{ status: USBTransferStatus; data?: DataView }> {
    if (this.lost)
      return Promise.reject(new DOMException("The device was disconnected.", "NetworkError"));
    if (ep !== 4) return Promise.reject(new Error("bad IN endpoint"));
    const a = this.#answers.shift();
    if (!a) return Promise.reject(new Error("read with no answer queued"));
    // Hand back a view into a larger buffer at an offset, so a reader that ignores byteOffset fails.
    const big = new Uint8Array(a.length + 16);
    big.set(a, 8);
    return Promise.resolve({
      status: "ok",
      data: new DataView(big.buffer, 8, Math.min(a.length, length)),
    });
  }

  #command(req: Uint8Array): Uint8Array {
    const cmd = req[0] ?? 0xff;
    const dv = new DataView(req.buffer, req.byteOffset, req.byteLength);
    switch (cmd) {
      case 0x00: {
        const id = req[1];
        if (id === 0xff) return new Uint8Array([0, 2, this.packet & 0xff, this.packet >> 8]);
        if (id === 0xfe) return new Uint8Array([0, 1, 2]);
        return new Uint8Array([0, 0]);
      }
      case 0x02:
        return new Uint8Array([0x02, 1]); // DAP_Connect: SWD
      case 0x08:
        this.target.log.writeAborts.push(req);
        // A well-formed DAP_WriteABORT is 6 bytes; anything else is an error status.
        return new Uint8Array([cmd, req.length === 6 ? 0 : 0xff]);
      case 0x04:
        this.target.log.waitRetry = dv.getUint16(2, true);
        return new Uint8Array([cmd, 0]);
      case 0x03:
      case 0x11:
      case 0x12:
      case 0x13:
        return new Uint8Array([cmd, 0]);
      case 0x05:
        return this.#transfer(req, dv);
      case 0x06:
        return this.#transferBlock(req, dv);
      default:
        return new Uint8Array([0xff]);
    }
  }

  #transfer(req: Uint8Array, dv: DataView): Uint8Array {
    const count = req[2] ?? 0;
    const out: number[] = [];
    let off = 3;
    let done = 0;
    let ack = ACK_OK;
    for (; done < count; done++) {
      const r = req[off] ?? 0;
      off++;
      const ap = (r & 1) !== 0;
      const read = (r & 2) !== 0;
      const reg = r & 0x0c;
      let v = 0;
      if (!read) {
        v = dv.getUint32(off, true);
        off += 4;
      }
      try {
        const res = ap ? this.target.ap(read, reg, v) : this.target.dp(read, reg, v);
        if (read) out.push(res >>> 0);
      } catch (e) {
        if (!(e instanceof Fault)) throw e;
        ack = ACK_FAULT;
        break;
      }
    }
    const ans = new Uint8Array(3 + out.length * 4);
    ans[0] = 0x05;
    ans[1] = done;
    ans[2] = ack;
    const adv = new DataView(ans.buffer);
    out.forEach((v, i) => {
      adv.setUint32(3 + i * 4, v, true);
    });
    return ans;
  }

  #transferBlock(req: Uint8Array, dv: DataView): Uint8Array {
    const count = dv.getUint16(2, true);
    const r = req[4] ?? 0;
    const ap = (r & 1) !== 0;
    const read = (r & 2) !== 0;
    const reg = r & 0x0c;
    this.target.log.blocks.push({ dir: read ? "r" : "w", addr: this.target.tar, count });
    const out: number[] = [];
    let done = 0;
    let ack = ACK_OK;
    for (; done < count; done++) {
      try {
        if (read) {
          out.push((ap ? this.target.ap(true, reg, 0) : this.target.dp(true, reg, 0)) >>> 0);
        } else {
          const v = dv.getUint32(5 + done * 4, true);
          if (ap) this.target.ap(false, reg, v);
          else this.target.dp(false, reg, v);
        }
      } catch (e) {
        if (!(e instanceof Fault)) throw e;
        ack = ACK_FAULT;
        break;
      }
    }
    const ans = new Uint8Array(4 + out.length * 4);
    ans[0] = 0x06;
    ans[1] = done & 0xff;
    ans[2] = done >> 8;
    ans[3] = ack;
    const adv = new DataView(ans.buffer);
    out.forEach((v, i) => {
      adv.setUint32(4 + i * 4, v, true);
    });
    return ans;
  }
}
