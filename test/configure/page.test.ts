// The configure page as a person goes through it, with the simulated node on the other end.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountConfigurePage } from "../../src/configure/page";
import { SimNode, SimPort, type SimOptions } from "../../src/configure/sim";
import { installFakeDom, type FakeDocument, type FakeElement } from "../ui/fake-dom";
import { FakePorts } from "./helpers";

const CANADA = "910.525,62.5,7,5";

let doc: FakeDocument;
let ports: FakePorts;
let port: SimPort;
let node: SimNode;
let windowListeners: Map<string, () => void>;
let place: { hash: string };
/** Frames asked for and not drawn yet. */
let frames: Set<ReturnType<typeof setTimeout>>;
/** The person closes the browser's list without choosing. */
let choosesNone: boolean;

beforeEach(() => {
  doc = installFakeDom({});
  windowListeners = new Map();
  place = { hash: "" };
  frames = new Set();
  choosesNone = false;
  vi.stubGlobal("location", place);
  vi.stubGlobal("history", { replaceState: () => undefined });
  vi.stubGlobal("requestAnimationFrame", (f: () => void) => frames.add(setTimeout(f, 0)));
  vi.stubGlobal("addEventListener", (type: string, f: () => void) => windowListeners.set(type, f));
});
afterEach(() => {
  windowListeners.get("pagehide")?.();
  for (const f of frames) clearTimeout(f);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const plug = (n: SimNode, o: SimOptions = {}): SimPort =>
  ports.plug(new SimPort(n, { replyMs: 1, rebootMs: 10, awayMs: 30, logMs: 0, ...o }));

const text = (): string => doc.body.textContent;
const shows = (what: string | RegExp): Promise<void> =>
  vi.waitFor(
    () => {
      if (typeof what === "string") expect(text()).toContain(what);
      else expect(text()).toMatch(what);
    },
    { timeout: 10_000 },
  );
const element = (id: string): FakeElement => {
  const e = doc.body.all().find((x) => x.attrs.get("id") === id);
  if (e === undefined) throw new Error(`no element #${id}`);
  return e;
};
const key = (k: string): FakeElement | null => doc.body.querySelector(`[data-key="${k}"]`);
function press(label: string): void {
  const b = doc.body.byText("BUTTON", label);
  if (b === undefined) throw new Error(`no button "${label}" in: ${text()}`);
  b.focus();
  b.click();
}
function type(id: string, value: string): void {
  const e = element(`f-${id}`);
  e.value = value;
  e.dispatch("input");
}
function goTo(view: "configure" | "terminal"): void {
  place.hash = `#${view}`;
  windowListeners.get("hashchange")?.();
}
function enter(command: string): void {
  const input = key("term-in");
  if (input === null) throw new Error("no terminal");
  input.value = command;
  input.dispatch("input");
  press("Send");
}
/** The settings that were written, in order. */
const writes = (n = node): string[] =>
  n.ran.filter((c) => /^(set|password|filter (rate )?(on|off))/.test(c));

async function connected(role = "repeater", prepare: (n: SimNode) => void = () => undefined) {
  node = new SimNode(role);
  prepare(node);
  ports = new FakePorts();
  port = plug(node);
  const root = doc.createElement("div");
  doc.body.append(root);
  mountConfigurePage(
    // The fake DOM has what the page uses of an element.
    root as unknown as HTMLElement,
    {
      ports: {
        serial: ports,
        request: () =>
          choosesNone
            ? Promise.reject(new DOMException("No port selected", "NotFoundError"))
            : // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- see helpers.ts
              Promise.resolve(port),
      },
      demo: false,
    },
  );
  press("Connect");
  await shows("Undo all");
}
/** Choose a region by its place in the list, as the select does. */
function chooseCanada(): void {
  type("radio", "6");
}
async function saveAll(): Promise<void> {
  press("Review changes");
  press("Save to the node");
  await shows(/Saved.*The node accepted every change/);
}
/** Unplug when the node gets `command`; `runs`: it still carries it out. */
function unplugAt(command: string, runs: boolean): void {
  const run = node.run.bind(node);
  vi.spyOn(node, "run").mockImplementation((l) => {
    if (!l.includes(command) || !port.present) return run(l);
    if (runs) run(l);
    port.unplug();
    return null;
  });
}

describe("unplugged during a save", () => {
  async function cut(runs: boolean): Promise<void> {
    await connected();
    type("name", "Hilltop");
    type("lat", "10");
    type("owner", "Field test");
    type("pass", "campfire42");
    type("guest", "marshmallow");
    press("Review changes");
    unplugAt("set lat", runs);
    press("Save to the node");
    await shows("The save was interrupted.");
    port.plugIn();
    await shows("Type again");
  }

  it("says what was saved, what was not, and which passwords to type again", async () => {
    await cut(false);
    expect(text()).toContain("Saved: Name. Not saved: Latitude, Owner info, ");
    expect(text()).toContain("Type again: Guest password, Admin password.");
    expect(element("f-lat").value).toBe("10");
    expect(element("f-owner").value).toBe("Field test");
    expect(element("f-pass").value).toBe("");
    expect(node.password).toBe("password");
    expect(text()).not.toContain("campfire42");
  });

  it("counts the change that was on its way as saved when the node has it", async () => {
    await cut(true);
    expect(text()).toContain("Saved: Name, Latitude. Not saved: Owner info, ");
  });
});

describe("another node comes back", () => {
  it("drops the edits, says so, and writes nothing to it", async () => {
    await connected();
    type("name", "Hilltop");
    type("lat", "10");
    const other = new SimNode("repeater", "cd".repeat(32));
    other.prefs.set("name", "Elsewhere");
    port.unplug();
    port = plug(other);
    await shows("This is another node than before.");
    expect(text()).toContain("The 2 unsaved changes for the earlier node were discarded.");
    expect(element("f-name").value).toBe("Elsewhere");
    expect(writes(other)).toEqual([]);
  });
});

describe("transmit power", () => {
  it("waits for a restart on a companion", async () => {
    await connected("companion", (n) => (n.configured = true));
    type("tx", "10");
    press("Review changes");
    expect(text()).toContain("After restart");
    press("Save to the node");
    await shows("These start after a restart: Transmit power (dBm).");
    expect(node.activeTx).toBe("22");
    press("Restart the node");
    await shows("Restarted and checked.");
    expect(node.activeTx).toBe("10");
    expect(text()).not.toContain("The node needs a restart.");
  });

  it("is used at once on a repeater", async () => {
    await connected("repeater", (n) => (n.configured = true));
    type("tx", "10");
    press("Review changes");
    expect(text()).toContain("No restart is needed.");
    press("Save to the node");
    await shows("They are active now.");
    expect(node.activeTx).toBe("10");
    expect(key("restart")).toBeNull();
  });
});

describe("a new repeater", () => {
  it("is not put on the air with the default password without a warning", async () => {
    await connected();
    chooseCanada();
    press("Review changes");
    expect(text()).toContain("No admin password was set here.");
    expect(text()).toContain("Guest access is open");
    press("Save to the node");
    await shows("These start after a restart: Region.");
    expect(text()).toContain("No admin password was set here.");
    // A warning, not a block.
    expect(key("restart")).not.toBeNull();
  });

  it("gets its passwords before its radio settings, and then no warning", async () => {
    await connected();
    chooseCanada();
    type("pass", "campfire42");
    type("guest", "marshmallow");
    press("Review changes");
    expect(text()).not.toContain("No admin password was set here.");
    press("Save to the node");
    await shows("These start after a restart: Region.");
    expect(text()).not.toContain("No admin password was set here.");
    expect(writes()).toEqual([
      "set guest.password marshmallow",
      "password campfire42",
      `set radio ${CANADA}`,
    ]);
  });

  it("does not warn for a repeater that was on the air already", async () => {
    await connected("repeater", (n) => (n.configured = true));
    type("name", "Hilltop");
    press("Review changes");
    expect(text()).not.toContain("No admin password was set here.");
  });
});

describe("the restart that is due", () => {
  async function regionSaved(): Promise<void> {
    await connected();
    chooseCanada();
    await saveAll();
    press("Later");
    expect(text()).toContain("The node needs a restart.");
  }

  it("stays due when only the cable was out, and is done when the node says it started", async () => {
    await regionSaved();
    port.unplug();
    await shows("The connection was lost");
    port.plugIn();
    await shows("Connected again.");
    expect(text()).toContain("The node needs a restart.");
    port.unplug();
    await shows("The connection was lost");
    node.boot();
    port.plugIn();
    await shows("Restarted and checked. The node is transmitting on the Canada / USA settings.");
    expect(text()).not.toContain("The node needs a restart.");
  });

  it("is done after a reboot from the terminal", async () => {
    await regionSaved();
    goTo("terminal");
    enter("reboot");
    await shows("Restarted and checked.");
    expect(text()).not.toContain("The node needs a restart.");
  });

  it("is done for a node that does not tell how long it runs, once the radio has changed", async () => {
    await regionSaved();
    node.startedAt = null;
    port.unplug();
    await shows("The connection was lost");
    node.boot();
    port.plugIn();
    await shows("Restarted and checked.");
  });
});

describe("the terminal beside the form", () => {
  it("has the review read again after a command that changes something", async () => {
    await connected();
    type("name", "Hilltop");
    press("Review changes");
    expect(text()).toContain("Repeater to Hilltop");
    goTo("terminal");
    press("Open the terminal");
    await vi.waitFor(() => {
      enter("set name Valley");
    });
    await vi.waitFor(() => {
      expect(node.prefs.get("name")).toBe("Valley");
    });
    goTo("configure");
    await shows("Valley to Hilltop");
  });

  it("drops a command that waits for its second Enter when the connection goes", async () => {
    await connected();
    goTo("terminal");
    enter("erase");
    port.unplug();
    await shows("The connection was lost");
    expect(key("term-in")?.value).toBe("");
    port.plugIn();
    await shows("Connected again.");
    enter("erase");
    expect(node.ran).not.toContain("erase");
  });

  it("does not take a double-click for the second Enter", async () => {
    await connected();
    goTo("terminal");
    enter("erase");
    press("Send");
    await new Promise((r) => setTimeout(r, 550));
    expect(node.ran).not.toContain("erase");
    press("Send");
    await vi.waitFor(() => {
      expect(node.ran).toContain("erase");
    });
  });
});

describe("the focus", () => {
  it("stays on the page when the node is unplugged, also behind a dialog", async () => {
    await connected();
    type("name", "Hilltop");
    element("f-name").focus();
    press("Disconnect");
    port.unplug();
    await shows("The connection was lost");
    press("Keep editing");
    await vi.waitFor(() => {
      expect(doc.activeElement?.textContent).toBe("The connection was lost");
    });
    port.plugIn();
    await shows("Connected again.");
    expect(doc.activeElement?.tagName).toBe("H1");
  });

  it("goes back to the button when no port was chosen", async () => {
    await connected();
    press("Disconnect");
    expect(doc.activeElement?.textContent).toBe("Configure a node over USB");
    choosesNone = true;
    press("Connect");
    await shows("No port was chosen.");
    expect(doc.activeElement?.textContent).toBe("Connect");
  });
});
