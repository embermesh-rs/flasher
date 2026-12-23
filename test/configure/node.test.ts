import { afterEach, describe, expect, it, vi } from "vitest";
import { fieldsOf, type FieldId } from "../../src/configure/fields";
import { FormModel } from "../../src/configure/model";
import {
  commandsShown,
  cutOff,
  readSettings,
  save,
  txMaxFrom,
  type Change,
} from "../../src/configure/node";
import { MAX_TEMPLATE_BYTES, makeTemplate, readTemplate } from "../../src/configure/template";
import { opened, type Bench } from "./helpers";

let b: Bench | null = null;
afterEach(async () => {
  await b?.session.close();
  b = null;
});

const writes = (x: Bench): string[] =>
  x.node.ran.filter((c) => /^(set|password|filter (rate )?(on|off))/.test(c));

describe("reading", () => {
  it("shows a new repeater's region as not set, and changes nothing", async () => {
    b = await opened();
    b.node.prefs.set("guest.password", "campfire42");
    const s = await readSettings(b.session, "repeater");
    expect(s.transmit).toBe("not configured");
    expect(s.values.get("radio")).toBe("");
    expect(s.values.get("guest")).toBe("set");
    expect([...s.values.values()]).not.toContain("campfire42");
    expect([...s.missing, ...s.unread]).toEqual([]);
    expect(writes(b)).toEqual([]);
  });

  it("hides what the node lacks and does not offer what it did not answer for", async () => {
    b = await opened("companion", {}, { replyMs: 40 });
    for (const k of ["wifi.ssid", "wifi.enabled", "wifi.pwd"]) b.node.prefs.delete(k);
    const run = b.node.run.bind(b.node);
    vi.spyOn(b.node, "run").mockImplementation((l) => (l.endsWith("get tx") ? null : run(l)));
    const m = new FormModel("companion", await readSettings(b.session, "companion"));
    expect(m.fields().map((f) => f.id)).toEqual(["name", "tz", "radio", "tx"]);
    m.put("tx", "10");
    expect(m.changes()).toEqual([]);
  });
});

