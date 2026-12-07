import { describe, expect, it } from "vitest";
import type { Release, VerifiedImage } from "../catalog/manifest";
import type { ManifestFile } from "../catalog/types";
import * as em from "../wasm/em";
import type { BoardInfo } from "../wasm/types";
import { createDriver, DriverUnavailableError, NRF52_COMING, releaseTools } from "./index";
import { Esp32s3 } from "./esp32s3";
import { Nrf54 } from "./nrf54/driver";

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

  it("builds the exported Nrf52 with (board, em, tools, opts)", async () => {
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
    expect(seen[0]).toBe(b);
    expect(seen[1]).toBe(em);
    expect(typeof (seen[2] as { maint?: unknown }).maint).toBe("function");
    expect(seen[3]).toBe(opts);
  });

  it("makes an Nrf54 for an nRF54L15 board, handing it the options, without opening anything", async () => {
    const b = board("nRF54L15", "xiao-nrf54l15");
    const getDevice = (): Promise<never> => Promise.reject(new Error("must not be called"));
    const d = await createDriver(b, { em, nrf54: { getDevice } });
    expect(d).toBeInstanceOf(Nrf54);
    expect(d.board).toBe(b);
    expect(d.caps).toEqual({ appReadable: true, eraseChip: true });
  });

  it("says so when the nRF54L15 driver module does not load", async () => {
    const err = await createDriver(board("nRF54L15", "xiao-nrf54l15"), {
      em,
      loadNrf54: () => Promise.reject(new Error("chunk failed")),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriverUnavailableError);
  });
});

describe("releaseTools", () => {
  const maint: ManifestFile = {
    path: "tools/rak3401-1w_maint-ota.zip",
    size: 1,
    sha256: "0".repeat(64),
    kind: "maint-dfu",
    board: "rak3401-1w",
    role: null,
  };
  function release(files: ManifestFile[], fetched: string[]): Release {
    return {
      tag: "v9",
      manifest: { files },
      fetchVerified: (e: ManifestFile) => {
        fetched.push(e.path);
        return Promise.resolve({ entry: e } as unknown as VerifiedImage);
      },
    } as unknown as Release;
  }

  it("fetches the board's maint-dfu entry from the release loaded at the time", async () => {
    const fetched: string[] = [];
    let current: Release | null = null;
    const tools = releaseTools(() => current);
    await expect(tools.maint("rak3401-1w")).rejects.toThrow("No signed release");
    current = release([{ ...maint, board: "heltec-t1" }], fetched);
    await expect(tools.maint("rak3401-1w")).rejects.toThrow("no maint tool for rak3401-1w");
    current = release([{ ...maint, kind: "wipe-dfu" }, maint], fetched);
    const got = await tools.maint("rak3401-1w");
    expect(got.entry).toBe(maint);
    expect(fetched).toEqual([maint.path]);
  });
});
