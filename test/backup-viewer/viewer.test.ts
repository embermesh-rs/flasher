import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { describeOpenError } from "../../src/backup-viewer/errors";
import { csvField, csvRow, csvText } from "../../src/backup-viewer/csv";
import { normalizePassphrase, wordCount } from "../../src/backup-viewer/passphrase";
import { OpenFailure, runOpen } from "../../src/backup-viewer/open-job";
import { openBackupInWorker, type OpenWorkerLike } from "../../src/backup-viewer/open-client";
import {
  PayloadError,
  channelsCsv,
  contactsCsv,
  damagedWarning,
  messagesCsv,
  summarize,
} from "../../src/backup-viewer/payload";
import { skipLabel } from "../../src/ui/skip";
import { decryptBackup } from "../../src/wasm/em";
import { openBackup } from "../../src/backup-viewer/session";
import { loadEm } from "../load-em";
import { ageEncrypt } from "./age-encrypt";
import { sampleJsonl } from "./sample";

const PASS = "abandon-ability-able-about-above-absent-absorb-abstract";
const enc = new TextEncoder();
const dec = new TextDecoder();
const noBom = (b: Uint8Array): string => {
  const s = dec.decode(b);
  return s.startsWith("\uFEFF") ? s.slice(1) : s;
};

beforeAll(loadEm);

describe("passphrase", () => {
  it("joins words with dashes, lowercase", () => {
    expect(
      normalizePassphrase("Abandon  ability\table\nABOUT above-absent  absorb–abstract "),
    ).toBe(PASS);
    expect(normalizePassphrase(PASS)).toBe(PASS);
    expect(wordCount(PASS)).toBe(8);
  });
  it("is empty for blanks and stray dashes", () => {
    expect(normalizePassphrase("  - \n ")).toBe("");
    expect(wordCount("")).toBe(0);
  });
});

