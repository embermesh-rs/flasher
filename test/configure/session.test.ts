import { afterEach, describe, expect, it, vi } from "vitest";
import { checkBack, identify, startedAfter } from "../../src/configure/node";
import { SessionError } from "../../src/configure/session";
import { SimNode, SimPort } from "../../src/configure/sim";
import { bench, opened, type Bench } from "./helpers";

let b: Bench;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await b.session.close();
});

const code = (c: SessionError["code"]) => expect.objectContaining({ code: c }) as SessionError;

/** The node does not answer the first time it is asked `command`. */
function loseOnce(bench: Bench, command: string): void {
  const run = bench.node.run.bind(bench.node);
  let lost = false;
  vi.spyOn(bench.node, "run").mockImplementation((line) => {
    if (!lost && line.endsWith(command)) {
      lost = true;
      return null;
    }
    return run(line);
  });
}

describe("asking", () => {
  it("sends nothing on opening", async () => {
    b = await opened();
    await new Promise((r) => setTimeout(r, 30));
    expect(b.session.state).toBe("open");
    expect(b.node.ran).toEqual([]);
    expect(b.lines).toEqual([]);
  });

  it("gives each command its own reply, also when asked at once", async () => {
    b = await opened();
    const r = await Promise.all([
      b.session.ask("get name"),
      b.session.ask("board"),
      b.session.ask("get tx"),
    ]);
    expect(r).toEqual(["> Repeater", "RAK 4631", "> 22"]);
  });

  it("is not misled by log lines before, inside and after a reply", async () => {
    b = await opened();
    vi.spyOn(b.node, "run").mockImplementation((line) => {
      const tag = line.slice(0, 3);
      b.port.emit("[000.100] INFO em_app: -> zz|> wrong\r\n");
      b.port.emit(`\r\n  -> ${tag}> Hill[000.101] WARN em_radio: rx -> 12\r\ntop\r\n`);
      return null;
    });
    await expect(b.session.ask("get name")).resolves.toBe("> Hilltop");
    expect(b.lines.map((l) => l.text)).toContain("[000.101] WARN em_radio: rx -> 12");
  });

  it("joins a reply that comes one byte at a time, characters split included", async () => {
    b = await opened();
    vi.spyOn(b.node, "run").mockImplementation((line) => {
      const bytes = new TextEncoder().encode(`\r\n  -> ${line.slice(0, 3)}> Zoë 🔥\r\n`);
      for (const x of bytes) b.port.emitBytes(Uint8Array.of(x));
      return null;
    });
    await expect(b.session.ask("get name")).resolves.toBe("> Zoë 🔥");
  });

  it("times out, and the late reply does not answer the next command", async () => {
    b = await opened();
    const run = b.node.run.bind(b.node);
    let late = "";
    vi.spyOn(b.node, "run").mockImplementation((line) => {
      if (line.endsWith("get name")) {
        late = line.slice(0, 3);
        return null;
      }
      b.port.emit(`  -> ${late}> Late\r\n`);
      return run(line);
    });
    await expect(b.session.ask("get name")).rejects.toEqual(code("TIMEOUT"));
    await expect(b.session.ask("get tx")).resolves.toBe("> 22");
  });

  it("marks the reply to a command that reads a password, and holds back its half", async () => {
    b = await opened();
    b.node.prefs.set("guest.password", "campfire");
    const tails: string[] = [];
    b.session.listen({ tail: (t) => tails.push(t) });
    await b.session.ask("get guest.password", { secretReply: true });
    expect(b.lines.filter((l) => l.text.includes("campfire")).map((l) => l.secret)).toEqual([true]);
    expect(tails.join("\n")).not.toContain("campfire");
  });

  it("marks the echo and the reply of a command that holds a password, and its own replies", async () => {
    b = await opened();
    vi.spyOn(b.node, "run").mockImplementation((l) => `${l.slice(0, 3)}Error: abc is taken`);
    await b.session.ask("set guest.password abc");
    const reply = b.lines.find((l) => l.text.includes("taken"));
    expect(reply).toMatchObject({ secret: true, asked: true });
    b.port.emit("  -> Error: abc\r\n");
    await vi.waitFor(() => {
      expect(b.lines.at(-1)).toMatchObject({ secret: false, asked: false });
    });
  });

  it("says when a typed line is written, which can be after an answer it waits for", async () => {
    b = await opened("repeater", { replyMs: 40 });
    const order: string[] = [];
    const asked = b.session.ask("get name").then(() => order.push("answer"));
    const sent = b.session.send("ver", () => order.push("writing"));
    await Promise.all([asked, sent]);
    expect(order).toEqual(["answer", "writing"]);
  });

  it.each(["get name\rerase", "get name\nerase", "a\u0000b", "a\u001b[2J", "a\u0085b", "a\u2028b"])(
    "refuses %j before anything is sent",
    async (line) => {
      b = await opened();
      await expect(b.session.ask(line)).rejects.toEqual(code("BAD_INPUT"));
      await expect(b.session.send(line)).rejects.toEqual(code("BAD_INPUT"));
      await b.session.ask("board");
      expect(b.node.ran).toEqual(["board"]);
    },
  );
});

