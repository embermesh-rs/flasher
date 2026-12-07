// Driver factory: the one place that knows which chip gets which driver.
import type { BoardInfo } from "../wasm/types";
import { Esp32s3, type Esp32s3Options, type EspEm } from "./esp32s3";
import type { DeviceDriver } from "./types";

/** The board has no usable driver in this build. The message is meant to be shown as is. */
export class DriverUnavailableError extends Error {
  code = "E_DRIVER_UNAVAILABLE" as const;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DriverUnavailableError";
  }
}

export const NRF52_COMING = "nRF52 support is coming. This board cannot be connected yet.";

/** What `./nrf52/driver` exports: `new Nrf52(board, em, opts)`. */
export type Nrf52Constructor = new (board: BoardInfo, em: EspEm, opts: object) => DeviceDriver;

export interface DriverDeps {
  /** The em-web functions the drivers use. */
  em: EspEm;
  esp?: Esp32s3Options;
  /** Options handed to the nRF52 driver's constructor. */
  nrf?: object;
  /** Loads the nRF52 driver module. Defaults to `./nrf52/driver` when that file exists. */
  loadNrf52?: () => Promise<unknown>;
}

// `import.meta.glob` is empty when the file is absent, so the build works before the nRF52
// driver exists and picks it up (as its own lazy chunk) as soon as `driver.ts` is added.
const nrf52Modules = import.meta.glob<unknown>("./nrf52/driver.ts");

function defaultLoadNrf52(): Promise<unknown> {
  const load = nrf52Modules["./nrf52/driver.ts"];
  if (load === undefined) return Promise.reject(new Error("no nRF52 driver in this build"));
  return load();
}

/** Narrow a loaded module to its `Nrf52` class. The check is the only claim: it is a function. */
function nrf52Class(mod: unknown): Nrf52Constructor | null {
  if (typeof mod !== "object" || mod === null || !("Nrf52" in mod)) return null;
  const ctor: unknown = mod.Nrf52;
  return isConstructor(ctor) ? ctor : null;
}

function isConstructor(x: unknown): x is Nrf52Constructor {
  return typeof x === "function";
}

/**
 * Make the driver for a board. Nothing is opened yet: the first `identify` asks for the port.
 * nRF52840 without a driver module (or one that does not load or build) is a
 * `DriverUnavailableError` saying support is coming; nRF54L15 is never offered (see policy).
 */
export async function createDriver(board: BoardInfo, deps: DriverDeps): Promise<DeviceDriver> {
  switch (board.chip) {
    case "ESP32-S3":
      return new Esp32s3(board, deps.em, deps.esp ?? {});
    case "nRF52840": {
      let ctor: Nrf52Constructor | null;
      try {
        ctor = nrf52Class(await (deps.loadNrf52 ?? defaultLoadNrf52)());
      } catch (e) {
        throw new DriverUnavailableError(NRF52_COMING, { cause: e });
      }
      if (ctor === null) throw new DriverUnavailableError(NRF52_COMING);
      try {
        return new ctor(board, deps.em, deps.nrf ?? {});
      } catch (e) {
        throw new DriverUnavailableError(NRF52_COMING, { cause: e });
      }
    }
    case "nRF54L15":
      throw new DriverUnavailableError(`${board.name} is not supported by this site.`);
  }
}
