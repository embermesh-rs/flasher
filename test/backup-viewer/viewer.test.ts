import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { describeOpenError } from "../../src/backup-viewer/errors";
import { csvField, csvRow, csvText } from "../../src/backup-viewer/csv";
import { normalizePassphrase, wordCount } from "../../src/backup-viewer/passphrase";
import { PayloadError, summarize } from "../../src/backup-viewer/payload";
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

describe("opening a backup", () => {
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
    const f = readFileSync(
      new URL(
        "../../../wt-tdeck/embermesh/em-age/tests/fixtures/age-go-logn10.age",
        import.meta.url,
      ),
    );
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
