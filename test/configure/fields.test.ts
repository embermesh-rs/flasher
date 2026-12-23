import { describe, expect, it } from "vitest";
import {
  FORMS,
  field,
  fieldsOf,
  problem,
  type CheckContext,
  type FieldId,
  type FormRole,
} from "../../src/configure/fields";
import { MAX_LINE, LineReader, visible } from "../../src/configure/lines";
import { PRESETS, presetNames } from "../../src/configure/presets";

const ctx = (role: FormRole, more: Partial<CheckContext> = {}): CheckContext => ({
  role,
  txMax: null,
  passwords: {},
  ...more,
});
function check(id: FieldId, typed: string, c = ctx("repeater")): string {
  const f = field(id);
  return problem(f, f.clean(typed), c);
}

describe("reading replies", () => {
  it.each<[FieldId, string, string | null]>([
    ["name", "> Hilltop > North", "Hilltop > North"],
    ["name", "??: name", null],
    ["lat", "> 39.739200", "39.7392"],
    ["lon", "> -0.000000", "0"],
    ["tz", "> 5.75", "5.75"],
    ["radio", "> 910.525,62.5,7,5", "910.525,62.5,7,5"],
    ["radio", "> nonsense", null],
    ["filter", "> on, pairs 43/128, dead 7", "on"],
    ["rate", "> off", "off"],
    ["twin", "> on, 3 refused", "on"],
    ["gap", "> off", "0"],
    ["floodRate", "> 12", "12"],
    ["wifiOn", "> 1", "on"],
    ["ssid", "> (not set)", ""],
    ["leds", "Unknown command", null],
  ])("%s from %j", (id, reply, want) => {
    expect(field(id).parse(reply)).toBe(want);
  });

  it("takes only the node's own words for a yes", () => {
    expect(field("name").accepted("OK", "x")).toBe(true);
    expect(field("name").accepted("Error: name cannot contain ...", "x")).toBe(false);
    expect(field("pass").accepted("password now: abc", "abc")).toBe(true);
    expect(field("pass").accepted("password now: ab", "abc")).toBe(false);
    expect(field("wifiPw").accepted("> wifi.pwd updated (reboot to apply)", "x")).toBe(true);
    expect(field("wifiPw").accepted("Error: too long", "x")).toBe(false);
  });
});

describe("checking what was typed", () => {
  it.each<[FieldId, string]>([
    ["name", "Hilltop North"],
    ["name", "é".repeat(15)],
    ["lat", " 39.739200 "],
    ["lat", "-90"],
    ["lat", "39.73915230123456789"],
    ["lon", "180"],
    ["radio", "910.525000,62.5,7,5"],
    ["radio", "910.525, 62.5, 7, 5"],
    ["tx", "-9"],
    ["tx", "22"],
    ["guest", ""],
    ["guest", "a".repeat(15)],
    ["floodAdvert", "0"],
    ["floodAdvert", "3"],
    ["nearAdvert", "60"],
    ["gap", "1440"],
    ["floodRate", "255"],
    ["loop", "strict"],
    ["owner", "Line one|line two"],
  ])("takes %s %j", (id, v) => {
    expect(check(id, v)).toBe("");
  });

  it.each<[FieldId, string]>([
    ["name", "  "],
    ["name", "Hill:top"],
    ["name", "a".repeat(32)],
    ["name", "é".repeat(16)],
    ["lat", "90.1"],
    ["lat", "39,7"],
    ["lat", "1e1"],
    ["lat", "39.7 N"],
    ["lat", ""],
    ["lon", "-180.5"],
    ["radio", ""],
    ["radio", "910.525,62.5,7"],
    ["radio", "910.525,63,7,5"],
    ["radio", "910.525,62.5,13,5"],
    ["radio", "910.525,62.5,7,9"],
    ["radio", "100,62.5,7,5"],
    ["tx", "31"],
    ["tx", "2.5"],
    ["tx", "default"],
    ["guest", "a".repeat(16)],
    ["guest", " abc"],
    ["pass", "password"],
    ["floodMax", "65"],
    ["floodAdvert", "2"],
    ["nearAdvert", "61"],
    ["nearAdvert", "59"],
    ["gap", "1441"],
    ["loop", "on"],
    ["owner", "a".repeat(120)],
  ])("refuses %s %j", (id, v) => {
    expect(check(id, v)).not.toBe("");
  });

  it("rounds a coordinate to what the node keeps, and never a frequency", () => {
    expect(field("lat").clean("39.73915230123456789")).toBe("39.739152");
    expect(field("lon").clean("-0.0000001")).toBe("0");
    expect(field("lon").clean("0.0000014")).toBe("0.000001");
    const fine = field("radio").clean(" 869.4325,62.5,7,5");
    expect(fine).toContain("869.4325");
    expect(check("radio", fine)).toMatch(/at most 3 decimals/);
  });

  it("refuses a line end or control character in every setting", () => {
    for (const role of ["repeater", "companion"] as const)
      for (const f of fieldsOf(role))
        for (const c of ["\r", "\n", "\0", "\u001b", "\u007f", "\u0085"])
          expect(problem(f, `a${c}erase`, ctx(role)), f.id).toMatch(/line breaks/);
  });

  it("keeps a companion's line to plain ASCII", () => {
    expect(check("name", "Zoë", ctx("companion"))).toMatch(/phone app/);
    expect(check("wifiPw", "pässword1", ctx("companion"))).toMatch(/phone app/);
    expect(check("wifiPw", "short", ctx("companion"))).toMatch(/8 to 63/);
    expect(check("ssid", "a".repeat(33), ctx("companion"))).not.toBe("");
  });

  it("uses the board's own power limit once it is known", () => {
    expect(check("tx", "23", ctx("repeater", { txMax: 22 }))).toBe(
      "Use a whole number from -9 to 22.",
    );
  });

  it("wants different passwords", () => {
    const c = ctx("repeater", { passwords: { pass: "same", guest: "same" } });
    expect(check("guest", "same", c)).toMatch(/different/);
    expect(check("ro", "other", c)).toBe("");
  });
});

