// Main-thread side of the KDF worker: one fresh worker per derivation, terminated afterwards.
import type { Kdf, KdfInput } from "./kdf-core";
import type { WorkerReply } from "./kdf.worker";

/** The part of Worker this file uses; tests inject a fake. */
export interface WorkerLike {
  postMessage(message: unknown, options: { transfer: Transferable[] }): void;
  addEventListener(type: "message", fn: (ev: MessageEvent<unknown>) => void): void;
  addEventListener(type: "error" | "messageerror", fn: (ev: Event) => void): void;
  terminate(): void;
}

function isReply(v: unknown): v is WorkerReply {
  if (typeof v !== "object" || v === null || !("ok" in v)) return false;
  if (v.ok === true) return "raw" in v && v.raw instanceof Uint8Array;
  return v.ok === false && "message" in v && typeof v.message === "string";
}

/** Build a Kdf that runs each derivation in a new worker from `make`. */
export function workerKdf(make: () => WorkerLike): Kdf {
  return (input: KdfInput) =>
    new Promise<Uint8Array>((resolve, reject) => {
      const worker = make();
      // A copy of the password is moved to the worker (detached here) and zeroed there. The
      // caller keeps its own buffer and zeroes it itself: moving the caller's buffer would detach
      // it, and its zeroing would then throw.
      const message: KdfInput = {
        password: input.password.slice(),
        salt: input.salt.slice(),
        mKib: input.mKib,
        t: input.t,
        p: input.p,
      };
      const done = (settle: () => void): void => {
        worker.terminate();
        settle();
      };
      worker.addEventListener("message", (ev) => {
        const r = ev.data;
        if (isReply(r) && r.ok)
          done(() => {
            resolve(r.raw);
          });
        else
          done(() => {
            reject(new Error(isReply(r) && !r.ok ? r.message : "unexpected KDF worker reply"));
          });
      });
      worker.addEventListener("error", () => {
        done(() => {
          reject(new Error("KDF worker failed"));
        });
      });
      worker.addEventListener("messageerror", () => {
        done(() => {
          reject(new Error("KDF worker reply could not be read"));
        });
      });
      try {
        worker.postMessage(message, { transfer: [message.password.buffer] });
      } catch (e) {
        done(() => {
          reject(e instanceof Error ? e : new Error("could not start the KDF worker"));
        });
      }
    });
}

/** Same-origin module worker, bundled by Vite (CSP: script-src 'self'; worker-src falls back). */
export const defaultKdf: Kdf = workerKdf(
  () => new Worker(new URL("./kdf.worker.ts", import.meta.url), { type: "module" }),
);
