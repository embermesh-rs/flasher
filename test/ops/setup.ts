import { afterEach, beforeAll, beforeEach, vi } from "vitest";
import { argon2idRaw } from "../../src/backup/kdf-core";
import { backup } from "../../src/ops/backup";
import { setOpsDeps } from "../../src/ops/deps";
import { JOURNAL_KEY, newSession, type MemorySession } from "../../src/ops/session";
import { loadEm } from "../load-em";
import { BONDS, LFS, appImage, mergedImage } from "./esp-image";
import { FakeEsp, makeCtx } from "./fake-driver";

export class MemStorage implements Storage {
  m = new Map<string, string>();
  get length(): number {
    return this.m.size;
  }
  clear(): void {
    this.m.clear();
  }
  getItem(k: string): string | null {
    return this.m.get(k) ?? null;
  }
  key(i: number): string | null {
    return Array.from(this.m.keys())[i] ?? null;
  }
  removeItem(k: string): void {
    this.m.delete(k);
  }
  setItem(k: string, v: string): void {
    this.m.set(k, v);
  }
}

export const PASS = "correct horse battery";
export let storage = new MemStorage();

/** Call at the top of a test file: real em-web, fast KDF, fresh journal storage per test. */
export function useOps(): void {
  beforeAll(() => {
    loadEm();
  });
  beforeEach(() => {
    storage = new MemStorage();
    vi.stubGlobal("sessionStorage", storage);
    setOpsDeps({ envelope: { kdf: argon2idRaw } });
  });
  afterEach(() => {
    setOpsDeps(null);
    vi.unstubAllGlobals();
  });
}

export function journal(): string | null {
  return storage.getItem(JOURNAL_KEY);
}

export const APP_A = appImage(0x22);

/** A flash holding an EmberMesh install with recognisable bond and lfs contents. */
export function oursFlash(seed = 7, app = APP_A): FakeEsp {
  const d = new FakeEsp();
  d.flash.set(mergedImage(app), 0);
  for (let i = 0; i < BONDS.len; i++) d.flash[BONDS.addr + i] = (i + seed) & 0xff;
  for (let i = 0; i < LFS.len; i++) d.flash[LFS.addr + i] = (i * 3 + seed) & 0xff;
  return d;
}

/** A flash with a foreign (non-EmberMesh) partition table. */
export function foreignFlash(): FakeEsp {
  const d = oursFlash();
  d.flash.fill(0xff, 0x8000, 0x9000);
  d.flash.set([0xaa, 0x50, 1, 2], 0x8000);
  return d;
}

/** Back up `d` as a plain tar (or sealed, with a passphrase) and return the bytes. */
export async function archiveOf(
  d: FakeEsp,
  passphrase: string | null = null,
): Promise<{ bytes: Uint8Array; session: MemorySession }> {
  const t = makeCtx();
  const session = newSession();
  const saved: Uint8Array[] = [];
  await backup(
    d,
    {
      passphrase,
      save: (_n, b) => {
        saved.push(b.slice());
        return Promise.resolve();
      },
    },
    session,
    t.ctx,
  );
  const bytes = saved[0];
  if (bytes === undefined) throw new Error("nothing saved");
  return { bytes, session };
}
