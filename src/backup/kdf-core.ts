// The Argon2id call itself. Imported by the KDF worker (and by tests); never by the main bundle,
// so hash-wasm and its WebAssembly memory live and die with the worker.
import { argon2id } from "hash-wasm";

export interface KdfInput {
  password: Uint8Array;
  salt: Uint8Array;
  mKib: number;
  t: number;
  p: number;
}

/** A 32-byte Argon2id output. The caller owns, and should zero, the result. */
export type Kdf = (input: KdfInput) => Promise<Uint8Array>;

export const argon2idRaw: Kdf = (i) =>
  argon2id({
    password: i.password,
    salt: i.salt,
    parallelism: i.p,
    iterations: i.t,
    memorySize: i.mKib,
    hashLength: 32,
    outputType: "binary",
  });
