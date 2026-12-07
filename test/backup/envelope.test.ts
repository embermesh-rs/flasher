import { argon2id } from "hash-wasm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  aboveDefaults,
  BackupError,
  CAP_M_KIB,
  checkNewPassphrase,
  open as open0,
  passphraseLength,
  seal as seal0,
  V1_M_KIB,
  type EnvelopeCodec,
} from "../../src/backup/envelope";
import { argon2idRaw } from "../../src/backup/kdf-core";
import { fakeEm } from "./fake-em";

const em = fakeEm();
const yes = (): Promise<boolean> => Promise.resolve(true);
// Node has no Worker; the worker path is covered in kdf.test.ts.
const seal = (c: EnvelopeCodec, pt: Uint8Array, pw: string) =>
  seal0(c, pt, pw, { kdf: argon2idRaw });
const open = (c: EnvelopeCodec, f: Uint8Array, pw: string) =>
  open0(c, f, pw, { kdf: argon2idRaw, confirmParams: yes });
const PASS = "correct horse battery";
const PT = new TextEncoder().encode("tar bytes go here, private keys and all");

let sealed: Uint8Array;
beforeAll(async () => {
  sealed = await seal(em, PT, PASS);
});

function patched(f: (b: Uint8Array) => void): Uint8Array {
  const b = sealed.slice();
  f(b);
  return b;
}
function setU32(b: Uint8Array, off: number, v: number): void {
  new DataView(b.buffer, b.byteOffset, b.byteLength).setUint32(off, v, true);
}
async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "resolved";
  } catch (e) {
    return e instanceof BackupError ? e.code : `other:${String(e)}`;
  }
}

describe("argon2id known answer", () => {
  it("matches RFC 9106 section 5.3 parameters (reference value, no associated data)", async () => {
    // hash-wasm has no associated-data input, so the RFC's exact tag is not reachable. This is the
    // same case without the 12-byte AD, computed with OpenSSL (node:crypto argon2Sync), which
    // reproduces the RFC tag 0d640df5...01e659 when the AD is supplied.
    const out = await argon2id({
      password: new Uint8Array(32).fill(1),
      salt: new Uint8Array(16).fill(2),
      secret: new Uint8Array(8).fill(3),
      parallelism: 4,
      iterations: 3,
      memorySize: 32,
      hashLength: 32,
      outputType: "hex",
    });
    expect(out).toBe("0034de3c8a75efc1148100eaf5ba9b1ce6d50ba5cdf6ae4018c54a4fc03ac10d");
  });
});

describe("seal/open", () => {
  it("round-trips and lays out the header", async () => {
    expect(sealed.length).toBe(48 + PT.length + 16);
    expect(Array.from(sealed.subarray(0, 8))).toEqual([0x45, 0x4d, 0x42, 0x4b, 1, 1, 0, 0]);
    expect(await open(em, sealed, PASS)).toEqual(PT);
  });

  it("rejects a wrong passphrase", async () => {
    expect(await codeOf(open(em, sealed, "correct horse batterz"))).toBe("E_DECRYPT");
  });

  it("rejects every kind of tampering with the same error", async () => {
    // salt, iv (header, AAD or key input) and a ciphertext byte, and the tag
    for (const off of [20, 36, 48, sealed.length - 1]) {
      const bad = patched((b) => {
        b[off] = (b[off] ?? 0) ^ 1;
      });
      expect(await codeOf(open(em, bad, PASS))).toBe("E_DECRYPT");
    }
  });

  it("uses the full 48-byte header as AAD (swapping valid-policy m changes nothing silently)", async () => {
    const bad = patched((b) => {
      setU32(b, 12, 4); // t=4: valid policy, different key and AAD
    });
    expect(await codeOf(open(em, bad, PASS))).toBe("E_DECRYPT");
  });

  it("draws a fresh salt and IV on every seal", async () => {
    const other = await seal(em, PT, PASS);
    expect(other.slice(20, 36)).not.toEqual(sealed.slice(20, 36));
    expect(other.slice(36, 48)).not.toEqual(sealed.slice(36, 48));
    expect(other.slice(48)).not.toEqual(sealed.slice(48));
  });

  it("derives the same key from NFC and NFD forms of a non-ASCII passphrase", async () => {
    const nfc = "pässwörd-ñandú-日本語".normalize("NFC");
    const nfd = nfc.normalize("NFD");
    expect(nfd).not.toBe(nfc);
    const f = await seal(em, PT, nfd);
    expect(await open(em, f, nfc)).toEqual(PT);
    expect(await open(em, f, nfd)).toEqual(PT);
  });
});

