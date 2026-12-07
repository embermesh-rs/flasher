import { describe, expect, it } from "vitest";
import {
  PLAINTEXT_WARNING,
  backupFileName,
  buildBackup,
  dev6,
  parseBackup,
  timestamp,
} from "../../src/backup/archive";
import { BackupError } from "../../src/backup/envelope";
import { argon2idRaw } from "../../src/backup/kdf-core";
import type { BackupFileName } from "../../src/wasm/types";
import { fakeEm } from "./fake-em";

const em = fakeEm();
const O = { kdf: argon2idRaw };
const files = new Map<BackupFileName, Uint8Array>([
  ["lfs.bin", new Uint8Array([1, 2, 3])],
  ["bond.bin", new Uint8Array([4, 5])],
]);
const WHEN = new Date(Date.UTC(2026, 11, 7, 9, 5, 3));

describe("naming", () => {
  it("formats timestamps, dev6 and file names", () => {
    expect(timestamp(WHEN)).toBe("20261207T090503Z");
    expect(dev6("AABBCCDDEEFF")).toBe("ddeeff");
    expect(dev6("0123456789ABCDEF")).toBe("abcdef");
    expect(dev6(null)).toBe("000000");
    expect(dev6("AB")).toBe("0000ab");
    expect(backupFileName("xiao-nrf52840", "0123456789ABCDEF", WHEN, true)).toBe(
      "xiao-nrf52840-abcdef-20261207T090503Z.embackup",
    );
    expect(backupFileName("xiao-nrf52840", null, WHEN, false)).toBe(
      "xiao-nrf52840-000000-20261207T090503Z-PLAINTEXT.tar",
    );
  });
});

describe("buildBackup/parseBackup", () => {
  it("encrypted round trip", async () => {
    const b = await buildBackup(
      em,
      {
        board: "b",
        deviceId: "AABBCCDDEEFF",
        files,
        passphrase: "a long passphrase",
        when: WHEN,
      },
      O,
    );
    expect(b.unencrypted).toBe(false);
    expect(b.name).toBe("b-ddeeff-20261207T090503Z.embackup");
    const p = await parseBackup(em, "b", b.bytes, "a long passphrase", O);
    expect(p.unencrypted).toBe(false);
    expect(p.warning).toBeNull();
    expect(p.files.get("lfs.bin")).toEqual(new Uint8Array([1, 2, 3]));
    expect(p.files.get("bond.bin")).toEqual(new Uint8Array([4, 5]));
  });

  it("the plain tar is exactly packArchive output and restores with a loud warning", async () => {
    const b = await buildBackup(em, {
      board: "b",
      deviceId: null,
      files,
      passphrase: null,
      when: WHEN,
    });
    expect(b.unencrypted).toBe(true);
    expect(b.name.endsWith("-PLAINTEXT.tar")).toBe(true);
    expect(b.bytes).toEqual(
      em.packArchive("b", {
        "lfs.bin": files.get("lfs.bin") ?? new Uint8Array(),
        "bond.bin": files.get("bond.bin") ?? new Uint8Array(),
      }),
    );
    const p = await parseBackup(em, "b", b.bytes, null);
    expect(p.unencrypted).toBe(true);
    expect(p.warning).toBe(PLAINTEXT_WARNING);
    expect(PLAINTEXT_WARNING).toMatch(/unencrypted and unauthenticated/);
  });

  it("encrypted input without a passphrase, wrong passphrase, wrong board", async () => {
    const b = await buildBackup(
      em,
      {
        board: "b",
        deviceId: null,
        files,
        passphrase: "a long passphrase",
      },
      O,
    );
    await expect(parseBackup(em, "b", b.bytes, null)).rejects.toMatchObject({
      code: "E_PASSPHRASE_REQUIRED",
    });
    await expect(parseBackup(em, "b", b.bytes, "another long one", O)).rejects.toMatchObject({
      code: "E_DECRYPT",
    });
    await expect(parseBackup(em, "other", b.bytes, "a long passphrase", O)).rejects.toMatchObject({
      code: "E_ARCHIVE",
    });
  });

  it("maps em-web errors on a bad plain tar", async () => {
    const err = await parseBackup(em, "b", new Uint8Array([1, 2, 3]), null).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(BackupError);
  });

  it("seals with a short passphrase refused", async () => {
    await expect(
      buildBackup(em, { board: "b", deviceId: null, files, passphrase: "short" }, O),
    ).rejects.toMatchObject({ code: "E_PASSPHRASE_SHORT" });
  });

  it("zeroes the tar copy when seal throws", async () => {
    let tar: Uint8Array | undefined;
    const spy = {
      ...em,
      packArchive(board: string, f: Record<string, Uint8Array>) {
        tar = em.packArchive(board, f);
        return tar;
      },
    };
    await expect(
      buildBackup(spy, { board: "b", deviceId: null, files, passphrase: "short" }, O),
    ).rejects.toMatchObject({ code: "E_PASSPHRASE_SHORT" });
    expect(tar?.length).toBeGreaterThan(0);
    expect(tar?.every((b) => b === 0)).toBe(true);
  });
});
