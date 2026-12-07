// navigator.usb for exactly one debug probe, chosen by its USB serial number (the nRF54L15's
// on-board CMSIS-DAP probe), on top of node-usb's WebUSB (the `usb` package).
//
// Only devices whose serialNumber equals the given serial are ever listed, returned or opened.
// node-usb (nusb) reads the serial from sysfs on Linux, so listing opens nothing; the device
// handed to the driver is the only one that is ever opened. Permissions behave as in Chrome:
// `getDevices()` lists only granted devices, and `requestDevice()` (the chooser) grants one.
// Each run starts with no grants (a first visit).
import { WebUSB } from "usb";

class NotFoundError extends Error {
  name = "NotFoundError";
}

const matches = (d, filters) =>
  filters.some(
    (f) =>
      (f.vendorId === undefined || f.vendorId === d.vendorId) &&
      (f.productId === undefined || f.productId === d.productId),
  );

export class ProbeUsb extends EventTarget {
  /** Log of picker and grant events: {t, event, usb}. */
  events = [];
  #serial;
  #log;
  #inner = new WebUSB({ allowAllDevices: true });
  /** vendorId:productId:serial keys granted by requestDevice. */
  #grants = new Set();

  constructor(serial, { log }) {
    super();
    if (!/^[A-Za-z0-9]+$/.test(serial)) throw new Error(`bench: bad probe serial ${serial}`);
    this.#serial = serial;
    this.#log = log;
  }

  /** The connected device(s) with this serial; nothing else is looked at beyond its serial. */
  async #ours() {
    const all = await this.#inner.getDevices();
    const ours = all.filter((d) => {
      try {
        return d.serialNumber === this.#serial;
      } catch {
        return false;
      }
    });
    if (ours.length > 1) throw new Error(`bench: ${ours.length} USB devices carry serial ${this.#serial}`);
    return ours;
  }

  #key(d) {
    return `${d.vendorId.toString(16).padStart(4, "0")}:${d.productId.toString(16).padStart(4, "0")}:${this.#serial}`;
  }

  async getDevices() {
    return (await this.#ours()).filter((d) => this.#grants.has(this.#key(d)));
  }

  async requestDevice({ filters }) {
    const hit = (await this.#ours()).filter((d) => matches(d, filters));
    const d = hit[0];
    if (d === undefined) {
      this.#log(`usb chooser: no device with serial ${this.#serial} matches the filters`);
      throw new NotFoundError("Failed to execute 'requestDevice' on 'USB': No device selected.");
    }
    const key = this.#key(d);
    this.#grants.add(key);
    this.events.push({ t: Date.now(), event: "grant", usb: key });
    this.#log(`usb chooser: ${key} (${d.productName ?? "?"}) granted`);
    return d;
  }

  dispose() {}
}

/** Install `navigator.usb` for the probe with this USB serial. */
export function installProbeUsb(serial, o) {
  const usb = new ProbeUsb(serial, o);
  Object.defineProperty(globalThis.navigator, "usb", { value: usb, configurable: true });
  return usb;
}