describe("decoder rejections", () => {
  it("file over 96 MiB", async () => {
    const big = new Uint8Array(96 * 1024 * 1024 + 1);
    expect(await codeOf(open(em, big, PASS))).toBe("E_ENV_TOO_BIG");
  });
  it("ciphertext under 16 bytes / short file", async () => {
    expect(await codeOf(open(em, sealed.slice(0, 48 + 15), PASS))).toBe("E_ENV_TRUNCATED");
    expect(await codeOf(open(em, new Uint8Array(0), PASS))).toBe("E_ENV_TRUNCATED");
    expect(await codeOf(open(em, sealed.slice(0, 20), PASS))).toBe("E_ENV_TRUNCATED");
  });
  it("accepts exactly 16 ciphertext bytes (empty plaintext) shape, failing only on the tag", async () => {
    expect(await codeOf(open(em, sealed.slice(0, 48 + 16), PASS))).toBe("E_DECRYPT");
  });
  it("bad magic", async () => {
    expect(
      await codeOf(
        open(
          em,
          patched((b) => (b[0] = 0x58)),
          PASS,
        ),
      ),
    ).toBe("E_ENV_MAGIC");
  });
  it("version != 1", async () => {
    expect(
      await codeOf(
        open(
          em,
          patched((b) => (b[4] = 2)),
          PASS,
        ),
      ),
    ).toBe("E_ENV_VERSION");
    expect(
      await codeOf(
        open(
          em,
          patched((b) => (b[4] = 0)),
          PASS,
        ),
      ),
    ).toBe("E_ENV_VERSION");
  });
  it("kdf != 1", async () => {
    expect(
      await codeOf(
        open(
          em,
          patched((b) => (b[5] = 2)),
          PASS,
        ),
      ),
    ).toBe("E_ENV_KDF");
  });
  it("reserved != 0", async () => {
    expect(
      await codeOf(
        open(
          em,
          patched((b) => (b[6] = 1)),
          PASS,
        ),
      ),
    ).toBe("E_ENV_RESERVED");
    expect(
      await codeOf(
        open(
          em,
          patched((b) => (b[7] = 1)),
          PASS,
        ),
      ),
    ).toBe("E_ENV_RESERVED");
  });
  it.each([
    [
      "t = 0",
      (b: Uint8Array) => {
        setU32(b, 12, 0);
      },
    ],
    [
      "p = 0",
      (b: Uint8Array) => {
        setU32(b, 16, 0);
      },
    ],
    [
      "m < 8p",
      (b: Uint8Array) => {
        setU32(b, 16, 4);
        setU32(b, 8, 31);
      },
    ],
    [
      "m < 65536",
      (b: Uint8Array) => {
        setU32(b, 8, 65535);
      },
    ],
    [
      "t < 3",
      (b: Uint8Array) => {
        setU32(b, 12, 2);
      },
    ],
    [
      "m > cap",
      (b: Uint8Array) => {
        setU32(b, 8, CAP_M_KIB + 1);
      },
    ],
    [
      "t > 16",
      (b: Uint8Array) => {
        setU32(b, 12, 17);
      },
    ],
    [
      "p > 4",
      (b: Uint8Array) => {
        setU32(b, 16, 5);
      },
    ],
    [
      "m = 2^32-1",
      (b: Uint8Array) => {
        setU32(b, 8, 0xffffffff);
      },
    ],
  ])("parameters: %s", async (_n, f) => {
    expect(await codeOf(open(em, patched(f), PASS))).toBe("E_ENV_PARAMS");
  });
  it("accepts the caps themselves in the policy check (fails at decrypt, not params)", async () => {
    // t=16 is cheap enough to actually run at m=65536
    const f = patched((b) => {
      setU32(b, 12, 16);
    });
    expect(await codeOf(open(em, f, PASS))).toBe("E_DECRYPT");
  });
});

