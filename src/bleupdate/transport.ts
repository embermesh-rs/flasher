// Web Bluetooth transport for the update page. The state machine sees only the `Transport`,
// `UpdateDevice` and `Link` interfaces, so tests and the demo can swap in a simulated T-Deck.
//
// Flow (design, "Flasher page"): `requestDevice({ filters: [{ services: [NUS] }],
// optionalServices: [OTA] })`, connect, `getPrimaryService(OTA)`. The OTA service is not
// advertised, which is why the chooser filters on the NUS UUID. Reading INFO is what makes the OS
// pair (the characteristic needs an authenticated link); the page cannot start bonding itself.
import { CTRL_CHAR, DATA_CHAR, INFO_CHAR, NUS_SERVICE, OTA_SERVICE, STATUS_CHAR } from "./protocol";

export type TransportErrorKind =
  /** The device has no OTA service: old firmware, or not an EmberMesh device. */
  | "no_service"
  /** The GATT link is gone. */
  | "disconnected"
  /** The browser or the page's policy refuses Bluetooth here. */
  | "blocked"
  /** Anything else the stack reported. */
  | "failed";

export class TransportError extends Error {
  constructor(
    readonly kind: TransportErrorKind,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "TransportError";
  }
}

/** One GATT connection to a T-Deck's update service. */
export interface Link {
  /** Read INFO (a long read). The first read on a fresh bond makes the OS ask for the PIN. */
  readInfo(): Promise<Uint8Array>;
  readStatus(): Promise<Uint8Array>;
  /** Start STATUS notifications. The handler gets each notification's bytes. */
  subscribe(onStatus: (bytes: Uint8Array) => void): Promise<void>;
  /** CTRL: write with response. */
  writeCtrl(bytes: Uint8Array): Promise<void>;
  /** DATA: write without response. */
  writeData(bytes: Uint8Array): Promise<void>;
  /** `fn` runs once if the link goes down (not when `close()` ends it). */
  onDisconnect(fn: () => void): void;
  /** End the link on purpose. */
  close(): void;
}

/** A device the user picked. It can be connected again without the chooser. */
export interface UpdateDevice {
  /** The advertised name. Untrusted text. */
  readonly name: string;
  connect(): Promise<Link>;
  /**
   * Whether `other` is the same physical device (a chooser hands out a new object each time).
   * Two links to one device share one GATT server, so closing one closes the other.
   */
  isSame?(other: UpdateDevice): boolean;
}

export interface Transport {
  /** Whether the Bluetooth radio is on, when the browser can tell; null when it cannot. */
  availability(): Promise<boolean | null>;
  /** The browser's chooser. Null when the user closed it. */
  request(): Promise<UpdateDevice | null>;
}

function domName(e: unknown): string {
  return e instanceof DOMException || e instanceof Error ? e.name : "";
}

function bytesOf(v: DataView): Uint8Array {
  return Uint8Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
}

class WebLink implements Link {
  #down: (() => void) | null = null;
  #closing = false;
  #listener: ((ev: Event) => void) | null = null;

  constructor(
    private readonly device: BluetoothDevice,
    private readonly info: BluetoothRemoteGATTCharacteristic,
    private readonly ctrl: BluetoothRemoteGATTCharacteristic,
    private readonly data: BluetoothRemoteGATTCharacteristic,
    private readonly status: BluetoothRemoteGATTCharacteristic,
  ) {
    device.addEventListener(
      "gattserverdisconnected",
      () => {
        if (!this.#closing) this.#down?.();
      },
      { once: true },
    );
  }

  #wrap(e: unknown, what: string): TransportError {
    if (this.device.gatt?.connected !== true) {
      return new TransportError("disconnected", `Bluetooth link lost during ${what}`, { cause: e });
    }
    return new TransportError("failed", `Bluetooth ${what} failed`, { cause: e });
  }

  async readInfo(): Promise<Uint8Array> {
    try {
      return bytesOf(await this.info.readValue());
    } catch (e) {
      throw this.#wrap(e, "read of INFO");
    }
  }

