// Driver factory: the one place that knows which chip gets which driver.
import type { Release, VerifiedImage } from "../catalog/manifest";
import type { BoardInfo } from "../wasm/types";
import { Esp32s3, type Esp32s3Options, type EspEm } from "./esp32s3";
import type { Nrf52Em, Nrf52Tools } from "./nrf52/driver";
import type { Nrf54Options } from "./nrf54/driver";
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

/** What `./nrf52/driver` exports: `new Nrf52(board, em, tools, opts)`. */
export type Nrf52Constructor = new (
  board: BoardInfo,
  em: DriverEm,
  tools: Nrf52Tools,
  opts: object,
) => DeviceDriver;

/** The em-web functions the drivers use (the em module has all of them). */
export type DriverEm = EspEm & Nrf52Em;

/**
 * The nRF52 tool images, from whichever release is loaded when the driver needs one: the
 * board's `maint-dfu` entry, fetched and checked by `Release.fetchVerified`.
 */
export function releaseTools(release: () => Release | null): Nrf52Tools {
  return {
    async maint(board: string): Promise<VerifiedImage> {
      const rel = release();
      if (rel === null) {
        throw new Error("No signed release is loaded, so the maint tool is not available.");
      }
      const entry = rel.manifest.files.find((f) => f.kind === "maint-dfu" && f.board === board);
      if (entry === undefined) {
        throw new Error(`Release ${rel.tag} has no maint tool for ${board}.`);
      }
      return rel.fetchVerified(entry);
    },
    async wipe(board: string): Promise<VerifiedImage> {
      const rel = release();
      if (rel === null) {
        throw new Error("No signed release is loaded, so the wipe tool is not available.");
      }
      const entry = rel.manifest.files.find((f) => f.kind === "wipe-dfu" && f.board === board);
      if (entry === undefined) {
        throw new Error(`Release ${rel.tag} has no wipe tool for ${board}.`);
      }
      return rel.fetchVerified(entry);
    },
  };
}

export interface DriverDeps {
  /** The em-web functions the drivers use. */
  em: DriverEm;
  /** The loaded release (it may change after connecting); the nRF52 maint tool comes from it. */
  release?: () => Release | null;
  esp?: Esp32s3Options;
  /** Options handed to the nRF52 driver's constructor. */
  nrf?: object;
  /** Options handed to the nRF54L15 driver's constructor (tests inject a fake probe). */
  nrf54?: Nrf54Options;
  /** Loads the nRF54L15 driver module (its own lazy chunk, with DAPjs). */
  loadNrf54?: () => Promise<typeof import("./nrf54/driver")>;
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
 * `DriverUnavailableError` saying support is coming. nRF54L15 loads its driver lazily; a module
 * that does not load is a `DriverUnavailableError` too.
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
        return new ctor(board, deps.em, releaseTools(deps.release ?? (() => null)), deps.nrf ?? {});
      } catch (e) {
        throw new DriverUnavailableError(NRF52_COMING, { cause: e });
      }
    }
    case "nRF54L15": {
      try {
        const mod = await (deps.loadNrf54 ?? (() => import("./nrf54/driver")))();
        return new mod.Nrf54(board, deps.nrf54 ?? {});
      } catch (e) {
        throw new DriverUnavailableError(`${board.name} could not be set up in this browser.`, {
          cause: e,
        });
      }
    }
  }
}