describe("saving", () => {
  it.each(["repeater", "companion"] as const)("saves every setting of a %s", async (role) => {
    const wanted: Partial<Record<FieldId, string>> = {
      name: "Hilltop North",
      lat: "39.7392",
      lon: "-104.9903",
      owner: "Field test",
      tz: "5.75",
      radio: "910.525,62.5,7,5",
      tx: "10",
      hash: "2",
      guest: "guest-pw",
      ro: "ro-pw",
      pass: "admin-pw",
      repeat: "off",
      floodMax: "8",
      loop: "strict",
      floodAdvert: "12",
      nearAdvert: "120",
      advertLoc: "none",
      filter: "off",
      rate: "off",
      twin: "off",
      gap: "30",
      floodRate: "9",
      leds: "off",
      wifiOn: "off",
      ssid: "home net",
      wifiPw: "correct horse",
    };
    b = await opened(role);
    const changes: Change[] = fieldsOf(role).map((f) => ({ id: f.id, value: wanted[f.id] ?? "" }));
    const r = await save(b.session, changes);
    expect(r).toEqual({
      saved: changes.map((c) => c.id),
      unconfirmed: [],
      failed: null,
      unsent: [],
    });
  });

  it("stops at the first refusal and says what was saved and what was not", async () => {
    b = await opened();
    const r = await save(b.session, [
      { id: "name", value: "Hilltop" },
      { id: "tx", value: "28" },
      { id: "floodMax", value: "8" },
      { id: "pass", value: "never-sent" },
    ]);
    expect(r.saved).toEqual(["name"]);
    expect(r.failed).toEqual({ id: "tx", reply: "Error: range -9 to 22 dBm, or default" });
    expect(r.unsent).toEqual(["floodMax", "pass"]);
    expect(writes(b)).toEqual(["set name Hilltop", "set tx 28"]);
    expect(b.node.password).toBe("password");
    expect(txMaxFrom(r.failed?.reply ?? null)).toBe(22);
  });

  it("does not repeat a refused password", async () => {
    b = await opened();
    vi.spyOn(b.node, "run").mockImplementation((l) => `${l.slice(0, 3)}Error: bad ${l.slice(12)}`);
    const r = await save(b.session, [{ id: "pass", value: "campfire42" }]);
    expect(r.failed?.reply).toMatch(/^Error: bad/);
    expect(JSON.stringify(r)).not.toContain("campfire42");
  });

  it("reports a value that reads back differently", async () => {
    b = await opened();
    const run = b.node.run.bind(b.node);
    vi.spyOn(b.node, "run").mockImplementation((l) =>
      l.endsWith("get name") ? `${l.slice(0, 3)}> Hill` : run(l),
    );
    const r = await save(b.session, [{ id: "name", value: "Hilltop" }]);
    expect(r.unconfirmed).toEqual([{ id: "name", now: "Hill" }]);
  });

  // QA: coordinates with more decimals than the node keeps.
  it("does not report a coordinate with too many decimals as a value the node did not take", async () => {
    b = await opened();
    const m = new FormModel("repeater", {
      values: new Map([["lat", "0"]]),
      missing: new Set(),
      unread: new Set(),
      transmit: "open",
    });
    m.put("lat", "39.7392358");
    expect(m.problemOf("lat")).toBe("");
    await expect(save(b.session, m.changes())).resolves.toMatchObject({ unconfirmed: [] });
    expect(b.node.prefs.get("lat")).toBe("39.739236");
  });

  it("sends the passwords before the radio", () => {
    const ids = fieldsOf("repeater").map((f) => f.id);
    for (const id of ["pass", "guest", "ro"] as const)
      expect(ids.indexOf(id)).toBeLessThan(ids.indexOf("radio"));
  });

  it("rejects when the node is unplugged, with what was saved so far", async () => {
    b = await opened();
    const { node, port } = b;
    const run = node.run.bind(node);
    vi.spyOn(node, "run").mockImplementation((l) => {
      if (!l.includes("set lat")) return run(l);
      port.unplug();
      return null;
    });
    let saved: readonly FieldId[] = [];
    await expect(
      save(
        b.session,
        [
          { id: "name", value: "Hilltop" },
          { id: "lat", value: "1" },
        ],
        (s) => (saved = s),
      ),
    ).rejects.toMatchObject({ code: "LOST" });
    expect(saved).toEqual(["name"]);
  });

  it("remembers an interrupted save without the value of a password", () => {
    const changes: Change[] = [
      { id: "name", value: "Hilltop" },
      { id: "guest", value: "marshmallow" },
      { id: "pass", value: "campfire42" },
    ];
    const cut = cutOff(changes, ["name"], 5);
    expect(cut).toEqual({
      saved: ["name"],
      doubt: { id: "guest", value: null },
      unsent: ["pass"],
      at: 5,
    });
    expect(cutOff(changes, [], 5).doubt).toEqual({ id: "name", value: "Hilltop" });
    expect(cutOff(changes, ["name", "guest", "pass"], 5).doubt).toBeNull();
  });

  it("shows the commands without secrets", () => {
    expect(
      commandsShown(
        [
          { id: "name", value: "Hilltop" },
          { id: "pass", value: "abc" },
          { id: "guest", value: "campfire42" },
        ],
        true,
      ),
    ).toEqual([
      "set name Hilltop",
      "password ********",
      "set guest.password ********",
      "reboot",
      "get radio.active",
    ]);
  });
});

