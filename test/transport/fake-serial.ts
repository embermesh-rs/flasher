// A fake navigator.serial for tests. No hardware.
import type { RunCtx } from "../../src/drivers/types";
import type { SerialLike } from "../../src/transport/serial";

export class FakePort extends EventTarget {
  opened = false;
  openCalls: SerialOptions[] = [];
  closeCalls = 0;
  openError: Error | null = null;
  /** The next this-many opens fail with `busyError` (a port still held after re-enumeration). */
  busyOpens = 0;
  busyError: Error = new DOMException("Failed to open serial port.", "NetworkError");
  closeError: Error | null = null;
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;
  written: Uint8Array[] = [];
  serialNumber: string | undefined;
  /** The device stops taking data: every write (and so the writer's abort) never settles. */
  stallWrites = false;
  /** close() never settles (the OS waits for output that cannot drain). */
  closeHangs = false;
  #rc: ReadableStreamDefaultController<Uint8Array> | null = null;

  constructor(
    readonly vid: number,
    readonly pid: number,
    readonly owner: FakeSerial,
  ) {
    super();
  }

  getInfo(): { usbVendorId: number; usbProductId: number; serialNumber?: string } {
    return this.serialNumber === undefined
      ? { usbVendorId: this.vid, usbProductId: this.pid }
      : { usbVendorId: this.vid, usbProductId: this.pid, serialNumber: this.serialNumber };
  }

  open(o: SerialOptions): Promise<void> {
    this.openCalls.push(o);
    if (this.busyOpens > 0) {
      this.busyOpens--;
      return Promise.reject(this.busyError);
    }
    if (this.openError) return Promise.reject(this.openError);
    this.opened = true;
    this.readable = new ReadableStream<Uint8Array>({
      start: (c) => {
        this.#rc = c;
      },
    });
    this.writable = new WritableStream<Uint8Array>({
      write: (chunk) => {
        if (this.stallWrites) return new Promise<void>(() => undefined);
        this.written.push(chunk);
        return undefined;
      },
    });
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.closeCalls++;
    if (this.closeError) return Promise.reject(this.closeError);
    if (this.closeHangs) return new Promise<void>(() => undefined);
    this.opened = false;
    this.readable = null;
    this.writable = null;
    return Promise.resolve();
  }

  push(b: Uint8Array): void {
    this.#rc?.enqueue(b);
  }

  /** The device falls off the bus: the stream errors, "disconnect" fires, getPorts drops it. */
  unplug(): void {
    this.owner.attached.delete(this);
    this.#rc?.error(new DOMException("The device has been lost.", "NetworkError"));
    this.dispatchEvent(new Event("disconnect"));
    this.owner.dispatchEvent(withTarget(new Event("disconnect"), this));
  }

  replug(): void {
    this.owner.attached.add(this);
    this.dispatchEvent(new Event("connect"));
    this.owner.dispatchEvent(withTarget(new Event("connect"), this));
  }
}

/** Events bubble port -> navigator.serial in Chrome; node has no tree, so fix the target by hand. */
function withTarget(ev: Event, target: EventTarget): Event {
  Object.defineProperty(ev, "target", { value: target });
  return ev;
}

export class FakeSerial extends EventTarget {
  attached = new Set<FakePort>();
  granted = new Set<FakePort>();
  requestCalls: SerialPortRequestOptions[] = [];

  /** A device on the bus; granted unless said otherwise. */
  add(vid: number, pid: number, granted = true): FakePort {
    const p = new FakePort(vid, pid, this);
    this.attached.add(p);
    if (granted) this.granted.add(p);
    return p;
  }

  getPorts(): Promise<FakePort[]> {
    return Promise.resolve([...this.granted].filter((p) => this.attached.has(p)));
  }
}

// The fakes cover exactly the members the transport uses; these two helpers are the only casts.
export function asSerial(s: FakeSerial): SerialLike {
  return s as unknown as SerialLike;
}
export function asPort(p: FakePort): SerialPort {
  return p as unknown as SerialPort;
}

export function makeCtx(
  pick: (r: { purpose: string; filters: SerialPortFilter[] }) => Promise<SerialPort>,
  signal: AbortSignal = new AbortController().signal,
): Pick<RunCtx, "signal" | "ui"> {
  return {
    signal,
    ui: {
      pickPort: pick,
      pickDrive: () => Promise.reject(new Error("unused")),
      instruct: () => Promise.reject(new Error("unused")),
      confirm: () => Promise.reject(new Error("unused")),
      chooseData: () => Promise.reject(new Error("unused")),
    },
  };
}
