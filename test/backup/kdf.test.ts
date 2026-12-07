import { describe, expect, it, vi } from "vitest";
import { workerKdf, type WorkerLike } from "../../src/backup/kdf";
import { argon2idRaw, type KdfInput } from "../../src/backup/kdf-core";

type Listener = (ev: never) => void;

/** A Worker stand-in that runs the real KDF and replies like kdf.worker.ts does. */
function fakeWorker(mode: "ok" | "fail" | "error" | "garbage" | "throws"): {
  w: WorkerLike;
  terminate: ReturnType<typeof vi.fn>;
  sent: () => KdfInput | undefined;
} {
  const listeners = new Map<string, Listener[]>();
  const terminate = vi.fn();
  let sent: KdfInput | undefined;
  const emit = (type: string, ev: unknown): void => {
    for (const l of listeners.get(type) ?? []) (l as (e: unknown) => void)(ev);
  };
  const w: WorkerLike = {
    addEventListener(type: string, fn: Listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    postMessage(message, options) {
      if (mode === "throws") throw new Error("DataCloneError");
      // Like a real Worker: the message is cloned and the transfer list is detached here.
      sent = structuredClone(message, options) as KdfInput;
      queueMicrotask(() => {
        if (mode === "error") emit("error", new Event("error"));
        else if (mode === "garbage") emit("message", { data: "nope" });
        else if (mode === "fail") emit("message", { data: { ok: false, message: "boom" } });
        else
          void argon2idRaw(sent as KdfInput).then((raw) => {
            emit("message", { data: { ok: true, raw } });
          });
      });
    },
    terminate,
  };
  return { w, terminate, sent: () => sent };
}

const input = (): KdfInput => ({
  password: new TextEncoder().encode("correct horse battery"),
  salt: new Uint8Array(16).fill(7),
  mKib: 64,
  t: 1,
  p: 1,
});

describe("workerKdf", () => {
  it("returns the worker's output and terminates the worker", async () => {
    const f = fakeWorker("ok");
    const raw = await workerKdf(() => f.w)(input());
    expect(raw).toHaveLength(32);
    expect(f.terminate).toHaveBeenCalledOnce();
  });
  it("moves a copy of the password, so the caller can still zero its own buffer", async () => {
    // A real Worker detaches transferred buffers; zeroing a detached one throws (the bug that broke
    // encrypted backups in Chrome, 2026-12-07).
    const f = fakeWorker("ok");
    const i = input();
    await workerKdf(() => f.w)(i);
    expect(i.password.byteLength).toBeGreaterThan(0);
    expect(() => i.password.fill(0)).not.toThrow();
    expect(f.sent()?.password.byteLength).toBeGreaterThan(0);
  });
  it.each(["fail", "error", "garbage", "throws"] as const)(
    "rejects and still terminates on %s",
    async (mode) => {
      const f = fakeWorker(mode);
      await expect(workerKdf(() => f.w)(input())).rejects.toBeInstanceOf(Error);
      expect(f.terminate).toHaveBeenCalledOnce();
    },
  );
  it("rejects when the worker cannot be created", async () => {
    await expect(
      workerKdf(() => {
        throw new Error("blocked by CSP");
      })(input()),
    ).rejects.toThrow("blocked by CSP");
  });
});
