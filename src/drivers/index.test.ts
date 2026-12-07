import { describe, expect, it } from "vitest";
import type { BoardInfo } from "../wasm/types";
import { createDriver, DriverUnavailableError, NRF52_COMING } from "./index";
import { Esp32s3, type EspEm } from "./esp32s3";

const em: EspEm = { espTableKind: () => ({ kind: "blank" }) };

function board(chip: BoardInfo["chip"], name = "test-board"): BoardInfo {
  return {
    name,
    alias: name,
    chip,
    flashSize: 8 << 20,
    app: { addr: 0, len: 1 },
    data: [],
    ext: null,
    backupFiles: [],
  };
}

describe("createDriver", () => {
  it("makes an Esp32s3 for an ESP32-S3 board without opening anything", async () => {
    const b = board("ESP32-S3");
    const d = await createDriver(b, { em });
    expect(d).toBeInstanceOf(Esp32s3);
    expect(d.board).toBe(b);
  });

  it("says nRF52 support is coming when there is no driver module", async () => {
    const err = await createDriver(board("nRF52840"), {
      em,
      loadNrf52: () => Promise.reject(new Error("missing")),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriverUnavailableError);
    expect((err as DriverUnavailableError).message).toBe(NRF52_COMING);
  });

  it("says the same when the module has no Nrf52 class", async () => {
    await expect(
      createDriver(board("nRF52840"), { em, loadNrf52: () => Promise.resolve({}) }),
    ).rejects.toThrow(NRF52_COMING);
    await expect(
      createDriver(board("nRF52840"), { em, loadNrf52: () => Promise.resolve({ Nrf52: 3 }) }),
    ).rejects.toThrow(NRF52_COMING);
  });

  it("says the same when the driver's constructor throws", async () => {
    class Broken {
      readonly ready = true;
      constructor() {
        throw new Error("not built yet");
      }
    }
    await expect(
      createDriver(board("nRF52840"), { em, loadNrf52: () => Promise.resolve({ Nrf52: Broken }) }),
    ).rejects.toThrow(NRF52_COMING);
  });

  it("builds the exported Nrf52 with (board, em, opts)", async () => {
    const seen: unknown[] = [];
    class Nrf52 {
      readonly ready = true;
      constructor(...args: unknown[]) {
        seen.push(...args);
      }
    }
    const b = board("nRF52840");
    const opts = { reacquireGraceMs: 1 };
    const d = await createDriver(b, {
      em,
      nrf: opts,
      loadNrf52: () => Promise.resolve({ Nrf52 }),
    });
    expect(d).toBeInstanceOf(Nrf52);
    expect(seen).toEqual([b, em, opts]);
  });

  it("never makes a driver for nRF54L15", async () => {
    await expect(createDriver(board("nRF54L15", "xiao-nrf54l15"), { em })).rejects.toBeInstanceOf(
      DriverUnavailableError,
    );
  });
});
