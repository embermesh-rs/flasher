import { describe, expect, it } from "vitest";
import { MAX_ROWS, Scrollback } from "../../src/configure/scrollback";
import { MASK, maskText, weightOf } from "../../src/configure/secrets";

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
  ])("hides the secret in %j", (line) => {
    expect(maskText(line)).not.toContain(PW);
    expect(maskText(line)).toContain(MASK);
  });

  it("hides a private key, but not a public one", () => {
    expect(maskText(`  -> > ${KEY}`)).toBe(`  -> > ${MASK}`);
    expect(maskText(`set prv.key ${KEY}`)).toBe(`set prv.key ${MASK}`);
    expect(maskText("> " + "3e2fc4a1".repeat(8))).toContain("3e2fc4a1");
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
  ])
    expect(weightOf(c), c).not.toBeNull();
  for (const c of ["ver", "get name", "set name erase", "password x", "reboot", "get radio"])
    expect(weightOf(c), c).toBeNull();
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
