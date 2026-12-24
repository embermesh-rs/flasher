// The invariant under "the node decides whether its data is proven" (docs/using.md, "Unverified
// data"): a node never holds a complete app together with data that is neither the old nor the new
// whole. Every operation is stopped, or loses the node, at every step that changes the flash. Then
// every other operation runs, in the same tab and over a new connection. The rows are split over
// the unproven-table*.test.ts files, which run in parallel.
import { describe, expect, it } from "vitest";
import { useFastClock } from "../fast-clock";
import { DeviceError, type RunCtx } from "../../src/drivers/types";
import { backup } from "../../src/ops/backup";
import { OpError } from "../../src/ops/common";
import { erase } from "../../src/ops/erase";
import { flash } from "../../src/ops/flash";
import { otafixFinish, otafixUpdate } from "../../src/ops/otafix";
import { restore } from "../../src/ops/restore";
import { startsWith, type NrfRig } from "./nrf-rig";
import { JOURNAL_KEY } from "../../src/ops/session";
import { storage, useOps } from "./setup";
import {
  type Driver,
  type Regions,
  file,
  goodFile,
  inDrive,
  meshcore,
  req,
  restoreReq,
  signed,
} from "./unproven-kit";

const BOND = 1;
const LFS = 2;
const SECTOR = 4096;

/** The node's data: one sector of pairings and two of the identity file, the rest erased. */
function fillData(r: NrfRig, seed: number): Regions {
  for (const [code, region] of r.fb.regions) {
    region.fill(0xff);
    const used = code === LFS ? 2 * SECTOR : SECTOR;
    for (let i = 0; i < used; i++) region[i] = (i * 7 + seed * code) & 0x7f;
  }
  return r.regions();
}
const erased = (m: Regions, codes: readonly number[]): Regions =>
  new Map([...m].map(([k, v]) => [k, codes.includes(k) ? v.slice().fill(0xff) : v]));
const same = (a: Regions, b: Regions): boolean =>
  [...a].every(([k, v]) => Buffer.compare(v, b.get(k) ?? new Uint8Array(0)) === 0);

interface World {
  r: NrfRig;
  /** A file of this node, saved earlier, and what is in it. */
  good: Uint8Array;
  inFile: Regions;
  /** The app that the file holds. */
  app: Uint8Array;
}
interface Op {
  name: string;
  run: (w: World, d: Driver, ctx: RunCtx) => Promise<unknown>;
  /** What the data may be once the operation is through, from whole data. */
  makes: (now: Regions, w: World) => Regions[];
  /** From data that is not whole it makes whole data too. */
  completes: boolean;
}

const file_ = (_: Regions, w: World): Regions[] => [w.inFile];
const blank = (now: Regions): Regions[] => [erased(now, [BOND, LFS])];
const install = (w: World, keepData: boolean) => ({
  image: w.r.images.app,
  role: null,
  keepData,
  skipBackup: true,
});
const nothing = (): Promise<void> => Promise.resolve();

const BACKUP: Op = {
  name: "Back up",
  run: ({ r }, d, ctx) => backup(d, { passphrase: null, save: nothing }, r.session, ctx),
  makes: () => [],
  completes: false,
};
const RESTORE: Op = {
  name: "Restore, data only",
  run: ({ r, good }, d, ctx) => restore(d, restoreReq(good), r.session, ctx),
  makes: file_,
  completes: true,
};
const RESTORE_ALL: Op = {
  name: "Restore, everything",
  run: ({ r, good }, d, ctx) => restore(d, restoreReq(good, { app: "backup" }), r.session, ctx),
  makes: file_,
  completes: true,
};
const INSTALL_FILE: Op = {
  name: "Install with a file",
  run: (w, d, ctx) => flash(d, install(w, true), w.r.session, ctx),
  makes: file_,
  completes: true,
};
const INSTALL_CANCELLED: Op = {
  name: "Install, cancelled at the question",
  run: (w, d, ctx) => {
    w.r.fb.ui.chooseData = () => Promise.resolve(null);
    return flash(d, install(w, true), w.r.session, ctx);
  },
  makes: () => [],
  completes: false,
};
const FRESH: Op = {
  name: "Install, start fresh",
  run: (w, d, ctx) => flash(d, install(w, false), w.r.session, ctx),
  makes: blank,
  completes: true,
};
const ERASE_ALL: Op = {
  name: "Erase, everything",
  run: ({ r }, d, ctx) => erase(d, { files: ["bond.bin", "lfs.bin"] }, r.session, ctx),
  makes: blank,
  completes: true,
};
const ERASE_BOND: Op = {
  name: "Erase, pairings only",
  run: ({ r }, d, ctx) => erase(d, { files: ["bond.bin"] }, r.session, ctx),
  makes: (now) => [erased(now, [BOND])],
  completes: false,
};
const UPDATE: Op = {
  name: "Update the bootloader",
  run: ({ r }, d, ctx) => otafixUpdate(d, req(r), r.session, ctx),
  makes: file_,
  completes: true,
};
const UPDATE_FRESH: Op = {
  name: "Update the bootloader, start fresh",
  run: ({ r }, d, ctx) => otafixUpdate(d, req(r, { after: "fresh" }), r.session, ctx),
  makes: blank,
  completes: true,
};
const FINISH: Op = {
  name: "Finish the update",
  run: ({ r }, d, ctx) => otafixFinish(d, req(r), r.session, ctx),
  makes: file_,
  completes: true,
};
const FINISH_FRESH: Op = {
  name: "Finish the update, start fresh",
  run: ({ r }, d, ctx) => otafixFinish(d, req(r, { after: "fresh" }), r.session, ctx),
  makes: blank,
  completes: true,
};
const NEXT: Op[] = [
  BACKUP,
  RESTORE,
  RESTORE_ALL,
  INSTALL_FILE,
  INSTALL_CANCELLED,
  FRESH,
  ERASE_ALL,
  ERASE_BOND,
  UPDATE,
  FINISH,
];