describe("the link", () => {
  it("fails the waiting command on unplug, waits, and opens the port when it is back", async () => {
    b = await opened();
    vi.spyOn(b.node, "run").mockImplementationOnce(() => {
      b.port.unplug();
      return null;
    });
    const asked = b.session.ask("get name");
    const queued = b.session.ask("set name Other");
    await expect(asked).rejects.toEqual(code("LOST"));
    await expect(queued).rejects.toEqual(code("LOST"));
    expect(b.session.state).toBe("away");
    b.port.plugIn();
    await vi.waitFor(() => {
      expect(b.session.state).toBe("open");
    });
    await expect(b.session.ask("get name")).resolves.toBe("> Repeater");
    expect(b.node.ran).toEqual(["get name"]);
  });

  it("asks for a port when it does not come back, and takes one the person picked", async () => {
    b = await opened("repeater", {}, { returnMs: 40 });
    b.port.unplug();
    await vi.waitFor(() => {
      expect(b.session.state).toBe("lost");
    });
    const other = b.ports.plug(new SimPort(new SimNode("companion"), { replyMs: 1, logMs: 0 }));
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- a stand-in
    await b.session.resume(other);
    await expect(b.session.ask("get role")).resolves.toBe("> companion");
  });

  it("restarts the node and finds it again", async () => {
    b = await opened();
    b.node.configured = true;
    b.node.prefs.set("radio", "910.525,62.5,7,5");
    await expect(b.session.restart()).resolves.toMatch(/^OK/);
    expect(b.states).toEqual(["opening", "open", "away", "open"]);
    await expect(checkBack(b.session, b.node.key, 5)).resolves.toEqual({
      kind: "ok",
      transmit: "open",
    });
  });

  it("resolves a restart behind a USB bridge, where the port stays", async () => {
    b = await opened("repeater", { rebootMs: 60_000 }, { leaveMs: 30 });
    await b.session.restart();
    expect(b.states).toEqual(["opening", "open"]);
  });

  it("notices another node after a restart", async () => {
    b = await opened();
    await expect(checkBack(b.session, "ab".repeat(32), 5)).resolves.toEqual({ kind: "other" });
  });

  it("closes the port, rejects what waits, and can open again at another speed", async () => {
    b = await opened();
    vi.spyOn(b.node, "run").mockReturnValueOnce(null);
    const asked = b.session.ask("get name");
    const refused = expect(asked).rejects.toEqual(code("CLOSED"));
    await new Promise((r) => setTimeout(r, 10));
    await b.session.close();
    await refused;
    expect(b.port.readable).toBeNull();
    await expect(b.session.ask("get name")).rejects.toEqual(code("LOST"));
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- a stand-in
    await b.session.open(b.port, 115200);
    await b.session.changeBaud(9600);
    expect(b.session.baud).toBe(9600);
    await expect(b.session.ask("get name")).resolves.toBe("> Repeater");
  });

  it("waits for the browser to finish closing before it opens again", async () => {
    b = await opened();
    const close = b.port.close.bind(b.port);
    vi.spyOn(b.port, "close").mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 40));
      await close();
    });
    void b.session.close();
    expect(b.session.state).toBe("closed");
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- a stand-in
    await b.session.open(b.port, 115200);
    await expect(b.session.ask("get name")).resolves.toBe("> Repeater");
  });

  it("tells whether the node started again since a moment, by its own clock", async () => {
    b = await opened();
    const since = Date.now() - 5000;
    await expect(startedAfter(b.session, since)).resolves.toBe(false);
    b.node.boot();
    await expect(startedAfter(b.session, since)).resolves.toBe(true);
    b.node.startedAt = null;
    await expect(startedAfter(b.session, since)).resolves.toBeNull();
  });

  it("says so when the port cannot be opened, and is closed after that", async () => {
    b = bench();
    b.port.unplug();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- a stand-in
    await expect(b.session.open(b.port, 115200)).rejects.toEqual(code("OPEN_FAILED"));
    expect(b.session.state).toBe("closed");
  });
});

