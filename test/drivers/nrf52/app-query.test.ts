import { describe, expect, it } from "vitest";
import { useFastClock } from "../../fast-clock";
import { cliReplies, queryAppVersion } from "../../../src/drivers/nrf52/app-query";
import { FakeSerial, asPort } from "../../transport/fake-serial";
import { BUILD, CliPort, type CliRole } from "./fake-cli";

useFastClock();

const FAST = { budgetMs: 300, quietMs: 0 };
const dec = new TextDecoder();

function sent(p: CliPort): string {
  return p.written.map((b) => dec.decode(b)).join("");
}

describe("cliReplies", () => {
  it("finds the reply lines of each role's byte format", () => {
    // Repeater console: echo, CRLF, reply (cli_console.rs reply_format: "\r\n  -> OK\r\n").
    expect(cliReplies("ver\r\n  -> EmberMesh v1.19.0.1 (Build: 7 Dec 2026)\r\n")).toEqual([
      "EmberMesh v1.19.0.1 (Build: 7 Dec 2026)",
    ]);
    // Companion: banner first (usb_demux.rs BANNER).
    expect(
      cliReplies("\r\n=== ZephCore Companion ===\r\nget role\r\n  -> > companion\r\n"),
    ).toEqual(["> companion"]);
    // Observer: a blank line after the reply.
    expect(cliReplies("get role\r\n  -> observer\r\n\r\n")).toEqual(["observer"]);
  });

  it("waits for the line end and ignores log lines", () => {
    expect(cliReplies("ver\r\n  -> EmberMesh v1.19")).toEqual([]);
    expect(cliReplies("INFO fw_nrf: rx 12 bytes\r\n")).toEqual([]);
    expect(cliReplies("")).toEqual([]);
  });
});

describe("queryAppVersion", () => {
  const roles: [CliRole, string | null][] = [
    ["repeater", "repeater"],
    ["room_server", "room_server"],
    ["sensor", "sensor"],
    ["companion", "companion"],
    ["observer", "observer"],
  ];
  for (const [role, want] of roles) {
    it(`reads the version of a ${role} with read-only commands`, async () => {
      const serial = new FakeSerial();
      const p = new CliPort(role, serial, 0x0006);
      const v = await queryAppVersion(asPort(p), FAST);
      expect(v).toEqual({ product: "EmberMesh", version: "1.19.0.1", build: BUILD, role: want });
      expect(p.lines).toEqual(["get role", role === "observer" ? "get version" : "ver"]);
      // Only those bytes went out, and the port is closed again.
      expect(sent(p)).toBe(`get role\r${role === "observer" ? "get version" : "ver"}\r`);
      expect(p.opened).toBe(false);
      expect(p.openCalls).toEqual([{ baudRate: 115200 }]);
    });
  }

  it("asks only `ver` when the role is known from the USB ids (PID 0x0004)", async () => {
    const p = new CliPort("repeater", new FakeSerial());
    const v = await queryAppVersion(asPort(p), { ...FAST, role: "repeater" });
    expect(v?.version).toBe("1.19.0.1");
    expect(v?.role).toBe("repeater");
    expect(p.lines).toEqual(["ver"]);
  });

  it("reassembles replies split across reads, with log lines in between", async () => {
    const p = new CliPort("room_server", new FakeSerial());
    p.chunk = 3;
    p.logLines = ["INFO em: advert from Somebody", "  WARN -- not a reply"];
    const v = await queryAppVersion(asPort(p), FAST);
    expect(v?.version).toBe("1.19.0.1");
    expect(v?.role).toBe("room_server");
  });

  it("gives null for a KISS modem (silent) after one line, within the budget", async () => {
    const p = new CliPort("kiss", new FakeSerial());
    const t0 = Date.now();
    expect(await queryAppVersion(asPort(p), FAST)).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1000);
    // Silence after `get role`: nothing more is sent.
    expect(sent(p)).toBe("get role\r");
    expect(p.opened).toBe(false);
  });

  it("gives null when the reply comes after the budget", async () => {
    const p = new CliPort("repeater", new FakeSerial());
    p.delayMs = 500;
    expect(await queryAppVersion(asPort(p), { budgetMs: 150, quietMs: 0 })).toBeNull();
    expect(p.opened).toBe(false);
  });

  it("keeps the role when the version reply is not a version", async () => {
    const p = new CliPort("sensor", new FakeSerial(), 0x0006, "garbage \u0001");
    const v = await queryAppVersion(asPort(p), FAST);
    expect(v).toEqual({ product: null, version: null, build: null, role: "sensor" });
  });

  it("reports another firmware's version text without calling it EmberMesh", async () => {
    const p = new CliPort("repeater", new FakeSerial(), 0x0004, "v1.17.4");
    const v = await queryAppVersion(asPort(p), { ...FAST, role: "repeater" });
    expect(v).toEqual({ product: null, version: "1.17.4", build: BUILD, role: "repeater" });
  });

  it("gives null, never throws, when the port cannot be opened", async () => {
    const p = new CliPort("repeater", new FakeSerial());
    p.openError = new DOMException("busy", "NetworkError");
    expect(await queryAppVersion(asPort(p), FAST)).toBeNull();
  });

  it("gives null on a cancel", async () => {
    const p = new CliPort("repeater", new FakeSerial());
    const ac = new AbortController();
    ac.abort();
    expect(await queryAppVersion(asPort(p), { ...FAST, signal: ac.signal })).toBeNull();
    expect(p.opened).toBe(false);
  });

  it("gives null when the device vanishes mid-query", async () => {
    const p = new CliPort("kiss", new FakeSerial());
    setTimeout(() => {
      p.unplug();
    }, 20);
    expect(await queryAppVersion(asPort(p), { budgetMs: 1000, quietMs: 0 })).toBeNull();
  });
});