describe("passphrase rules", () => {
  it("counts code points, after NFC", () => {
    expect(passphraseLength("😀".repeat(10))).toBe(10);
    expect("😀".repeat(10).length).toBe(20);
    expect(passphraseLength("é".repeat(3))).toBe(3);
  });
  it("seal refuses 9 code points, accepts 10", async () => {
    expect(await codeOf(seal(em, PT, "123456789"))).toBe("E_PASSPHRASE_SHORT");
    expect(await codeOf(seal(em, PT, "😀".repeat(9)))).toBe("E_PASSPHRASE_SHORT");
    expect(await codeOf(seal(em, PT, ""))).toBe("E_PASSPHRASE_SHORT");
  });
  it("checkNewPassphrase wants a match and a minimum length", () => {
    expect(() => {
      checkNewPassphrase("abcdefghij", "abcdefghik");
    }).toThrow(/do not match/);
    expect(() => {
      checkNewPassphrase("short", "short");
    }).toThrow(/at least 10/);
    expect(() => {
      checkNewPassphrase("é-0123456789", "é-0123456789");
    }).not.toThrow();
  });
});

describe("above-default parameters", () => {
  it("aboveDefaults flags anything over m=65536, t=3, p=1", () => {
    expect(aboveDefaults(V1_M_KIB, 3, 1)).toBe(false);
    expect(aboveDefaults(V1_M_KIB + 1, 3, 1)).toBe(true);
    expect(aboveDefaults(V1_M_KIB, 4, 1)).toBe(true);
    expect(aboveDefaults(V1_M_KIB, 3, 2)).toBe(true);
  });
  it("asks before running the KDF, with the header's numbers", async () => {
    const f = patched((b) => {
      setU32(b, 12, 5);
    });
    const ask = vi.fn(yes);
    const kdf = vi.fn(argon2idRaw);
    await expect(open0(em, f, PASS, { kdf, confirmParams: ask })).rejects.toMatchObject({
      code: "E_DECRYPT",
    });
    expect(ask).toHaveBeenCalledExactlyOnceWith({ mKib: V1_M_KIB, t: 5, p: 1 });
    expect(kdf).toHaveBeenCalledOnce();
  });
  it("does not run the KDF when declined, or when there is no hook", async () => {
    const f = patched((b) => {
      setU32(b, 12, 5);
    });
    const kdf = vi.fn(argon2idRaw);
    const no = (): Promise<boolean> => Promise.resolve(false);
    expect(await codeOf(open0(em, f, PASS, { kdf, confirmParams: no }))).toBe("E_KDF_DECLINED");
    expect(await codeOf(open0(em, f, PASS, { kdf }))).toBe("E_KDF_DECLINED");
    expect(kdf).not.toHaveBeenCalled();
  });
  it("never asks for a default-parameter file", async () => {
    const ask = vi.fn(yes);
    expect(await open0(em, sealed, PASS, { kdf: argon2idRaw, confirmParams: ask })).toEqual(PT);
    expect(ask).not.toHaveBeenCalled();
  });
  it("maps a failing KDF to E_KDF_FAILED", async () => {
    const kdf = (): Promise<Uint8Array> => Promise.reject(new Error("oom"));
    expect(await codeOf(open0(em, sealed, PASS, { kdf }))).toBe("E_KDF_FAILED");
  });
});

describe("zeroing", () => {
  it("zeroes the password and derived key bytes it hands out", async () => {
    let seen: { password: Uint8Array; raw: Uint8Array } | undefined;
    const kdf = async (i: Parameters<typeof argon2idRaw>[0]): Promise<Uint8Array> => {
      const raw = await argon2idRaw(i);
      seen = { password: i.password, raw };
      return raw;
    };
    await seal0(em, PT, PASS, { kdf });
    expect(seen?.password.every((b) => b === 0)).toBe(true);
    expect(seen?.raw.every((b) => b === 0)).toBe(true);
  });
});