/** An app that may be complete, in the bootloader: the page asks, and may put it back. */
const mayBeWhole = inDrive(meshcore);
const running = (): void => undefined;
/** An operation that is cut off, the node it starts from and how often it changes the flash. */
type Row = [Op, "new" | "old", (r: NrfRig) => void, number];
export const NODE_ROWS: Row[] = [
  [BACKUP, "new", running, 6],
  [RESTORE, "old", running, 9],
  [RESTORE_ALL, "new", mayBeWhole, 9],
  [INSTALL_FILE, "new", mayBeWhole, 9],
  [FRESH, "new", running, 9],
  [ERASE_ALL, "old", running, 9],
  [ERASE_BOND, "new", mayBeWhole, 7],
];
export const UPDATE_ROWS: Row[] = [
  [UPDATE, "old", running, 21],
  [UPDATE_FRESH, "old", running, 18],
];
export const FINISH_ROWS: Row[] = [
  [FINISH, "new", mayBeWhole, 15],
  [FINISH_FRESH, "new", mayBeWhole, 12],
];

let made: Uint8Array | null = null;
async function world(boot: "new" | "old", put: (r: NrfRig) => void): Promise<World> {
  const r = await signed(boot);
  const inFile = fillData(r, 3);
  made ??= await goodFile(await filled(boot));
  const good = made;
  const app = r.fb.appArea.slice(0, 50_000);
  fillData(r, 5);
  put(r);
  r.fb.ui.chooseData = () => Promise.resolve(file(good));
  for (const p of [r.fb.appPort, r.fb.bootPort, r.fb.maintPort]) r.fb.serial.granted.add(p);
  return { r, good, inFile, app };
}
async function filled(boot: "new" | "old"): Promise<NrfRig> {
  const r = await signed(boot);
  fillData(r, 3);
  return r;
}

/** Watches the invariant from here on, at every step that changes the flash and every start. */
class Watch {
  whole: Regions[];
  steps = 0;
  /** What to do at this step (counted from 1). */
  at: { step: number; act: () => "cut" | undefined } | null = null;
  readonly #apps: Uint8Array[];

  constructor(readonly w: World) {
    const { r } = w;
    this.whole = [r.regions()];
    this.#apps = [r.appBin, meshcore(r), w.app];
    r.fb.onStep = () => {
      this.check();
      this.steps++;
      return this.at?.step === this.steps ? this.at.act() : undefined;
    };
    const become = r.fb.become.bind(r.fb);
    r.fb.become = (p) => {
      become(p);
      this.check();
    };
  }

  hasApp(): boolean {
    return this.#apps.some((a) => startsWith(this.w.r.fb.appArea, a));
  }
  isWhole(): boolean {
    const now = this.w.r.regions();
    return this.whole.some((x) => same(x, now));
  }
  check(): void {
    if (this.hasApp() && !this.isWhole()) {
      this.broken = true;
    }
  }
  broken = false;

  /** Run `op`, whatever comes of it; what it may make of the data counts as whole from now on. */
  async run(op: Op, d: Driver, signal?: AbortSignal): Promise<string> {
    const { w } = this;
    const now = w.r.regions();
    if (op.completes || this.isWhole()) this.whole.push(...op.makes(now, w));
    const { ui } = w.r.fb;
    const answer = ui.chooseData.bind(ui);
    let said = "";
    const t = w.r.ctx(signal);
    try {
      await op.run(w, d, t.ctx);
    } catch (e) {
      if (!(e instanceof OpError || e instanceof DeviceError)) throw e;
      said = e.message;
    }
    ui.chooseData = answer;
    this.check();
    return [said, ...t.logs.map((l) => l.text)].join("\n");
  }
}