describe("csv", () => {
  it("quotes commas, quotes, line breaks and keeps unicode", () => {
    expect(csvField("plain")).toBe("plain");
    expect(csvField("a,b")).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField("a\nb")).toBe('"a\nb"');
    expect(csvField("a\r\nb")).toBe('"a\r\nb"');
    expect(csvField("\u{1F525} Zoë 日本")).toBe("\u{1F525} Zoë 日本");
    expect(csvField("")).toBe("");
  });
  it("defuses spreadsheet formulas in text, not in numbers", () => {
    expect(csvField("=1+1")).toBe("'=1+1");
    expect(csvField("@x")).toBe("'@x");
    expect(csvField("-2 degrees")).toBe("'-2 degrees");
    expect(csvField(-3.25)).toBe("-3.25");
    expect(csvField(true)).toBe("true");
  });
  it("defuses a formula after what a spreadsheet may split at", () => {
    expect(csvField("hi;=1+1")).toBe("hi;'=1+1");
    expect(csvField("hi\t@SUM(1)")).toBe("hi\t'@SUM(1)");
    expect(csvField('hi; "=1+1"')).toBe('"hi; ""\'=1+1"""');
    expect(csvField("a\n=1+1;-2")).toBe("\"a\n'=1+1;'-2\"");
    // Nothing to defuse.
    expect(csvField("2-1=1; ok")).toBe("2-1=1; ok");
    // Split at semicolons, no cell of an exported row is a formula.
    const row = csvRow(["2026", 'hi;=HYPERLINK("http://x","y")']);
    for (const cell of row.split(";")) expect(cell).not.toMatch(/^[ "]*[=+\-@]/);
  });
  it("writes CRLF rows after a BOM", () => {
    expect(csvRow(["a", 1, false])).toBe("a,1,false");
    expect(csvText(["h"], [["x"], ["y,z"]])).toBe('﻿h\r\nx\r\n"y,z"\r\n');
  });
});

describe("payload", () => {
  it("counts the lines and notices the node key", () => {
    const s = summarize(sampleJsonl());
    expect(s).toMatchObject({
      node: 'Ember "Base", north',
      firmware: "1.2.3",
      contacts: 1,
      channels: 2,
      messages: 2,
      hasNodeKey: false,
    });
    expect(summarize(sampleJsonl(true)).hasNodeKey).toBe(true);
  });
  it("rejects bad lines without echoing them", () => {
    const bad = enc.encode('{"type":"meta","format":1}\n{"private_key": nope\n');
    expect(() => summarize(bad)).toThrow(PayloadError);
    expect(() => summarize(bad)).toThrow(/Line 2/);
    expect(() => summarize(bad)).not.toThrow(/private_key/);
    expect(() => summarize(enc.encode("[1]\n"))).toThrow(/not a JSON object/);
    expect(() => summarize(enc.encode('{"x":1}\n'))).toThrow(/no type/);
  });
  it("needs a meta line of format 1", () => {
    expect(() => summarize(enc.encode('{"type":"contact"}\n'))).toThrow(/not an EmberMesh backup/);
    expect(() => summarize(enc.encode('{"type":"meta","format":2}\n'))).toThrow(/newer format/);
    expect(() => summarize(new Uint8Array(0))).toThrow(PayloadError);
  });
  it("accepts CRLF line ends and a blank line", () => {
    const text =
      '{"type":"meta","format":1}\r\n\r\n{"type":"channel","idx":0,"name":"a","secret":"00"}\r\n';
    expect(summarize(enc.encode(text)).channels).toBe(1);
  });
});

describe("damaged lines", () => {
  const withDamage = (): Uint8Array => {
    const extra = [
      { type: "damaged", what: "messages", segment: 2, from: 0, to: 5 },
      { type: "damaged", what: "messages", segment: 3, from: 1, to: 2 },
      { type: "damaged", what: "contacts", from: 3, to: 4 },
      { type: "damaged", what: "somethingnew", from: 0, to: 1 },
      { type: "damaged", from: 0, to: 1 },
    ];
    const tail = extra.map((l) => JSON.stringify(l)).join("\n") + "\n";
    return enc.encode(dec.decode(sampleJsonl()) + tail);
  };
  it("counts them by what, and a clean backup has none", () => {
    expect(summarize(sampleJsonl()).damaged).toEqual({
      contacts: 0,
      channels: 0,
      messages: 0,
      other: 0,
    });
    expect(summarize(withDamage()).damaged).toEqual({
      contacts: 1,
      channels: 0,
      messages: 2,
      other: 2,
    });
  });
  it("words the warning, and says nothing when nothing is missing", () => {
    expect(damagedWarning({ contacts: 0, channels: 0, messages: 0, other: 0 })).toBeNull();
    expect(damagedWarning({ contacts: 1, channels: 0, messages: 2, other: 0 })).toBe(
      "Some data on the card could not be read: 2 message ranges, 1 contacts range. This backup is missing that data.",
    );
    expect(damagedWarning({ contacts: 0, channels: 3, messages: 1, other: 1 })).toBe(
      "Some data on the card could not be read: 1 message range, 3 channels ranges, 1 other range. This backup is missing that data.",
    );
  });
  it("keeps them out of the CSV files", () => {
    const clean = sampleJsonl();
    const damaged = withDamage();
    expect(messagesCsv(damaged)).toBe(messagesCsv(clean));
    expect(contactsCsv(damaged)).toBe(contactsCsv(clean));
    expect(channelsCsv(damaged, true)).toBe(channelsCsv(clean, true));
    expect(messagesCsv(damaged)).not.toMatch(/damaged/);
  });
});

describe("skip link", () => {
  it("names the page it skips to", () => {
    expect(skipLabel("#/backup")).toBe("Skip to content");
    expect(skipLabel("")).toBe("Skip to the flasher");
    expect(skipLabel("#/other")).toBe("Skip to the flasher");
  });
});

describe("open job", () => {
  it("replies with the plaintext and summary, and wipes the file", () => {
    const file = ageEncrypt(sampleJsonl(), PASS);
    const r = runOpen({ file, passphrase: PASS }, decryptBackup);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.summary.messages).toBe(2);
    expect(file.every((b) => b === 0)).toBe(true);
  });
  it("keeps the error code of a wrong passphrase", () => {
    const file = ageEncrypt(sampleJsonl(), PASS);
    const r = runOpen(
      { file, passphrase: "abandon-ability-able-about-above-absent-absorb-zoo" },
      decryptBackup,
    );
    expect(r).toMatchObject({ ok: false, kind: "other", code: "E_AGE_BAD_PASSPHRASE" });
    expect(file.every((b) => b === 0)).toBe(true);
  });
  it("wipes plaintext that is not a backup and reports a payload error", () => {
    let seen: Uint8Array | null = null;
    const r = runOpen(
      { file: new Uint8Array(4), passphrase: "x" },
      () => (seen = enc.encode("nope")),
    );
    expect(r).toMatchObject({ ok: false, kind: "payload" });
    expect((seen as unknown as Uint8Array).every((b) => b === 0)).toBe(true);
  });
});