it("puts every setting of a role in its form once", () => {
  for (const role of ["repeater", "companion"] as const) {
    const { sections, more } = FORMS[role];
    const shown = [...sections, ...more].flatMap((s) => s.fields);
    expect([...shown].sort()).toEqual(
      fieldsOf(role)
        .map((f) => f.id)
        .sort(),
    );
  }
});

it("has 25 presets that the form takes, and names those that are the same", () => {
  expect(PRESETS).toHaveLength(25);
  for (const [name, r] of PRESETS) {
    expect(field("radio").clean(r), name).toBe(r);
    expect(check("radio", r), name).toBe("");
  }
  expect(presetNames("910.525,62.5,7,5")).toBe("Canada / USA");
  expect(presetNames("911.000,62.5,7,5")).toBeNull();
});

describe("LineReader", () => {
  const enc = new TextEncoder();
  it("takes CR LF, CR and LF, split anywhere", () => {
    const r = new LineReader();
    expect(r.push(enc.encode("one\r"))).toEqual(["one"]);
    expect(r.push(enc.encode("\ntwo\nthree\r\n\r\nfo"))).toEqual(["two", "three", ""]);
    expect(r.tail).toBe("fo");
    expect(r.push(enc.encode("ur\r"))).toEqual(["four"]);
  });

  it("shows broken UTF-8 as a replacement character and carries on", () => {
    const r = new LineReader();
    expect(r.push(Uint8Array.of(0xff, 0x41, 0x0a))).toEqual(["\ufffdA"]);
  });

  it("takes terminal colours out, also when one is split over two chunks", () => {
    const r = new LineReader();
    expect(r.push(enc.encode("\u001b[1;32mgreen\u001b[0m and \u001b[3"))).toEqual([]);
    expect(r.tail).toBe("green and ");
    expect(r.push(enc.encode("1mred\u001b]0;title\u0007\r\n"))).toEqual(["green and red"]);
  });

  it.each([
    "[00:00:12.345,678] <inf> main: started",
    "\u001b[0m[00:00:12.345,678] \u001b[1;33m<wrn> lora_sx126x: busy",
    "[012.345] \u001b[32mINFO em_radio: rx",
  ])("lifts the log line %j out of a reply", (log) => {
    const r = new LineReader();
    const out = r.push(enc.encode(`  -> a7|> Hill${log}\u001b[0m\r\ntop\r\n`));
    expect(out).toHaveLength(2);
    expect(out[0]).toMatch(/^\[/);
    expect(out[1]).toBe("  -> a7|> Hilltop");
  });

  it("cuts a line that never ends", () => {
    const r = new LineReader();
    const out = r.push(enc.encode("x".repeat(MAX_LINE * 2 + 5)));
    expect(out.map((l) => l.length)).toEqual([MAX_LINE, MAX_LINE]);
    expect(r.tail).toHaveLength(5);
  });
});

it("makes control and direction characters visible", () => {
  expect(visible("a\u001b[31mb\u0007\tc")).toBe("a\u241b[31mb\u2407\tc");
  expect(visible("x\u202ey")).toBe("x<U+202E>y");
  expect(visible("<img src=x> Zoë 🔥")).toBe("<img src=x> Zoë 🔥");
});
