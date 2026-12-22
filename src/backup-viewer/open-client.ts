// Main-thread side of the open worker: one fresh worker per backup, terminated afterwards.
import { errorFromReply, type OpenReply, type OpenRequest } from "./open-job";
import { normalizePassphrase } from "./passphrase";
import { BackupSession } from "./session";

/** The part of Worker this file uses; tests inject a fake. */
export interface OpenWorkerLike {
  postMessage(message: OpenRequest, options: { transfer: Transferable[] }): void;
  addEventListener(type: string, fn: (ev: { data: unknown }) => void): void;
  terminate(): void;
}

function isReply(v: unknown): v is OpenReply {
  return typeof v === "object" && v !== null && "ok" in v && typeof v.ok === "boolean";
}

/** Same-origin module worker, bundled by Vite (CSP: script-src 'self'; worker-src falls back). */
function defaultWorker(): OpenWorkerLike {
  return new Worker(new URL("./open.worker.ts", import.meta.url), { type: "module" });
}

/**
 * Open `file` in a new worker. `file` is moved to the worker (detached here, and wiped there)
 * and the plaintext comes back moved, into the session. The worker is always terminated.
 */
export function openBackupInWorker(
  file: Uint8Array,
  passphrase: string,
  make: () => OpenWorkerLike = defaultWorker,
): Promise<BackupSession> {
  return new Promise<BackupSession>((resolve, reject) => {
    let worker: OpenWorkerLike;
    try {
      worker = make();
    } catch (e) {
      file.fill(0);
      reject(e instanceof Error ? e : new Error("could not start the backup worker"));
      return;
    }
    let done = false;
    const finish = (fn: () => void): void => {
      if (done) return;
      done = true;
      worker.terminate();
      fn();
    };
    worker.addEventListener("message", (ev) => {
      finish(() => {
        const r = ev.data;
        if (!isReply(r)) {
          reject(new Error("unexpected backup worker reply"));
        } else if (r.ok) {
          resolve(new BackupSession(r.jsonl, r.summary));
        } else {
          reject(errorFromReply(r));
        }
      });
    });
    worker.addEventListener("error", () => {
      finish(() => {
        reject(new Error("backup worker failed"));
      });
    });
    worker.addEventListener("messageerror", () => {
      finish(() => {
        reject(new Error("backup worker reply could not be read"));
      });
    });
    try {
      worker.postMessage(
        { file, passphrase: normalizePassphrase(passphrase) },
        { transfer: [file.buffer] },
      );
    } catch (e) {
      finish(() => {
        file.fill(0);
        reject(e instanceof Error ? e : new Error("could not start the backup worker"));
      });
    }
  });
}