/** A worker that runs the job at once on this thread. */
function fakeWorker(log: { terminated: number }): OpenWorkerLike {
  const on: Record<string, ((ev: { data: unknown }) => void)[]> = {};
  return {
    addEventListener(type: string, fn: (ev: { data: unknown }) => void) {
      (on[type] ??= []).push(fn);
    },
    postMessage(message) {
      const reply = runOpen(message, decryptBackup);
      queueMicrotask(() => {
        for (const fn of on["message"] ?? []) fn({ data: reply });
      });
    },
    terminate() {
      log.terminated++;
    },
  };
}

describe("opening through the worker client", () => {
  it("opens, wipes the file and ends the worker", async () => {
    const log = { terminated: 0 };
    const file = ageEncrypt(sampleJsonl(true), PASS);
    const s = await openBackupInWorker(
      file,
      " Abandon ability able about above absent absorb ABSTRACT",
      () => fakeWorker(log),
    );
    expect(s.summary.hasNodeKey).toBe(true);
    expect(file.every((b) => b === 0)).toBe(true);
    expect(log.terminated).toBe(1);
    s.close();
  });
  it("rebuilds the wasm error code and the payload error", async () => {
    const log = { terminated: 0 };
    const bad = openBackupInWorker(ageEncrypt(sampleJsonl(), PASS), "abandon-zoo", () =>
      fakeWorker(log),
    );
    const e = await bad.catch((x: unknown) => x);
    expect(e).toBeInstanceOf(OpenFailure);
    expect(describeOpenError(e)).toMatch(/^Wrong passphrase/);
    const odd = ageEncrypt(enc.encode("just text\n"), PASS);
    const p = await openBackupInWorker(odd, PASS, () => fakeWorker(log)).catch((x: unknown) => x);
    expect(p).toBeInstanceOf(PayloadError);
    expect(log.terminated).toBe(2);
  });
  it("fails plainly when the worker errors or cannot start", async () => {
    let fire: (ev: { data: unknown }) => void = () => undefined;
    const log = { terminated: 0 };
    const crashing: OpenWorkerLike = {
      addEventListener(type: string, fn: (ev: { data: unknown }) => void) {
        if (type === "error") fire = fn;
      },
      postMessage() {
        queueMicrotask(() => {
          fire({ data: null });
        });
      },
      terminate() {
        log.terminated++;
      },
    };
    const e = await openBackupInWorker(new Uint8Array(8), PASS, () => crashing).catch(
      (x: unknown) => x,
    );
    expect(describeOpenError(e)).toBe("The backup could not be opened.");
    expect(log.terminated).toBe(1);
    const f = new Uint8Array([1, 2, 3]);
    await expect(
      openBackupInWorker(f, PASS, () => {
        throw new Error("no workers");
      }),
    ).rejects.toThrow(/no workers/);
    expect([...f]).toEqual([0, 0, 0]);
  });
});

