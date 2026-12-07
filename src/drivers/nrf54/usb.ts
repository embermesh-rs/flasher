// CMSIS-DAP v2 (vendor bulk) over WebUSB, as a DAPjs `Transport` (FLASHER-RESEARCH.md, "Spike:
// nRF54L15 over WebUSB").
//
// Why not DAPjs's own WebUSB transport:
// - it always calls selectConfiguration(), which fails (EBUSY under node-usb) on a device that is
//   already configured; Chrome skips the call itself when the configuration is active, and so do we;
// - it has a fixed 64-byte packet size; here the packet size is read from DAP_Info and decoded
//   little-endian (DAPjs's dapInfo() decodes a 2-byte answer big-endian);
// - it can return a DataView into a larger buffer, which DAPjs then slices from offset 0; here every
//   answer is copied into its own ArrayBuffer.
//
// The probe on the XIAO nRF54L15 (Seeed, 2886:0066): interface 1 is the CMSIS-DAP v2 interface
// (class 0xFF, bulk EP 0x03 OUT / 0x84 IN, 64-byte packets); interface 0 is HID (v1) and 2-3 are
// CDC. Payload bytes are never logged here.

/** The probe on the XIAO nRF54L15. Source: FLASHER-RESEARCH.md spike; nrf54-common.sh probe pin. */
export const XIAO_NRF54_PROBE: USBDeviceFilter = { vendorId: 0x2886, productId: 0x0066 };

const VENDOR_CLASS = 0xff;
const DAP_INFO = 0x00;
const INFO_PACKET_COUNT = 0xfe;
const INFO_PACKET_SIZE = 0xff;
const MIN_PACKET = 16;
const MAX_PACKET = 4096;

/** The parts of a USBConfiguration the transport looks at. */
export interface UsbConfigLike {
  readonly interfaces: readonly {
    readonly interfaceNumber: number;
    readonly alternates: readonly {
      readonly interfaceClass: number;
      readonly endpoints: readonly {
        readonly endpointNumber: number;
        readonly direction: USBDirection;
        readonly type: USBEndpointType;
      }[];
    }[];
  }[];
}

/** The slice of WebUSB's USBDevice the transport uses (what tests fake). */
export interface UsbDeviceLike {
  readonly vendorId: number;
  readonly productId: number;
  readonly opened: boolean;
  readonly configuration: UsbConfigLike | null;
  open(): Promise<void>;
  close(): Promise<void>;
  selectConfiguration(configurationValue: number): Promise<void>;
  claimInterface(interfaceNumber: number): Promise<void>;
  releaseInterface(interfaceNumber: number): Promise<void>;
  transferOut(
    endpointNumber: number,
    data: BufferSource,
  ): Promise<{ readonly status: USBTransferStatus; readonly bytesWritten: number }>;
  transferIn(
    endpointNumber: number,
    length: number,
  ): Promise<{ readonly status: USBTransferStatus; readonly data?: DataView }>;
}

export interface DapInterface {
  interfaceNumber: number;
  epOut: number;
  epIn: number;
}

/** Thrown for anything wrong with the probe itself (not the target). `code` is the DeviceError code. */
export class ProbeError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProbeError";
    this.code = code;
  }
}

/** The CMSIS-DAP v2 interface of a configuration: class 0xFF with a bulk IN and a bulk OUT endpoint. */
export function findDapInterface(config: UsbConfigLike): DapInterface | null {
  for (const iface of config.interfaces) {
    for (const alt of iface.alternates) {
      if (alt.interfaceClass !== VENDOR_CLASS) continue;
      const out = alt.endpoints.find((e) => e.direction === "out" && e.type === "bulk");
      const inp = alt.endpoints.find((e) => e.direction === "in" && e.type === "bulk");
      if (out && inp) {
        return {
          interfaceNumber: iface.interfaceNumber,
          epOut: out.endpointNumber,
          epIn: inp.endpointNumber,
        };
      }
    }
  }
  return null;
}

/** A copy of `v` in its own ArrayBuffer (offset 0, exact length). */
function ownView(v: DataView): DataView {
  const b = new Uint8Array(v.byteLength);
  b.set(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  return new DataView(b.buffer);
}

function asBytes(data: BufferSource): Uint8Array {
  return ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data);
}