  async readStatus(): Promise<Uint8Array> {
    try {
      return bytesOf(await this.status.readValue());
    } catch (e) {
      throw this.#wrap(e, "read of STATUS");
    }
  }

  async subscribe(onStatus: (bytes: Uint8Array) => void): Promise<void> {
    const listener = (): void => {
      const value = this.status.value;
      if (value !== undefined) onStatus(bytesOf(value));
    };
    this.#listener = listener;
    this.status.addEventListener("characteristicvaluechanged", listener);
    try {
      await this.status.startNotifications();
    } catch (e) {
      throw this.#wrap(e, "subscription to STATUS");
    }
  }

  async writeCtrl(bytes: Uint8Array): Promise<void> {
    try {
      await this.ctrl.writeValueWithResponse(Uint8Array.from(bytes));
    } catch (e) {
      throw this.#wrap(e, "write to CTRL");
    }
  }

  async writeData(bytes: Uint8Array): Promise<void> {
    try {
      await this.data.writeValueWithoutResponse(Uint8Array.from(bytes));
    } catch (e) {
      throw this.#wrap(e, "write to DATA");
    }
  }

  onDisconnect(fn: () => void): void {
    this.#down = fn;
  }

  close(): void {
    this.#closing = true;
    this.#down = null;
    if (this.#listener !== null) {
      this.status.removeEventListener("characteristicvaluechanged", this.#listener);
    }
    if (this.device.gatt?.connected === true) this.device.gatt.disconnect();
  }
}

class WebDevice implements UpdateDevice {
  constructor(private readonly device: BluetoothDevice) {}

  get name(): string {
    return this.device.name ?? "";
  }

  isSame(other: UpdateDevice): boolean {
    return other instanceof WebDevice && other.device === this.device;
  }

  async connect(): Promise<Link> {
    const gatt = this.device.gatt;
    if (gatt === undefined) throw new TransportError("failed", "the device has no GATT server");
    try {
      await gatt.connect();
    } catch (e) {
      throw new TransportError("failed", "could not connect", { cause: e });
    }
    try {
      const service = await gatt.getPrimaryService(OTA_SERVICE);
      const [info, ctrl, data, status] = await Promise.all([
        service.getCharacteristic(INFO_CHAR),
        service.getCharacteristic(CTRL_CHAR),
        service.getCharacteristic(DATA_CHAR),
        service.getCharacteristic(STATUS_CHAR),
      ]);
      return new WebLink(this.device, info, ctrl, data, status);
    } catch (e) {
      if (gatt.connected) gatt.disconnect();
      // A missing service or characteristic is NotFoundError; a service the page may not use is
      // SecurityError. Either way this is not a T-Deck with Bluetooth update.
      const n = domName(e);
      if (n === "NotFoundError" || n === "SecurityError") {
        throw new TransportError("no_service", "no update service on this device", { cause: e });
      }
      throw new TransportError("failed", "could not read the update service", { cause: e });
    }
  }
}

/** The Web Bluetooth transport, or null when this browser has none. */
export function webBluetoothTransport(nav: Navigator): Transport | null {
  if (!("bluetooth" in nav)) return null;
  const bt = nav.bluetooth;
  return {
    async availability(): Promise<boolean | null> {
      try {
        return await bt.getAvailability();
      } catch {
        return null;
      }
    },
    async request(): Promise<UpdateDevice | null> {
      try {
        const device = await bt.requestDevice({
          filters: [{ services: [NUS_SERVICE] }],
          optionalServices: [OTA_SERVICE],
        });
        return new WebDevice(device);
      } catch (e) {
        const n = domName(e);
        // The user closing the chooser, or no device in range, is NotFoundError: not a failure.
        if (n === "NotFoundError") {
          const m = e instanceof Error ? e.message : "";
          if (/adapter/i.test(m)) throw new TransportError("blocked", m, { cause: e });
          return null;
        }
        if (n === "SecurityError" || n === "NotAllowedError") {
          throw new TransportError("blocked", "Bluetooth is not allowed on this page", {
            cause: e,
          });
        }
        throw new TransportError("failed", "the Bluetooth chooser failed", { cause: e });
      }
    },
  };
}
