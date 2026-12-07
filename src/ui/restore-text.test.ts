import { describe, expect, it } from "vitest";
import { PLAINTEXT_WARNING } from "../backup/archive";
import { verifyLines } from "./restore-text";

describe("verifyLines", () => {
  it("claims nothing before the file is parsed", () => {
    const l = verifyLines({});
    expect(l.every((x) => !x.ok)).toBe(true);
  });
  it("encrypted: decrypted and unmodified, but never signature-verified", () => {
    const l = verifyLines({ parsed: { unencrypted: false, warning: null } });
    expect(l).toHaveLength(1);
    expect(l[0]?.ok).toBe(true);
    expect(l[0]?.text).toMatch(/Decrypted/);
    expect(l[0]?.text).not.toMatch(/signature/i);
  });
  it("plain tar: shows the unauthenticated warning and no 'decrypted' or 'verified' claim", () => {
    const l = verifyLines({ parsed: { unencrypted: true, warning: PLAINTEXT_WARNING } });
    expect(l[0]).toEqual({ ok: false, text: PLAINTEXT_WARNING });
    const all = l.map((x) => x.text).join(" ");
    expect(all).not.toMatch(/decrypted|signature/i);
    expect(all).toMatch(/does not prove/);
  });
  it("plain tar without a warning string still warns", () => {
    const l = verifyLines({ parsed: { unencrypted: true, warning: null } });
    expect(l[0]?.text).toMatch(/unauthenticated/);
  });
});