/**
 * A DAPjs Transport over the CMSIS-DAP v2 bulk endpoints. `open()` is idempotent (DAPjs's connect()
 * calls it again); `packetSize` is valid after `open()`.
 */
export class DapUsbTransport {
  packetSize = 64;
  packetCount = 1;
  #iface: DapInterface | null = null;

  constructor(readonly device: UsbDeviceLike) {}

  async open(): Promise<void> {
    if (this.#iface) return;
    const d = this.device;
    if (!d.opened) await d.open();
    // Only select a configuration when none is active: selecting the active one again fails on
    // some stacks (EBUSY under node-usb) and is skipped by Chrome anyway.
    if (d.configuration === null) await d.selectConfiguration(1);
    const config = d.configuration;
    if (config === null)
      throw new ProbeError("NRF54_NO_DAP", "The probe has no USB configuration.");
    const iface = findDapInterface(config);
    if (iface === null) {
      throw new ProbeError(
        "NRF54_NO_DAP",
        "The probe has no CMSIS-DAP v2 interface (update the XIAO's probe firmware?).",
      );
    }
    await d.claimInterface(iface.interfaceNumber);
    this.#iface = iface;
    try {
      this.packetSize = await this.#infoNumber(INFO_PACKET_SIZE, 2);
      this.packetCount = await this.#infoNumber(INFO_PACKET_COUNT, 1);
    } catch (e) {
      await this.close().catch(() => undefined);
      throw e;
    }
    if (this.packetSize < MIN_PACKET || this.packetSize > MAX_PACKET) {
      const n = this.packetSize;
      await this.close().catch(() => undefined);
      throw new ProbeError("NRF54_NO_DAP", `The probe reports a DAP packet size of ${String(n)}.`);
    }
  }

  /** DAP_Info for a numeric item, decoded little-endian (CMSIS-DAP: "Byte" or "Short", LE). */
  async #infoNumber(id: number, width: 1 | 2): Promise<number> {
    await this.write(new Uint8Array([DAP_INFO, id]));
    const r = await this.read();
    if (r.byteLength < 2 || r.getUint8(0) !== DAP_INFO) {
      throw new ProbeError("NRF54_NO_DAP", "The probe did not answer DAP_Info.");
    }
    const len = r.getUint8(1);
    if (len !== width || r.byteLength < 2 + len) {
      throw new ProbeError(
        "NRF54_NO_DAP",
        `DAP_Info 0x${id.toString(16)}: unexpected length ${String(len)}.`,
      );
    }
    return width === 1 ? r.getUint8(2) : r.getUint16(2, true);
  }

  async close(): Promise<void> {
    const iface = this.#iface;
    this.#iface = null;
    try {
      if (iface && this.device.opened) await this.device.releaseInterface(iface.interfaceNumber);
    } finally {
      if (this.device.opened) await this.device.close();
    }
  }

  async read(): Promise<DataView> {
    const iface = this.#need();
    const r = await this.device.transferIn(iface.epIn, this.packetSize);
    if (r.status !== "ok" || r.data === undefined) {
      throw new ProbeError("NRF54_USB", `USB read from the probe: ${r.status}.`);
    }
    return ownView(r.data);
  }

  async write(data: BufferSource): Promise<void> {
    const iface = this.#need();
    const bytes = asBytes(data);
    if (bytes.length > this.packetSize) {
      throw new ProbeError(
        "NRF54_USB",
        `A DAP command of ${String(bytes.length)} bytes exceeds the packet size ${String(this.packetSize)}.`,
      );
    }
    const copy = bytes.slice();
    const r = await this.device.transferOut(iface.epOut, copy);
    if (r.status !== "ok" || r.bytesWritten !== copy.length) {
      throw new ProbeError("NRF54_USB", `USB write to the probe: ${r.status}.`);
    }
  }

  #need(): DapInterface {
    if (this.#iface === null) throw new ProbeError("NRF54_USB", "The probe is not open.");
    return this.#iface;
  }
}

/** True if `d` matches one of `filters` by vendor and product id. */
export function matchesUsb(
  d: { vendorId: number; productId: number },
  filters: USBDeviceFilter[],
): boolean {
  return filters.some(
    (f) =>
      (f.vendorId === undefined || f.vendorId === d.vendorId) &&
      (f.productId === undefined || f.productId === d.productId),
  );
}