describe("the form's contents", () => {
  const model = async (): Promise<FormModel> => {
    b = await opened();
    return new FormModel("repeater", await readSettings(b.session, "repeater"));
  };

  it("counts only real changes, and forgets passwords after a save and on disconnect", async () => {
    const m = await model();
    m.put("name", " Repeater ");
    m.put("lat", "0.000");
    expect(m.changes()).toEqual([]);
    m.put("name", "Hilltop");
    m.put("pass", "campfire42");
    m.saved(m.changes(), { saved: ["name", "pass"], unconfirmed: [] });
    expect(m.changes()).toEqual([]);
    expect(m.value("pass")).toBe("");
    expect(m.value("name")).toBe("Hilltop");
    m.put("guest", "campfire42");
    expect(m.dropSecrets()).toBe(true);
    expect(m.changes()).toEqual([]);
  });

  it("needs a restart for transmit power on a companion only", () => {
    const settings = () => ({
      values: new Map<FieldId, string>([["tx", "22"]]),
      missing: new Set<FieldId>(),
      unread: new Set<FieldId>(),
      transmit: "open" as const,
    });
    for (const role of ["repeater", "companion"] as const) {
      const m = new FormModel(role, settings());
      m.put("tx", "10");
      m.saved(m.changes(), { saved: ["tx"], unconfirmed: [] });
      expect(m.restartNeeded, role).toBe(role === "companion");
    }
  });

  it("warns about the default password and open guest access until they are set", async () => {
    const m = await model();
    m.put("radio", "910.525,62.5,7,5");
    expect(m.airWarnings(m.changes())).toHaveLength(2);
    m.put("pass", "campfire42");
    m.put("guest", "marshmallow");
    expect(m.airWarnings()).toHaveLength(2);
    expect(m.airWarnings(m.changes())).toEqual([]);
    m.saved(m.changes(), { saved: ["pass", "guest", "radio"], unconfirmed: [] });
    expect(m.airWarnings()).toEqual([]);
  });

  it("words the warnings by whether the node was heard on the air", async () => {
    const m = await model();
    expect(m.airWarnings()[0]).toMatch(/Once the repeater is on the air/);
    m.restarted("open");
    expect(m.heard).toBe(true);
    expect(m.airWarnings()).toHaveLength(2);
    expect(m.airWarnings().join(" ")).not.toMatch(/on the air/);
    expect(m.airWarnings()[0]).toMatch(/Anyone in range can log in/);
  });

  it("warns when a node waits for its restart, as the password cannot be read", async () => {
    b = await opened();
    const read = await readSettings(b.session, "repeater");
    const m = new FormModel("repeater", { ...read, transmit: "pending reboot" });
    expect(m.airWarnings()).toHaveLength(2);
    expect(m.airWarnings()[0]).toMatch(/^This page cannot read the admin password/);
    m.put("pass", "campfire42");
    m.saved(m.changes(), { saved: ["pass"], unconfirmed: [] });
    expect(m.airWarnings()).toHaveLength(1);
    // One that was heard before it was changed here is not a new one.
    const old = new FormModel("repeater", { ...read, transmit: "open" });
    old.update({ ...read, transmit: "pending reboot" });
    expect(old.airWarnings()).toEqual([]);
  });

  it("says which settings of a template this node lacks", async () => {
    const m = await model();
    b?.node.prefs.delete("leds");
    if (b !== null) m.update(await readSettings(b.session, "repeater"));
    expect(
      m.apply(
        new Map<FieldId, string>([
          ["leds", "off"],
          ["floodMax", "8"],
          ["loop", "moderate"],
        ]),
      ),
    ).toEqual({ changed: 1, absent: ["leds"] });
  });

  it("lists the settings to fix in the order of the form", async () => {
    const m = await model();
    m.put("tx", "99");
    m.put("name", "a:b");
    expect(m.problems()).toEqual(["name", "tx"]);
  });
});

describe("templates", () => {
  const bytes = (x: unknown): Uint8Array =>
    new TextEncoder().encode(typeof x === "string" ? x : JSON.stringify(x));
  const file = (settings: unknown, more = {}) =>
    bytes({ type: "embermesh-repeater-template", version: 1, settings, ...more });

  it("hold no secret, name, position, owner or power", () => {
    const values = new Map<FieldId, string>(fieldsOf("repeater").map((f) => [f.id, "campfire42"]));
    values.set("radio", "910.525,62.5,7,5").set("floodMax", "8").set("tx", "10");
    const text = makeTemplate(values);
    expect(JSON.parse(text)).toEqual({
      type: "embermesh-repeater-template",
      version: 1,
      settings: { radio: "910.525,62.5,7,5", floodMax: "8" },
    });
    expect([...readTemplate(bytes(text)).values]).toEqual([
      ["radio", "910.525,62.5,7,5"],
      ["floodMax", "8"],
    ]);
  });

  it("check every value and pass over what they do not know", () => {
    const r = readTemplate(
      file({
        floodMax: "8\rerase",
        radio: "1,2,3,4",
        gap: 5,
        loop: "strict",
        pass: "x",
        name: "x",
        __proto__: "x",
        other: "x",
      }),
    );
    expect([...r.values]).toEqual([["loop", "strict"]]);
    expect(r.refused.sort()).toEqual(["Advert gap (minutes)", "Most hops for a flood", "Region"]);
  });

  it("say whether a file is newer or just not known", () => {
    expect(() => readTemplate(file({}, { version: 2 }))).toThrow(/newer/);
    expect(() => readTemplate(file({}, { version: 0 }))).toThrow(/does not know/);
    expect(() => readTemplate(file({}, { version: "2" }))).toThrow(/does not know/);
  });

  it.each([
    ["not JSON", bytes("{")],
    ["not UTF-8", Uint8Array.of(0xff)],
    ["a list", bytes([])],
    ["null", bytes("null")],
    ["another type", bytes({ type: "x", version: 1, settings: {} })],
    ["no settings", file(null)],
    ["another version", file({}, { version: 2 })],
    ["too large", new Uint8Array(MAX_TEMPLATE_BYTES + 1)],
  ])("refuse a file that is %s", (_, data) => {
    expect(() => readTemplate(data)).toThrow(Error);
  });
});
