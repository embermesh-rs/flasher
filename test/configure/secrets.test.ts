import { describe, expect, it } from "vitest";
import { MAX_ROWS, Scrollback } from "../../src/configure/scrollback";
import {
  MASK,
  maskCommand,
  maskText,
  onlyReads,
  secretIn,
  weightOf,
} from "../../src/configure/secrets";

const PW = "campfire42";
const KEY = "5a17c0de".repeat(16);

describe("maskText", () => {
  it.each([
    `password ${PW}`,
    `a7|password ${PW}`,
    `> password ${PW}`,
    `  -> a7|password now: ${PW}`,
    `set guest.password ${PW}`,
    `set ro.password ${PW}`,
    `set wifi.pwd ${PW}`,
    `set mqtt.password ${PW}`,
    `set mqtt2.password ${PW}`,
    `set uplink.mqtt.password ${PW}`,
    `set uplink.wifi.psk ${PW}`,
    `set bridge.secret ${PW}`,
    `unknown config: guest.password ${PW}`,
    `hotspot EmberMesh (WPA2 key ${PW})`,
    `SET  Guest.Password   ${PW}`,
    `é|password ${PW}`,
    `a|password ${PW}`,
    `set password ${PW}`,
    `set admin.password ${PW}`,
    `set pin ${PW}`,
    `unknown config: admin.password ${PW}`,
    `unknown config: guest password ${PW}`,
    `unknown config: wifi psk ${PW}`,
    `set guest password ${PW}`,
    `x set pin ${PW} set guest.password ${PW}`,
    `(WPA2 key ${PW}) (WPA2 key ${PW})`,
  ])("hides the secret in %j", (line) => {
    expect(maskText(line)).not.toContain(PW);
    expect(maskText(line)).toContain(MASK);
  });

  it("hides a private key, but not a public one", () => {
    expect(maskText(`  -> > ${KEY}`)).toBe(`  -> > ${MASK}`);
    expect(maskText(`set prv.key ${KEY}`)).toBe(`set prv.key ${MASK}`);
    expect(maskText("> " + "3e2fc4a1".repeat(8))).toContain("3e2fc4a1");
  });

  it("hides every private key in a line", () => {
    expect(maskText(`${KEY} ${KEY}`)).toBe(`${MASK} ${MASK}`);
  });

  it("hides a short known secret only where it stands alone", () => {
    expect(maskText("-> abc, abcd", ["abc"])).toBe(`-> ${MASK}, abcd`);
  });

  it("hides the longest known secret first", () => {
    for (const known of [
      ["river", "river2026"],
      ["river2026", "river"],
    ])
      expect(maskText("-> river2026 river", known)).toBe(`-> ${MASK} ${MASK}`);
  });

  it("hides what follows a misspelt command, and nothing in an ordinary one", () => {
    for (const c of [
      `set gest.pasword ${PW}`,
      `st guest.password ${PW}`,
      `passwrd ${PW}`,
      `password=${PW}`,
      `set wifi.pw: ${PW}`,
      `set guest.password  ${PW}`,
      `set guest password ${PW}`,
      `a7|set ro passwrd ${PW}`,
      `set admin password ${PW}`,
      `set wifi psk ${PW}`,
      `set wifi pasword ${PW}`,
      `set mqtt2 password ${PW}`,
      `set uplink mqtt password ${PW}`,
      `set uplink.wifi psk ${PW}`,
      `set bridge secret ${PW}`,
      `set prv key ${PW}`,
    ]) {
      expect(secretIn(c), c).toBe(PW);
      expect(maskCommand(c), c).not.toContain(PW);
    }
    for (const c of [
      "get guest.password",
      "set name password box",
      "ver",
      "password",
      "ping 5",
      "set wifi ssid passnet",
      "set guest password",
      "log guest password box",
    ])
      expect(secretIn(c), c).toBeNull();
  });

  it("takes no longer for a long line", () => {
    const start = performance.now();
    for (const s of [" ".repeat(50_000), "> ".repeat(25_000), `set ${" ".repeat(50_000)}`]) {
      maskText(s);
      weightOf(s);
      secretIn(s);
    }
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("leaves ordinary lines alone", () => {
    for (const s of ["set name password box", "get guest.password", "ver", "(set wifi.pwd too, x)"])
      expect(maskText(s)).toBe(s);
  });
});

it("asks for a second Enter for what wipes, stops or reveals", () => {
  for (const c of [
    "erase",
    " a7|erase",
    "get prv.key",
    "set prv.key 00",
    "get guest.password",
    "get ro.password",
    "get wifi.pwd",
    "get bridge.secret",
    "start ota",
    "start dfu",
    "poweroff",
    "shutdown",
    "set wifi.clear",
    "é|erase",
    "a|erase",
    "ERASE",
    "get  prv.key",
    "clkreboot",
    "set wifi.keyexport 1",
    "set wifi.keyexport on",
    "setperm 03 ab",
    "set mqtt.ca begin",
    "set mqtt.ca clear",
    "set guest.password",
    "set guest.password  ",
    "set ota.ap open",
    "log erase",
    "region remove x",
    "region def a b",
    "region load",
    "filter clear",
    "neighbor.remove ab",
    "set crypto reset",
  ])
    expect(weightOf(c), c).not.toBeNull();
  for (const c of ["ver", "get name", "set name erase", "password x", "reboot", "get radio"])
    expect(weightOf(c), c).toBeNull();
  for (const c of ["set wifi.keyexport 0", "set guest.password x", "set ota.ap password"])
    expect(weightOf(c), c).toBeNull();
  for (const c of ["region default x", "region", "filter", "log start", "neighbors"])
    expect(weightOf(c), c).toBeNull();
});

it("knows which commands only read", () => {
  for (const c of ["ver", "a7|get name", "é|board", "filter rate", "stats-core"])
    expect(onlyReads(c), c).toBe(true);
  for (const c of ["set name x", "filter off", "reboot", "clock sync"])
    expect(onlyReads(c), c).toBe(false);
});

describe("Scrollback", () => {
  const line = (text: string, secret = false) => ({ text, secret });

  it("never keeps a typed password: not in the echo, the reply or the unfinished line", () => {
    const s = new Scrollback();
    const tails: string[] = [];
    s.onChange = () => tails.push(s.tail);
    s.sent(`set guest.password ${PW}`);
    for (let i = 1; i <= PW.length; i++) s.setTail(`set guest.password ${PW.slice(0, i)}`);
    s.line(line(`set guest.password ${PW}`));
    s.line(line(`  -> Error, ${PW} is taken`));
    const all = JSON.stringify([s.rows, tails, s.text(true)]);
    expect(all).not.toContain(PW);
    expect(all).not.toContain("camp");
    expect(s.rows.map((r) => r.shown)).toEqual([
      `set guest.password ${MASK}`,
      `  -> Error, ${MASK} is taken`,
    ]);
  });

  it("shows a key only on the screen, only until the connection ends", () => {
    const s = new Scrollback();
    s.sent("get prv.key");
    s.line(line("get prv.key"));
    s.line(line(`  -> > ${KEY}`));
    expect(s.rows.at(-1)?.shown).toContain(KEY);
    expect(s.text(false)).toBe(`> get prv.key\n  -> ${MASK}\n`);
    s.forget();
    expect(JSON.stringify(s.rows)).not.toContain(KEY);
  });

  it("hides a password the form read", () => {
    const s = new Scrollback();
    s.line(line(`  -> a7|> ${PW}`, true));
    expect(JSON.stringify(s.rows)).not.toContain(PW);
  });

  // QA: a secret reply that arrives after the next command.
  it.each(["get guest.password", "get ro.password", "get wifi.pwd", "get bridge.secret"])(
    "keeps a late reply to a secret command out of a copy of the log: %s",
    (command) => {
      const log = new Scrollback();
      log.sent(command);
      log.sent("clock");
      log.line({ text: "  -> > hunter2secret", secret: false });
      expect(log.text(true)).not.toContain("hunter2secret");
    },
  );

  it("keeps each typed secret hidden for its own time, whatever comes between", () => {
    let t = 0;
    const s = new Scrollback(() => new Date(t));
    s.sent(`set guest.password ${PW}`);
    s.line({ text: "  -> a7|> Hilltop", secret: false, asked: true });
    t = 20_000;
    s.sent("set ro.password marshmallow");
    s.line(line("  -> OK"));
    s.line(line(`  -> ${PW} and marshmallow`));
    expect(s.rows.at(-1)?.safe).toBe(`  -> ${MASK} and ${MASK}`);
    t = 45_000;
    s.line(line(`  -> marshmallow`));
    expect(s.rows.at(-1)?.safe).toBe(`  -> ${MASK}`);
  });

  it("shows a reply to the form while a key is awaited, but does not copy it", () => {
    const s = new Scrollback();
    s.sent("get prv.key");
    s.line({ text: "  -> a7|> Hilltop", secret: false, asked: true });
    expect(s.rows.at(-1)?.shown).toBe("  -> a7|> Hilltop");
    expect(s.rows.at(-1)?.safe).toBe(`  -> ${MASK}`);
    s.line(line(`  -> > ${PW}`));
    expect(s.text(true)).not.toContain(PW);
  });

  it("keeps a secret reply out of a copy however late it comes, and then ends", () => {
    let t = 0;
    const s = new Scrollback(() => new Date(t));
    s.sent("clock");
    s.sent("get guest.password");
    t = 90_000;
    // The late reply to the command before it does not start the time.
    s.line(line("  -> 22:34:10"));
    t = 180_000;
    s.setTail(`  -> > ${PW}`);
    expect(s.tail).toBe("");
    s.line(line(`  -> > ${PW}`));
    expect(s.text(true)).not.toContain(PW);
    t = 209_000;
    s.line(line("  -> one"));
    expect(s.rows.at(-1)?.safe).toBe(`  -> ${MASK}`);
    t = 211_000;
    s.line(line("  -> two"));
    expect(s.rows.at(-1)?.safe).toBe("  -> two");
  });

  it("stops waiting for a secret reply when the connection ends", () => {
    const s = new Scrollback();
    s.sent("get guest.password");
    s.forget();
    s.line(line("  -> ordinary"));
    expect(s.rows.at(-1)?.safe).toBe("  -> ordinary");
  });

  it("keeps a typed secret hidden until 30 seconds after the reply, however late", () => {
    let t = 0;
    const s = new Scrollback(() => new Date(t));
    s.sent(`set guest.password ${PW}`);
    t = 120_000;
    s.line(line(`  -> Error, ${PW} is taken`));
    t = 149_000;
    s.line(line(`late ${PW}`));
    expect(JSON.stringify(s.rows)).not.toContain(PW);
    t = 151_000;
    s.line(line(`word ${PW}`));
    expect(s.rows.at(-1)?.safe).toBe(`word ${PW}`);
  });

  it("hides the form's own secrets while it sends them, and for late replies after", () => {
    let t = 0;
    const s = new Scrollback(() => new Date(t));
    const release = s.hold([PW, ""]);
    t = 600_000;
    s.line(line(`rejected value ${PW}`));
    release();
    t += 10_000;
    s.setTail(`late ${PW}`);
    expect(s.tail).toBe(`late ${MASK}`);
    s.line(line(`late ${PW}`));
    expect(s.text(true)).not.toContain(PW);
  });

  it("hides the whole line when it holds a secret at an unknown place", () => {
    const s = new Scrollback();
    s.line(line(`a7 ${PW}`, true));
    expect(s.rows[0]?.shown).toBe(MASK);
  });

  it("is bounded, and says when old rows are gone", () => {
    const s = new Scrollback();
    for (let i = 0; i < MAX_ROWS + 10; i++) s.line(line(String(i)));
    expect(s.rows).toHaveLength(MAX_ROWS);
    expect(s.rows[0]?.shown).toBe("10");
    const before = s.epoch;
    s.clear();
    expect(s.rows).toHaveLength(0);
    expect(s.epoch).not.toBe(before);
  });
});
