// The bench harness's prompt answerer (tools/hil/userport.mjs).
import { describe, expect, it } from "vitest";

interface Confirm {
  confirm(r: { title: string; body: string; typed?: string }): Promise<boolean>;
}
type Make = (o: {
  yes: string[];
  log: (line: string) => void;
  serial: { requestPort: () => void };
  allowUnknownBootloader?: boolean;
}) => Confirm;

// Not a literal: the harness is plain JavaScript outside the type check.
const path = "../tools/hil/userport.mjs";
const { makeUserPort } = (await import(/* @vite-ignore */ path)) as { makeUserPort: Make };

function port(allowUnknownBootloader?: boolean): Confirm {
  return makeUserPort({
    yes: ["*"],
    log: () => undefined,
    serial: { requestPort: () => undefined },
    ...(allowUnknownBootloader === undefined ? {} : { allowUnknownBootloader }),
  });
}
const ask = (p: Confirm, typed?: string): Promise<boolean> =>
  p.confirm({ title: "Erase data", body: "b", ...(typed === undefined ? {} : { typed }) });

describe("the bench confirm", () => {
  it("declines the typed word UNKNOWN unless the flag is given, whatever --yes says", async () => {
    expect(await ask(port(), "UNKNOWN")).toBe(false);
    expect(await ask(port(false), "UNKNOWN")).toBe(false);
    expect(await ask(port(true), "UNKNOWN")).toBe(true);
  });

  it("answers other confirms from --yes as before", async () => {
    expect(await ask(port())).toBe(true);
    expect(await ask(port(), "ERASE")).toBe(true);
  });
});
