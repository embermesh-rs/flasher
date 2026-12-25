// The ESP32-S3 board gate of the operations. Every rule runs with a stand-in for em-web's checks
// (so also with a vendored em-web that lacks them) and, where em-web has them, with the real ones.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { localImage } from "../../src/catalog/manifest";
import { boardLabel } from "../../src/drivers/util";
import { backup } from "../../src/ops/backup";
import { opsDeps, setOpsDeps, type OpsEm } from "../../src/ops/deps";
import { erase } from "../../src/ops/erase";
import { checkEspFile, checkEspLabel } from "../../src/ops/esp-board";
import { flash } from "../../src/ops/flash";
import { recover } from "../../src/ops/recover";
import { restore } from "../../src/ops/restore";
import { makeBackup, newSession, type MemorySession } from "../../src/ops/session";
import type { BackupFileName, BoardInfo } from "../../src/wasm/types";
import { otaEntry, tableEntry } from "../drivers/esp-fixtures";
import {
  ESP_BOARDS,
  G2,
  PSRAM_WORDS,
  RAK3112,
  SUPREME,
  TDECK,
  V3,
  V4,
  V4R8,
  appFor,
  asOldEm,
  nodeFlash,
  projectOf,
  standInChecks,
  standInTableKind,
  tableFor,
} from "../esp-boards";
import { appImage, mergedImage, oursTable } from "./esp-image";
import { FakeEsp, MAC, makeCtx } from "./fake-driver";
import { useOps } from "./setup";
import { verified } from "./verified";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);
useOps();

/** The world a run sees: em-web's functions for the boards of test/esp-boards.ts. */
function standInEm(real: OpsEm): Partial<OpsEm> {
  const boards = [...real.boards().filter((b) => ESP_BOARDS.every((e) => e.name !== b.name))];
  return {
    boards: () => [...boards, ...ESP_BOARDS],
    espTableKind: (b, t) =>
      ESP_BOARDS.some((e) => e.name === b)
        ? standInTableKind(ESP_BOARDS)(b, t)
        : real.espTableKind(b, t),
    espChecks: standInChecks,
    boardText: () => "board",
    packArchive: () => new Uint8Array(1),
    espReleaseLayout: (b, merged) => {
      if (standInTableKind(ESP_BOARDS)(b, merged.slice(0x8000, 0x9000)).kind !== "ours") {
        throw new Error("not this board's table");
      }
      return {
        boot: { addr: 0, len: 0x9000 },
        appInMerged: { addr: 0x10000, len: merged.length - 0x10000 },
        appSlot: { addr: 0x10000, len: 0x3c6000 },
        otadata: { addr: 0xd000, len: 0x2000 },
      };
    },
  };
}

const other = (b: BoardInfo): BoardInfo => (b.flashSize === V3.flashSize ? SUPREME : V4);

function node(b: BoardInfo, app: Uint8Array | null): FakeEsp {
  return new FakeEsp(nodeFlash(b.flashSize, app), b);
}

function filesOf(d: FakeEsp): Map<BackupFileName, Uint8Array> {
  return new Map(
    d.board.backupFiles.map((f) => [f.name, d.flash.slice(f.addr, f.addr + f.size)] as const),
  );
}

function sessionOf(d: FakeEsp): MemorySession {
  const s = newSession();
  s.add(makeBackup(d.board.name, d.mac, filesOf(d)));
  return s;
}

/** A merged EmberMesh file for a board of this flash size. */
function merged(b: BoardInfo, app: Uint8Array): Uint8Array {
  const out = new Uint8Array(0x10000 + app.length).fill(0xff);
  out.set(appImage(0x11, 0x100, false), 0);
  out.set(tableFor(b.flashSize), 0x8000);
  out.set(app, 0x10000);
  return out;
}

async function release(b: BoardInfo) {
  const [img] = await verified([
    {
      path: `${b.alias}_companion-merged.bin`,
      bytes: merged(b, appFor(projectOf(b), 0x44)),
      kind: "esp-merged",
      board: b.name,
      role: "companion",
    },
  ]);
  if (img === undefined) throw new Error("no image");
  return img;
}