describe("opening a backup", () => {
  it("takes the last delivery state in the file, even when the clock went back", () => {
    const line = (o: object): string => JSON.stringify(o) + "\n";
    const jsonl = new TextEncoder().encode(
      line({ type: "message", uid: "7", time: 90, conv: "dm:00", text: "x", delivery: "queued" }) +
        line({ type: "delivery", uid: "7", time: 100, delivery: "sent" }) +
        line({ type: "delivery", uid: "7", time: 90, delivery: "delivered" }),
    );
    expect(messagesCsv(jsonl)).toContain(",x,delivered,");
  });

  it("decrypts with a sloppily typed passphrase and builds the downloads", () => {
    const file = ageEncrypt(sampleJsonl(true), PASS);
    const s = openBackup(file, "  Abandon ability able about above absent absorb ABSTRACT ");
    expect(s.summary.hasNodeKey).toBe(true);
    expect(s.summary.messages).toBe(2);

    const messages = noBom(s.file("messages.csv", { secrets: false }));
    const rows = messages.split("\r\n");
    expect(rows[0]).toBe(
      "uid,time,time_utc,conv,conv_name,direction,sender,text,delivery,route,snr,flood",
    );
    // The delivery line replaced "sent"; the conversation name came from the contact.
    expect(messages).toContain(
      '18446744073709551615,1779500000,2026-05-23T01:33:20.000Z,dm:ab0102030405,Zoë =SUM(1),out,me,"line one\nline ""two"", with a comma \u{1F525}",delivered,direct,-3.25,false',
    );
    expect(messages).toContain('channel:1,"Hikers, \u{1F97E}",in,Zoë,\'-2 degrees,none,3,5.5,true');

    const contacts = noBom(s.file("contacts.csv", { secrets: false }));
    expect(contacts).toContain("52.370216,-4.895168");
    expect(contacts).not.toContain("cd".repeat(8));

    expect(noBom(s.file("channels.csv", { secrets: false }))).toBe(
      'idx,name\r\n0,Public\r\n1,"Hikers, \u{1F97E}"\r\n',
    );
    const withSecrets = noBom(s.file("channels.csv", { secrets: true }));
    expect(withSecrets).toContain("idx,name,secret");
    expect(withSecrets).toContain("11".repeat(32));

    const raw = s.file("backup.jsonl", { secrets: false });
    expect(dec.decode(raw)).toBe(dec.decode(sampleJsonl(true)));
  });

  it("wipes and refuses after close", () => {
    const s = openBackup(ageEncrypt(sampleJsonl(), PASS), PASS);
    s.close();
    expect(s.closed).toBe(true);
    expect(() => s.file("backup.jsonl", { secrets: false })).toThrow(/closed/);
  });

  it("wipes the plaintext that is not a backup", () => {
    let seen: Uint8Array | null = null;
    const fake = (): Uint8Array => (seen = enc.encode("just some text"));
    expect(() => openBackup(new Uint8Array(1), PASS, fake)).toThrow(PayloadError);
    expect(seen).not.toBeNull();
    expect([...(seen as unknown as Uint8Array)].every((b) => b === 0)).toBe(true);
  });

  it("shows a clear message for a wrong passphrase", () => {
    const file = ageEncrypt(sampleJsonl(), PASS);
    let err: unknown;
    try {
      openBackup(file, "abandon-ability-able-about-above-absent-absorb-zoo");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as { code: string }).code).toBe("E_AGE_BAD_PASSPHRASE");
    const text = describeOpenError(err);
    expect(text).toMatch(/^Wrong passphrase/);
    expect(text).not.toMatch(/E_|abandon/);
  });

  it("reports a file that is not age, and a damaged one", () => {
    expect(describeOpenError(catchOf(() => openBackup(enc.encode("hello"), PASS)))).toMatch(
      /not an EmberMesh backup file/,
    );
    const file = ageEncrypt(sampleJsonl(), PASS);
    const cut = file.slice(0, file.length - 4);
    expect(describeOpenError(catchOf(() => openBackup(cut, PASS)))).toMatch(
      /damaged or incomplete/,
    );
  });

  it("opens the reference fixture made by the age tool", () => {
    // A copy of em-age/tests/fixtures/age-go-logn10.age in embermesh.
    const f = readFileSync(new URL("./fixtures/age-go-logn10.age", import.meta.url));
    // Opens with the right passphrase (the plaintext is not a backup, so the payload check says so).
    const e = catchOf(() => openBackup(f, "EM-age fixture passphrase"));
    expect(e).toBeInstanceOf(PayloadError);
  });

  it("describes other failures plainly", () => {
    expect(describeOpenError(new Error("boom"))).toBe("The backup could not be opened.");
    expect(describeOpenError("x")).toBe("The backup could not be opened.");
  });
});

function catchOf(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error("did not throw");
}
