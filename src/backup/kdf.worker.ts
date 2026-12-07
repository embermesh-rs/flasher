// Dedicated module worker: runs Argon2id off the main thread. The page terminates it after one
// derivation, which releases hash-wasm's memory (up to 256 MiB for a hostile header).
import { argon2idRaw, type KdfInput } from "./kdf-core";

export type WorkerReply = { ok: true; raw: Uint8Array } | { ok: false; message: string };

self.addEventListener("message", (ev: MessageEvent<KdfInput>) => {
  const input = ev.data;
  argon2idRaw(input).then(
    (raw) => {
      input.password.fill(0);
      const reply: WorkerReply = { ok: true, raw };
      self.postMessage(reply, { transfer: [raw.buffer] });
    },
    (e: unknown) => {
      input.password.fill(0);
      const reply: WorkerReply = {
        ok: false,
        message: e instanceof Error ? e.message : "KDF failed",
      };
      self.postMessage(reply);
    },
  );
});