const containing = (text: string): unknown => expect.stringContaining(text);
const matching = (re: RegExp): unknown => expect.stringMatching(re);
const save = (): Promise<void> => Promise.resolve();
const plain = { passphrase: null, save };

describe.each(["stand-in", "em-web"] as const)("board gate, %s checks", (which) => {
  let has = false;
  beforeAll(() => {
    has = which === "stand-in" || opsDeps().em.espChecks !== null;
  });
  beforeEach((t) => {
    if (!has) t.skip();
    if (which === "stand-in") {
      const real = opsDeps().em;
      setOpsDeps({ em: { ...real, ...standInEm(real) } });
    }
  });

  describe("install", () => {
    it("goes on without a backup on a node marked for the board", async () => {
      for (const b of [V3, V4, TDECK]) {
        const d = node(b, appFor(projectOf(b)));
        await flash(
          d,
          { image: await release(b), role: null, keepData: true },
          newSession(),
          makeCtx().ctx,
        );
        expect(d.calls, b.name).toEqual(["identify", "install", "reset"]);
      }
    });

    it("refuses a node marked for another board, whatever the backup, and names that board", async () => {
      for (const b of [V3, V4, V4R8, SUPREME]) {
        const made = other(b).name === b.name ? V4R8 : other(b);
        const d = node(b, appFor(projectOf(made)));
        const t = makeCtx();
        for (const s of [newSession(), sessionOf(d)]) {
          const run = flash(
            d,
            { image: await release(b), role: null, keepData: true, skipBackup: true },
            s,
            t.ctx,
          );
          await expect(run, b.name).rejects.toMatchObject({
            code: "E_ESP_OTHER_BOARD",
            message: containing(`Choose the ${boardLabel(made.name)} instead`),
          });
        }
        expect(d.wrote()).toBe(false);
        expect(t.ui.asked).toEqual([]);
      }
    });

    it("an unmarked node needs a current backup, for a release that keeps data, new node or not", async () => {
      const d = node(V3, appFor(null));
      const req = { image: await release(V3), role: null, keepData: true };
      for (const skipBackup of [false, true]) {
        await expect(
          flash(d, { ...req, skipBackup }, newSession(), makeCtx().ctx),
        ).rejects.toMatchObject({ code: "E_NO_BACKUP" });
      }
      expect(d.wrote()).toBe(false);
      // An empty app slot says as little.
      const empty = node(V3, null);
      await expect(
        flash(empty, { ...req, skipBackup: true }, newSession(), makeCtx().ctx),
      ).rejects.toMatchObject({ code: "E_NO_BACKUP" });
      // A backup of another node does not count; one of this node does.
      const elsewhere = node(V3, appFor(null));
      elsewhere.mac = "AABBCCDDEEFF";
      await expect(flash(d, req, sessionOf(elsewhere), makeCtx().ctx)).rejects.toMatchObject({
        code: "E_NO_BACKUP",
      });
      await flash(d, req, sessionOf(d), makeCtx().ctx);
      expect(d.calls.slice(-2)).toEqual(["install", "reset"]);
    });

    it("refuses a backup whose partition table is not the node's any more", async () => {
      const d = node(V3, appFor(null));
      const s = sessionOf(d);
      const full = s.backups[0]?.files.get("full.bin");
      if (full === undefined) throw new Error("no full.bin");
      full[0x8000 + 0xf00] = 0;
      await expect(
        flash(d, { image: await release(V3), role: null, keepData: true }, s, makeCtx().ctx),
      ).rejects.toMatchObject({ code: "E_NO_BACKUP" });
      expect(d.wrote()).toBe(false);
    });

    it("a board without a marker needs no backup for an unmarked node", async () => {
      const d = node(RAK3112, appFor(null));
      await flash(
        d,
        { image: await release(RAK3112), role: null, keepData: true },
        newSession(),
        makeCtx().ctx,
      );
      expect(d.wrote()).toBe(true);
    });

    it("refuses a partition table that points outside the flash", async () => {
      const d = node(V3, appFor(projectOf(V3)));
      const got = await d.identify();
      if (got.espNode == null) throw new Error("no espNode");
      const bad = { ...got, espNode: { ...got.espNode, implausible: true } };
      d.identify = () => Promise.resolve(bad);
      await expect(
        flash(
          d,
          { image: await release(V3), role: null, keepData: true },
          sessionOf(d),
          makeCtx().ctx,
        ),
      ).rejects.toMatchObject({ code: "E_ESP_TABLE" });
      expect(d.wrote()).toBe(false);
    });

    it("refuses when identify did not judge the node though em-web can", async () => {
      const d = node(V3, appFor(projectOf(V3)));
      const got = await d.identify();
      d.identify = () => Promise.resolve({ ...got, espNode: null });
      for (const run of [
        flash(
          d,
          { image: await release(V3), role: null, keepData: true },
          newSession(),
          makeCtx().ctx,
        ),
        backup(d, plain, newSession(), makeCtx().ctx),
      ]) {
        await expect(run).rejects.toMatchObject({ code: "E_ESP_UNCHECKED" });
      }
    });
  });

  describe("an install that stops", () => {
    const FOREIGN_TABLE = (() => {
      const t = new Uint8Array(0x1000).fill(0xff);
      t.set(tableEntry(1, 2, 0x9000, 0x5000, "nvs"), 0);
      t.set(tableEntry(1, 0, 0xe000, 0x2000, "otadata"), 32);
      t.set(tableEntry(0, 0x10, 0x10000, 0x300000, "app0"), 64);
      return t;
    })();
    const starts: Record<string, () => FakeEsp> = {
      foreign: () => {
        const d = node(V3, appImage(0x31));
        d.flash.set(FOREIGN_TABLE, 0x8000);
        return d;
      },
      blank: () => new FakeEsp(new Uint8Array(V3.flashSize).fill(0xff), V3),
      EmberMesh: () => node(V3, appFor(projectOf(V3))),
    };
    it.each(Object.keys(starts))(
      "at any write leaves a %s node that installs again, with a new backup too",
      async (name) => {
        const image = await release(V3);
        const req = { image, role: null, keepData: true };
        for (let stop = 0; stop <= 3; stop++) {
          for (const fresh of [false, true]) {
            const d = starts[name]?.();
            if (d === undefined) throw new Error("no start");
            let s = newSession();
            await backup(d, plain, s, makeCtx().ctx);
            d.stopAfter = stop;
            const first = flash(d, req, s, makeCtx().ctx);
            if (stop < 3) await expect(first).rejects.toMatchObject({ code: "SERIAL_LOST" });
            else await first;
            if (fresh) {
              // The page was reloaded: the backup is gone, and the node must take a new one.
              s = newSession();
              await backup(d, plain, s, makeCtx().ctx);
            }
            await flash(d, req, s, makeCtx().ctx);
            const id = await d.identify();
            expect(id.espNode, `${name} ${String(stop)}`).toMatchObject({
              layout: "ours",
              app: { kind: "marked", board: V3.name },
              gate: "pass",
            });
            expect(d.flash.slice(0, 0x9000)).toEqual(image.bytes.slice(0, 0x9000));
          }
        }
      },
    );

    describe("with Start fresh", () => {
      const BOND = V3.flashSize - 0x64000;
      const LFS = V3.flashSize - 0x60000;
      /** Sectors of bond.bin and lfs.bin, which are erased in this order. */
      const SECTORS = 4 + 0x60;
      const withData = (name: string): FakeEsp => {
        const d = starts[name]?.();
        if (d === undefined) throw new Error("no start");
        for (let i = BOND; i < V3.flashSize; i++) d.flash[i] = (i >>> 12) % 251;
        return d;
      };
      type Req = Parameters<typeof flash>[1];
      const requests: Record<string, () => Promise<Req>> = {
        release: async () => ({ image: await release(V3), role: null, keepData: false }),
        "local file": () =>
          Promise.resolve({
            image: localImage("x.bin", merged(V3, appFor(projectOf(V3))), true),
            role: null,
            keepData: false,
          }),
      };
      /** An install that stops after `writes` writes or, past them all, `erased` data sectors. */
      const stopped = async (
        d: FakeEsp,
        req: Req,
        s: MemorySession,
        writes: number,
        erased = 0,
      ) => {
        const eraseData = d.eraseData.bind(d);
        if (writes < 3) d.stopAfter = writes;
        else {
          d.eraseData = () => {
            d.flash.fill(0xff, BOND, BOND + erased * 0x1000);
            return Promise.reject(new Error("cable pulled"));
          };
        }
        await expect(flash(d, req, s, makeCtx().ctx)).rejects.toMatchObject(
          writes < 3 ? { code: "SERIAL_LOST" } : { message: containing("cable pulled") },
        );
        d.eraseData = eraseData;
        d.calls = [];
      };
      const refused = async (d: FakeEsp, req: Req, s: MemorySession, why: string) => {
        const t = makeCtx();
        await expect(flash(d, req, s, t.ctx)).rejects.toMatchObject({
          code: "E_NO_BACKUP",
          message: containing(why),
        });
        expect(d.wrote()).toBe(false);
        expect(t.ui.asked).toEqual([]);
      };
      const cases = ["EmberMesh", "foreign"].flatMap((name) =>
        Object.keys(requests).map((kind) => [name, kind] as const),
      );
      const requestOf = (kind: string): Promise<Req> => {
        const make = requests[kind];
        if (make === undefined) throw new Error("no request");
        return make();
      };

      it.each(cases)("runs again on a %s node with the first backup (%s)", async (name, kind) => {
        const req = await requestOf(kind);
        // After the app, otadata, the table, some of bond, some of lfs, and everything erased.
        for (const [writes, erased] of [
          [1, 0],
          [2, 0],
          [3, 0],
          [3, 2],
          [3, 14],
          [3, SECTORS],
        ] as const) {
          const d = withData(name);
          const s = sessionOf(d);
          await stopped(d, req, s, writes, erased);
          await flash(d, req, s, makeCtx().ctx);
          expect(d.calls.at(-1), `${String(writes)} ${String(erased)}`).toBe("reset");
          expect(d.flash.subarray(BOND).every((x) => x === 0xff)).toBe(true);
          expect((await d.identify()).espNode?.layout).toBe("ours");
        }
      });

      it.each(cases)("is refused on a %s node that ran in between (%s)", async (name, kind) => {
        const req = await requestOf(kind);
        const d = withData(name);
        const s = sessionOf(d);
        await stopped(d, req, s, 3, SECTORS);
        // One byte of a new identity, in the last sector.
        d.flash[LFS + 0x5f123] = 0x42;
        await refused(d, req, s, "stored data");
      });

      it.each(cases)("is refused on a %s node with one sector changed (%s)", async (name, kind) => {
        const req = await requestOf(kind);
        for (const [at, why] of [
          [BOND + 0x3fff, "Bluetooth pairings"],
          [LFS + 0x7000, "stored data"],
        ] as const) {
          const d = withData(name);
          const s = sessionOf(d);
          await stopped(d, req, s, 3);
          d.flash[at] = (d.flash[at] ?? 0) ^ 1;
          await refused(d, req, s, why);
        }
      });

      it("is refused when the new table is not this board's", async () => {
        const d = withData("EmberMesh");
        const s = sessionOf(d);
        d.flash.set(FOREIGN_TABLE, 0x8000);
        await refused(d, await requestOf("release"), s, "partition table");
      });

      it("is refused with another table when the node does not name its board", async () => {
        const d = withData("foreign");
        const s = sessionOf(d);
        d.flash.set(tableFor(V3.flashSize), 0x8000);
        d.flash.set(appFor(null), 0x10000);
        await refused(d, await requestOf("release"), s, "partition table");
      });
    });

    it("a node with the table and an unmarked app is sent to Recover, not to another board", async () => {
      const e: unknown = await backup(
        node(G2, appImage(0x31)),
        plain,
        newSession(),
        makeCtx().ctx,
      ).catch((x: unknown) => x);
      expect(e).toMatchObject({
        code: "E_ESP_UNMARKED",
        message: matching(/interrupted.*use Recover with this node's own backup/),
      });
    });
    it("says an empty app slot is empty, not unmarked", async () => {
      const req = { image: await release(V3), role: null, keepData: true };
      await expect(flash(node(V3, null), req, newSession(), makeCtx().ctx)).rejects.toMatchObject({
        code: "E_NO_BACKUP",
        message: containing("no app in the slot"),
      });
    });
  });

  describe("another board's table", () => {
    // The XIAO has 8 MB as the V3, with a layout of its own.
    const asXiao = (app: Uint8Array | null): FakeEsp => {
      const xiao = opsDeps()
        .em.boards()
        .find((b) => b.name === "xiao-esp32s3");
      if (xiao === undefined) throw new Error("no xiao");
      return new FakeEsp(nodeFlash(V3.flashSize, app), xiao);
    };
    it("is refused for every operation when the app is not marked for this board", async () => {
      const d = asXiao(appFor(null));
      const img = await release(d.board);
      const s = sessionOf(d);
      const runs = [
        () => flash(d, { image: img, role: null, keepData: true }, s, makeCtx().ctx),
        () => backup(d, plain, s, makeCtx().ctx),
        () => erase(d, { files: ["bond.bin"] }, s, makeCtx().ctx),
      ];
      for (const run of runs) {
        for (const b of [V3, SUPREME]) {
          await expect(run(), b.name).rejects.toMatchObject({
            code: "E_ESP_OTHER_TABLE",
            message: containing(boardLabel(b.name)),
          });
        }
      }
      expect(d.wrote()).toBe(false);
    });
    it("names the marked board when the app is marked", async () => {
      const d = asXiao(appFor(projectOf(V3)));
      await expect(backup(d, plain, newSession(), makeCtx().ctx)).rejects.toMatchObject({
        code: "E_ESP_OTHER_BOARD",
        message: containing(boardLabel(V3.name)),
      });
    });
  });

  describe("backup, erase and restore", () => {
    const ops = (d: FakeEsp): (() => Promise<unknown>)[] => [
      () => backup(d, plain, newSession(), makeCtx().ctx),
      () => erase(d, { files: ["bond.bin"] }, newSession(), makeCtx().ctx),
      () =>
        restore(
          d,
          {
            archive: new Uint8Array(1),
            passphrase: null,
            mode: "data-only",
            app: "keep",
            cloneIdentity: false,
          },
          newSession(),
          makeCtx().ctx,
        ),
    ];
    it("refuse a node marked for another board before reading or writing", async () => {
      const d = node(V3, appFor(projectOf(SUPREME)));
      for (const run of ops(d)) {
        await expect(run()).rejects.toMatchObject({ code: "E_ESP_OTHER_BOARD" });
      }
      expect(d.calls).toEqual(["identify", "identify", "identify"]);
    });
    it("refuse an unmarked image on a board that marks its images", async () => {
      const d = node(V4, appFor(null));
      for (const run of ops(d)) {
        await expect(run()).rejects.toMatchObject({ code: "E_ESP_UNMARKED" });
      }
      expect(d.wrote()).toBe(false);
      expect(d.reads).toBe(0);
    });
    it("back up and erase a node marked for the board, and one with no app", async () => {
      for (const app of [appFor(projectOf(V3)), null]) {
        const d = node(V3, app);
        const s = newSession();
        await backup(d, plain, s, makeCtx().ctx);
        expect(s.backups).toHaveLength(1);
        await erase(d, { files: ["bond.bin"] }, s, makeCtx().ctx);
        expect(d.calls).toContain("eraseData");
      }
    });
    it("take an unmarked T-Deck only when its app holds the board's name", async () => {
      const named = appImage(0x22, 0x800);
      named.set(new TextEncoder().encode("LilyGo T-Deck"), 0x300);
      const s = newSession();
      await backup(node(TDECK, named), plain, s, makeCtx().ctx);
      expect(s.backups).toHaveLength(1);
      await expect(
        backup(node(TDECK, appFor(null)), plain, newSession(), makeCtx().ctx),
      ).rejects.toMatchObject({ code: "E_ESP_UNMARKED" });
    });
    it("judge the bytes read, not only what identify said", async () => {
      const d = node(V3, appFor(projectOf(V3)));
      await checkEspLabel(d, d.flash);
      await expect(
        checkEspLabel(d, nodeFlash(V3.flashSize, appFor(projectOf(SUPREME)))),
      ).rejects.toMatchObject({ code: "E_ESP_OTHER_BOARD" });
      await expect(checkEspLabel(d, undefined)).rejects.toMatchObject({ code: "E_ESP_UNCHECKED" });
    });
  });

  // What the archive holds is given, so the codec is out of the picture.
  const holding = (d: FakeEsp): void => {
    const em = opsDeps().em;
    setOpsDeps({
      em: {
        ...em,
        unpackArchive: (board) => ({
          meta: {
            board,
            chip: "ESP32-S3",
            source: "t",
            device: MAC,
            files: d.board.backupFiles.map((f) => f.name),
          },
          // Copies: an operation zeroes what it opened.
          files: Object.fromEntries(filesOf(d)),
        }),
      },
    });
  };
  const archive = { archive: new Uint8Array(1), passphrase: null };

  describe("writing a whole backup", () => {
    it("recovers a node that runs another board's image from its own backup", async () => {
      const good = node(V3, appFor(projectOf(V3)));
      holding(good);
      const d = node(V3, appFor(projectOf(SUPREME)));
      await recover(d, archive, newSession(), makeCtx().ctx);
      expect(d.calls).toEqual(["identify", "eraseChip", "writeData", "reset"]);
    });
    it("does not write a backup whose app is marked for another board", async () => {
      holding(node(V3, appFor(projectOf(SUPREME))));
      const d = node(V3, appFor(projectOf(V3)));
      await expect(recover(d, archive, newSession(), makeCtx().ctx)).rejects.toMatchObject({
        code: "E_ESP_OTHER_BOARD",
      });
      await expect(
        restore(
          d,
          { ...archive, mode: "full", app: "backup", cloneIdentity: false },
          newSession(),
          makeCtx().ctx,
        ),
      ).rejects.toMatchObject({ code: "E_ESP_OTHER_BOARD" });
      expect(d.wrote()).toBe(false);
    });
  });

  it("a backup whose table lacks the slot that starts is refused for any app of another board", async () => {
    const full = new Uint8Array(V3.flashSize).fill(0xff);
    full.set(tableEntry(1, 0, 0xd000, 0x2000, "otadata"), 0x8000);
    full.set(tableEntry(0, 0x10, 0x10000, 0x100000, "ota_0"), 0x8020);
    full.set(tableEntry(0, 0x12, 0x110000, 0x100000, "ota_2"), 0x8040);
    full.set(otaEntry(2), 0xd000);
    full.set(appFor(projectOf(V3)), 0x10000);
    const d = new FakeEsp(full, V3);
    await checkEspLabel(d, full, "backup");
    full.set(appFor(projectOf(SUPREME)), 0x110000);
    await expect(checkEspLabel(d, full, "backup")).rejects.toMatchObject({
      code: "E_ESP_OTHER_BOARD",
    });
  });

  describe("a whole backup without this board's mark", () => {
    const unmarked = (): FakeEsp => node(V3, appFor(null));
    const xiaoTable = (): FakeEsp => {
      const d = node(V3, appFor(null));
      d.flash.set(oursTable(), 0x8000);
      return d;
    };
    const run = (d: FakeEsp, ctx = makeCtx().ctx): Promise<void> =>
      restore(
        d,
        { ...archive, mode: "full", app: "backup", cloneIdentity: false },
        newSession(),
        ctx,
      );
    it("is not restored", async () => {
      for (const [from, code] of [
        [unmarked, "E_ESP_UNMARKED"],
        [xiaoTable, "E_ESP_OTHER_TABLE"],
      ] as const) {
        holding(from());
        const d = node(V3, appFor(projectOf(V3)));
        await expect(run(d)).rejects.toMatchObject({ code, message: containing("this") });
        expect(d.wrote()).toBe(false);
      }
    });
    it("is restored on a T-Deck when its app holds the board's name", async () => {
      const named = appImage(0x22, 0x800);
      named.set(new TextEncoder().encode("LilyGo T-Deck"), 0x300);
      holding(node(TDECK, named));
      const d = node(TDECK, appFor(projectOf(TDECK)));
      await run(d);
      expect(d.calls).toContain("writeData");
    });
    it("is recovered after a question of its own", async () => {
      for (const from of [unmarked, xiaoTable]) {
        holding(from());
        const d = node(V3, appFor(projectOf(V3)));
        const no = makeCtx();
        no.ui.decline = ["Board not confirmed"];
        await expect(recover(d, archive, newSession(), no.ctx)).rejects.toMatchObject({
          code: "E_CANCELLED",
        });
        expect(d.wrote()).toBe(false);
        const yes = makeCtx();
        await recover(d, archive, newSession(), yes.ctx);
        expect(yes.ui.titles()).toContain("Board not confirmed");
        expect(d.calls).toContain("eraseChip");
      }
      holding(node(V3, appFor(projectOf(V3))));
      const t = makeCtx();
      await recover(node(V3, null), archive, newSession(), t.ctx);
      expect(t.ui.titles()).not.toContain("Board not confirmed");
    });
  });

  describe("a local file", () => {
    const local = (b: BoardInfo, app: Uint8Array) => ({
      image: localImage("x.bin", merged(b, app), true),
      role: null,
      keepData: true,
    });
    it("goes on when it is marked for the board", async () => {
      const d = node(V3, appFor(projectOf(V3)));
      await flash(d, local(V3, appFor(projectOf(V3), 0x55)), sessionOf(d), makeCtx().ctx);
      expect(d.wrote()).toBe(true);
    });
    it("on a node that does not say its board needs a backup, and backupFirst reads no such node", async () => {
      const d = node(V3, appFor(null));
      const req = local(V3, appFor(projectOf(V3), 0x55));
      const save = vi.fn(() => Promise.resolve());
      await expect(
        flash(d, { ...req, skipBackup: true }, newSession(), makeCtx().ctx),
      ).rejects.toMatchObject({ code: "E_NO_BACKUP" });
      const backupFirst = { passphrase: "correct horse battery", save };
      const t = makeCtx();
      await expect(flash(d, { ...req, backupFirst }, newSession(), t.ctx)).rejects.toMatchObject({
        code: "E_ESP_UNMARKED",
      });
      // As Back up refuses it: before anything is asked, read or written.
      expect(t.ui.titles()).toEqual([]);
      expect(d.reads).toBe(0);
      expect(save).not.toHaveBeenCalled();
      expect(d.wrote()).toBe(false);
    });
    it("takes an unmarked T-Deck file whose app holds the board's name", async () => {
      const named = appFor("embermesh-companion");
      const app = new Uint8Array(named.length + 0x100);
      app.set(named);
      app.set(new TextEncoder().encode("LilyGo T-Deck"), named.length);
      const d = node(TDECK, appFor(projectOf(TDECK)));
      for (const file of [app, merged(TDECK, app)]) {
        await expect(checkEspFile(d, file, null)).resolves.toBe(true);
      }
      await expect(checkEspFile(d, merged(TDECK, app), app)).resolves.toBe(true);
      await expect(checkEspFile(d, merged(TDECK, named), null)).rejects.toMatchObject({
        code: "E_ESP_UNMARKED",
      });
      await expect(checkEspFile(node(V4, null), app, null)).rejects.toMatchObject({
        code: "E_ESP_UNMARKED",
      });
    });
    it("is refused when marked for another board, or for none on a board that marks its images", async () => {
      const d = node(V3, appFor(projectOf(V3)));
      for (const [app, code] of [
        [appFor(projectOf(SUPREME)), "E_ESP_OTHER_BOARD"],
        [appFor(null), "E_ESP_UNMARKED"],
      ] as const) {
        await expect(
          flash(d, local(V3, app), sessionOf(d), makeCtx().ctx),
          code,
        ).rejects.toMatchObject({ code });
      }
      // An app alone, too.
      await expect(
        flash(
          d,
          { image: localImage("a.bin", appFor(projectOf(V4)), true), role: null, keepData: true },
          sessionOf(d),
          makeCtx().ctx,
        ),
      ).rejects.toMatchObject({ code: "E_ESP_OTHER_BOARD" });
      expect(d.wrote()).toBe(false);
    });
    it("is refused with another board's EmberMesh layout, whatever that board's flash size", async () => {
      // The XIAO's 8 MB layout on a V3 (8 MB) and a V4 (16 MB).
      for (const b of [V3, V4]) {
        const d = node(b, appFor(projectOf(b)));
        const image = localImage("xiao.bin", mergedImage(appFor(null)), true);
        await expect(
          flash(d, { image, role: null, keepData: true }, sessionOf(d), makeCtx().ctx),
          b.name,
        ).rejects.toMatchObject({ code: "E_ESP_OTHER_TABLE", message: containing("This file") });
        expect(d.wrote()).toBe(false);
      }
    });
    it("with another board's layout goes on to em-web's rules when its app is marked for this one", async () => {
      const d = node(V3, appFor(projectOf(V3)));
      const file = mergedImage(appFor(projectOf(V3)));
      await expect(checkEspFile(d, file, null)).resolves.toBe(true);
    });
    it("with this board's layout must be marked even when it is not installed like a release", async () => {
      const d = node(V3, appFor(projectOf(V3)));
      await expect(checkEspFile(d, merged(V3, appFor(null)), null)).rejects.toMatchObject({
        code: "E_ESP_UNMARKED",
      });
    });
    it("holding only an app is refused when it is EmberMesh's without a mark, on a board with one", async () => {
      const app = appFor("embermesh-companion");
      await expect(checkEspFile(node(V3, null), app, null)).rejects.toMatchObject({
        code: "E_ESP_UNMARKED",
      });
      // Other firmware, and a board without a marker, are not judged by the name.
      await expect(checkEspFile(node(V3, null), appFor("meshcore"), null)).resolves.toBe(true);
      await expect(checkEspFile(node(RAK3112, null), app, null)).resolves.toBe(true);
    });
    it("asks about the board when neither the file nor the board has a marker", async () => {
      const d = node(RAK3112, appFor(null));
      const t = makeCtx();
      await flash(d, local(RAK3112, appFor(null, 0x55)), sessionOf(d), t.ctx);
      expect(t.ui.asked.at(-1)?.body).toContain("Board not confirmed");
    });
  });
});

describe("an em-web without the checks", () => {
  it("runs the operations as before", async () => {
    const real = opsDeps().em;
    const old = ESP_BOARDS.map(asOldEm);
    setOpsDeps({
      em: { ...real, ...standInEm(real), boards: () => old, espChecks: null },
    });
    const d = new FakeEsp(nodeFlash(RAK3112.flashSize, appFor(projectOf(V4))), asOldEm(RAK3112));
    expect((await d.identify()).espNode).toBeNull();
    await backup(d, plain, newSession(), makeCtx().ctx);
    await flash(
      d,
      { image: await release(RAK3112), role: null, keepData: true },
      newSession(),
      makeCtx().ctx,
    );
    expect(d.calls).toContain("install");
  });
});

describe("the stand-in checks", () => {
  it("answer as em-web does", (t) => {
    const em = opsDeps().em;
    const real = em.espChecks;
    if (real === null) {
      t.skip();
      return;
    }
    const heads = [
      new Uint8Array(0),
      new Uint8Array(0x70).fill(0xff),
      ...[null, ...ESP_BOARDS.map(projectOf)].map((p) => appFor(p).subarray(0, 0x70)),
    ];
    for (const b of ESP_BOARDS) {
      expect(em.boards().find((x) => x.name === b.name)).toMatchObject({
        flashSize: b.flashSize,
        usb: b.usb,
        usbIds: b.usbIds,
        embeddedPsram: b.embeddedPsram,
        appMarker: b.appMarker,
      });
      const table = tableFor(b.flashSize);
      expect(em.espTableKind(b.name, table).kind).toBe("ours");
      for (const h of heads) {
        expect(standInChecks.espAppBoard(h)).toEqual(real.espAppBoard(h));
        expect(standInChecks.espBoardGate(b.name, h)).toBe(real.espBoardGate(b.name, h));
      }
      for (const [w4, w5] of [...Object.values(PSRAM_WORDS), [0, undefined] as const]) {
        expect(standInChecks.espPsramCheck(b.name, w4, w5)).toEqual(
          real.espPsramCheck(b.name, w4, w5),
        );
      }
    }
  });
});