/** The cable is back in, and a node that shows nothing is brought to its bootloader. */
async function heal(r: NrfRig): Promise<void> {
  // What was sent last still runs.
  await new Promise((done) => setTimeout(done, 1000));
  r.fb.maintSilent = false;
  r.fb.dfuSilentAfterData = null;
  if (r.fb.now === "boot" || r.fb.now === "off") {
    r.inBle = false;
    r.fb.doubleTap();
  }
}

/** The user stops the run, or the node is heard no more. */
const CUTS = ["stopped", "cut off"] as const;

/** What a cut left behind, to go on from more than once. */
interface Left {
  put: (w: World, watch: Watch) => void;
  torn: boolean;
}
function leftBehind(w: World, watch: Watch): Left {
  const { r } = w;
  const now = r.regions();
  const app = r.fb.appArea.slice();
  const at = r.fb.now;
  const { infoText } = r.fb;
  const { inBle } = r;
  const journal = storage.getItem(JOURNAL_KEY);
  const backups = r.session.backups.map((b) => ({ ...b, files: copyOf(b.files) }));
  const whole = [...watch.whole];
  return {
    torn: !watch.isWhole(),
    put: (to, its) => {
      for (const [k, v] of now) to.r.fb.regions.get(k)?.set(v);
      to.r.fb.appArea.set(app);
      to.r.fb.infoText = infoText;
      to.r.inBle = inBle;
      to.r.session.backups = backups.map((b) => ({ ...b, files: copyOf(b.files) }));
      storage.clear();
      if (journal !== null) storage.setItem(JOURNAL_KEY, journal);
      its.whole = [...whole];
      to.r.fb.become(at);
    },
  };
}
const copyOf = <K>(m: ReadonlyMap<K, Uint8Array>): Map<K, Uint8Array> =>
  new Map([...m].map(([k, v]) => [k, v.slice()]));

/** Call at the top of a test file, below its `vi.mock` of the keys. */
export function cutTable(rows: Row[]): void {
  useOps();
  useFastClock();

  describe.each(rows)("$name", (op, boot, put, steps) => {
    it("changes the flash as often as the table says, and ends whole with an app", async () => {
      const w = await world(boot, put);
      const watch = new Watch(w);
      await watch.run(op, w.r.driver());
      expect(watch.steps).toBe(steps);
      expect(watch.broken).toBe(false);
      expect(watch.hasApp() && watch.isWhole()).toBe(true);
    });

    const table = CUTS.flatMap((how) =>
      Array.from({ length: steps }, (_, i) => [how, i + 1] as const),
    );
    it.each(table)("%s at step %i, then anything else", async (how, step) => {
      /** A node on which `op` was cut off, and the driver that did it. */
      const cut = async (): Promise<{ w: World; watch: Watch; d: Driver }> => {
        storage.clear();
        const w = await world(boot, put);
        const watch = new Watch(w);
        const ac = new AbortController();
        watch.at = {
          step,
          act: () => {
            if (how === "cut off") return "cut";
            ac.abort();
            return undefined;
          },
        };
        const d = w.r.driver();
        await watch.run(op, d, ac.signal);
        expect(watch.broken, "the cut itself").toBe(false);
        watch.at = null;
        await heal(w.r);
        return { w, watch, d };
      };
      /** `next`, after a cut that left the data `torn` or not. */
      const goOn = async (
        next: Op,
        o: { w: World; watch: Watch; d: Driver },
        torn: boolean,
        reconnect: boolean,
      ): Promise<void> => {
        const context = `${next.name}, ${reconnect ? "a new connection" : "the same tab"}`;
        const said = await o.watch.run(next, o.d);
        expect(o.watch.broken, context).toBe(false);
        if (torn && next === BACKUP) {
          expect(said, context).toContain(
            reconnect ? "There is no app to put back" : "partly written or erased",
          );
        }
        // There is always a way on.
        if (next === RESTORE_ALL || next === INSTALL_FILE || next === FRESH) {
          const end = [o.watch.hasApp(), o.watch.isWhole()];
          expect(end, `${context}: ${said}`).toEqual([true, true]);
        }
      };

      const first = await cut();
      await first.d.close();
      const left = leftBehind(first.w, first.watch);
      /** A new connection does not see how the cut came about: the same one serves them all. */
      const reconnected = async (next: Op): Promise<void> => {
        const w = await world(boot, put);
        const watch = new Watch(w);
        left.put(w, watch);
        await goOn(next, { w, watch, d: w.r.driver() }, left.torn, true);
      };
      // Over whole data one other operation will do, another one at each step.
      if (!left.torn) return reconnected(NEXT[step % NEXT.length] ?? BACKUP);
      for (const next of NEXT) {
        await reconnected(next);
        await goOn(next, await cut(), true, false);
      }
    });
  });
}
