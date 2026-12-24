// The shared-identity warning reaches the confirm before the first write, through the real driver
// and em-web on the simulated board.
import { describe, expect, it, vi } from "vitest";
import { useFastClock } from "../fast-clock";
import { sharedBootloaderWarning } from "../../src/drivers/nrf52/shared-bootloader";
import { OpError } from "../../src/ops/common";
import { erase } from "../../src/ops/erase";
import { flash } from "../../src/ops/flash";
import * as em from "../../vendor/em-web/em_web.js";
import { NrfRig, STOCK_ID } from "./nrf-rig";
import { useOps } from "./setup";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

useOps();
useFastClock();

const CASES = [
  {
    board: "xiao-nrf52840",
    model: "Seeed XIAO nRF52840",
    boardId: "nRF52840-SeeedXiao-v1",
    usb: { bootVid: 0x2886, bootPid: 0x0044 },
  },
  { board: "rak4631", model: "WisBlock RAK4631", boardId: STOCK_ID, usb: {} },
];

async function rig(c: (typeof CASES)[number], boardId = c.boardId): Promise<NrfRig> {
  const info = em.boards().find((b) => b.name === c.board);
  if (info === undefined) throw new Error("no board");
  const r = new NrfRig({ board: c.usb, model: c.model, bootBoardId: boardId }, info);
  await r.sign();
  return r;
}

function expected(c: (typeof CASES)[number]): string {
  const w = sharedBootloaderWarning(c.board, {
    version: "",
    model: c.model,
    boardId: c.boardId,
    softdevice: null,
  });
  if (w === null) throw new Error("this case should warn");
  return w;
}

describe("shared bootloader identity in the confirm", () => {
  it.each(CASES)("$board: before an erase writes anything", async (c) => {
    const r = await rig(c);
    r.decline = ["Erase data"];
    const d = r.driver();
    const t = r.ctx();
    await expect(erase(d, { files: ["lfs.bin"] }, r.session, t.ctx)).rejects.toThrow(OpError);
    expect(r.bodies[0]).toContain(`Check the board: ${expected(c)}`);
    expect(t.logs).toContainEqual({ level: "warn", text: expected(c) });
    // The device panel shows the identity's facts.
    expect(d.identity?.facts).toContainEqual({ label: "Check the board", value: expected(c) });
    expect(r.fb.dfus).toEqual([]);
  });

  it.each(CASES)("$board: in the install's confirm", async (c) => {
    const r = await rig(c);
    r.fb.appArea.fill(0xff);
    r.fb.dataAnswers = [{ from: "hand" }];
    r.decline = ["Install firmware"];
    await expect(
      flash(
        r.driver(),
        { image: r.images.app, role: "companion", keepData: true },
        r.session,
        r.ctx().ctx,
      ),
    ).rejects.toThrow(OpError);
    expect(r.confirms.map((x) => x.title)).toEqual(["Install firmware"]);
    expect(r.bodies[0]).toContain(expected(c));
    expect(r.fb.dfus).toEqual([]);
  });

  it("is absent when the drive shows an identity of the board's own", async () => {
    const c = CASES[1];
    if (c === undefined) throw new Error("no case");
    const r = await rig(c, "RAK4631-R");
    r.decline = ["Erase data"];
    await expect(erase(r.driver(), { files: ["lfs.bin"] }, r.session, r.ctx().ctx)).rejects.toThrow(
      OpError,
    );
    expect(r.bodies[0]).not.toContain("Check the board");
  });
});