describe("identify", () => {
  it.each(["repeater", "companion"])("knows a %s and only reads", async (role) => {
    b = await opened(role);
    const found = await identify(b.session, 5);
    expect(found).toMatchObject({ kind: "node", role, version: "1.19.0.1", key: b.node.key });
    expect(b.node.ran).toEqual(["get role", "ver", "board", "get public.key"]);
  });

  it("names a role without a form", async () => {
    b = await opened("observer");
    await expect(identify(b.session, 5)).resolves.toEqual({ kind: "no-form", role: "observer" });
    await b.session.close();
    b = await opened("sensor");
    await expect(identify(b.session, 5)).resolves.toEqual({ kind: "no-form", role: "sensor" });
  });

  it("does not take other firmware for EmberMesh", async () => {
    b = await opened();
    b.node.version = "v1.9.0 (Build: 1 Jan 2026)";
    await expect(identify(b.session, 5)).resolves.toMatchObject({ kind: "foreign" });
  });

  // QA: one lost reply.
  it("does not take one lost ver for another firmware", async () => {
    b = await opened();
    loseOnce(b, "ver");
    await expect(identify(b.session, 10)).resolves.toMatchObject({ kind: "node" });
  });

  it("does not take the same node for another one after one lost public.key", async () => {
    b = await opened();
    loseOnce(b, "get public.key");
    const found = await identify(b.session, 10);
    if (found.kind !== "node") throw new Error(found.kind);
    await expect(checkBack(b.session, found.key, 10)).resolves.toMatchObject({ kind: "ok" });
  });

  it("never names another firmware or another node when there is only silence", async () => {
    b = await opened("repeater", {}, { replyMs: 15 });
    const run = b.node.run.bind(b.node);
    vi.spyOn(b.node, "run").mockImplementation((l) => (/ver$|public.key$/.test(l) ? null : run(l)));
    await expect(identify(b.session, 5)).resolves.toEqual({ kind: "silent" });
    await expect(checkBack(b.session, "ab".repeat(32), 5)).resolves.toMatchObject({
      kind: "ok",
      unsure: true,
    });
  });

  it("takes the late reply to a tagged ver, and passes over that of another command", async () => {
    b = await opened("repeater", {}, { replyMs: 40 });
    const run = b.node.run.bind(b.node);
    let untagged = "";
    vi.spyOn(b.node, "run").mockImplementation((l) => {
      if (/^..[|]ver$/.test(l)) return null;
      return l === "ver" ? untagged : run(l);
    });
    untagged = `a7|${b.node.version}`;
    await expect(identify(b.session, 5)).resolves.toMatchObject({ kind: "node" });
    for (untagged of ["> repeater", "a7|> Hilltop", "??: role"])
      await expect(identify(b.session, 5)).resolves.toEqual({ kind: "silent" });
    untagged = "v1.9.0 (Build: 1 Jan 2026)";
    await expect(identify(b.session, 5)).resolves.toMatchObject({ kind: "foreign" });
  });

  it("copes with a node that needs twice the usual time for every reply", async () => {
    b = await opened("repeater", { replyMs: 100 }, { replyMs: 50 });
    await expect(identify(b.session, 5)).resolves.toMatchObject({ kind: "node", key: b.node.key });
    // What it learned from the first replies: no timeout any more.
    await expect(b.session.ask("get name")).resolves.toBe("> Repeater");
  });

  it("says when nothing answers", async () => {
    b = await opened("repeater", {}, { replyMs: 15 });
    vi.spyOn(b.node, "run").mockReturnValue(null);
    await expect(identify(b.session, 5)).resolves.toEqual({ kind: "silent" });
  });
});

describe("whether the node started since", () => {
  /** A node that takes `tookMs` to say `reply`. */
  const slow = (reply: string, tookMs: number) => ({
    ask: async () => {
      await vi.advanceTimersByTimeAsync(tookMs);
      return reply;
    },
  });
  const up = (s: number) => `{"battery_mv":4012,"uptime_secs":${String(s)},"errors":0}`;

  it("is answered only when it is the same for the question and the answer", async () => {
    b = bench();
    vi.useFakeTimers({ now: 1_000_000 });
    const ago = (s: number) => Date.now() - s * 1000;
    await expect(startedAfter(slow(up(3), 100), ago(10))).resolves.toBe(true);
    await expect(startedAfter(slow(up(60), 100), ago(10))).resolves.toBe(false);
    // It ran for 12 s by the end of a wait of 8 s: that began before or after, nobody knows.
    await expect(startedAfter(slow(up(12), 8000), ago(10))).resolves.toBeNull();
    await expect(startedAfter(slow("not available", 1), ago(10))).resolves.toBeNull();
  });

  it("counts the time of the try that was answered", async () => {
    b = bench();
    vi.useFakeTimers({ now: 1_000_000 });
    const since = Date.now() - 1000;
    let tries = 0;
    const s = {
      ask: async () => {
        await vi.advanceTimersByTimeAsync(5000);
        if (++tries === 1) throw new SessionError("TIMEOUT", "");
        return up(3);
      },
    };
    // It started 7 s after `since`, and 3 s after it was first asked.
    await expect(startedAfter(s, since)).resolves.toBe(true);
  });
});
