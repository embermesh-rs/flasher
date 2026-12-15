// The codec against the firmware's golden vectors. test/bleupdate/vectors.json is a copy of
// em-app/tests/data/ble_ota_vectors.json (generated independently of the Rust codec); do not edit
// it here, copy the firmware's file over it.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  HEADER_LEN,
  ProtocolError,
  STATE_NAMES,
  UnsupportedProtoError,
  asciiText,
  encodeBegin,
  encodeCancel,
  encodeCheck,
  encodeData,
  encodeHeaderPut,
  headerChunkFor,
  headerPuts,
  maxChunkFor,
  parseInfo,
  parseStatus,
  q,
  reasonName,
  toHex,
  type Info,
  type StateStatus,
} from "../../src/bleupdate/protocol";

type Rec = Record<string, unknown>;

function isRecord(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A list of named cases; each case keeps its raw record for typed field access. */
function cases(root: Rec, key: string): Rec[] {
  const v = root[key];
  if (!Array.isArray(v)) throw new Error(`vectors.json: ${key} is not a list`);
  return v.map((e: unknown) => {
    if (!isRecord(e)) throw new Error(`vectors.json: bad ${key}`);
    return e;
  });
}

function str(r: Rec, k: string): string {
  const v = r[k];
  if (typeof v !== "string") throw new Error(`vectors.json: ${k} is not a string`);
  return v;
}
function num(r: Rec, k: string): number {
  const v = r[k];
  if (typeof v !== "number") throw new Error(`vectors.json: ${k} is not a number`);
  return v;
}
function rec(r: Rec, k: string): Rec {
  const v = r[k];
  if (!isRecord(v)) throw new Error(`vectors.json: ${k} is not an object`);
  return v;
}

const raw: unknown = JSON.parse(readFileSync(new URL("./vectors.json", import.meta.url), "utf8"));
if (!isRecord(raw)) throw new Error("vectors.json is not an object");
const V = raw;
const INFO_FLAGS = rec(V, "info_flags");
const bytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, "hex"));
const flagBits = (flags: Info["flags"]): number =>
  Object.entries(INFO_FLAGS).reduce((n, [name, bit]) => {
    const camel = name.replace(/_(\w)/g, (_m, c: string) => c.toUpperCase());
    const on = (flags as unknown as Record<string, boolean>)[camel];
    return n | (on === true && typeof bit === "number" ? bit : 0);
  }, 0);

describe("golden vectors (firmware, em-app/tests/data/ble_ota_vectors.json)", () => {
  it("agree with the codec's constants", () => {
    const u = rec(V, "uuids");
    expect(str(u, "service")).toBe("e1f40001-6d2b-4c51-8f0e-3a9b7c5d2e10");
    const c = rec(V, "constants");
    expect([
      num(c, "proto"),
      num(c, "info_len"),
      num(c, "status_len"),
      num(c, "header_len"),
    ]).toEqual([1, 100, 20, HEADER_LEN]);
    expect(Object.entries(rec(V, "states")).map(([n, i]) => [i, n])).toEqual(
      STATE_NAMES.map((n, i) => [i, n]),
    );
    for (const [name, code] of Object.entries(rec(V, "reasons"))) {
      expect(reasonName(Number(code))).toBe(name);
    }
  });

  it.each(cases(V, "info"))("INFO: $name", (v) => {
    const f = rec(v, "fields");
    const i = parseInfo(bytes(str(v, "hex")));
    expect({
      flags: flagBits(i.flags),
      refuse: i.refuse,
      flags2: i.bondStored ? 1 : 0,
      att_mtu: i.attMtu,
      max_chunk: i.maxChunk,
      window: i.window,
      slot_max: i.slotMax,
      unconfirmed_s: i.unconfirmedS,
      board: i.board,
      role: i.role,
      version: i.version,
      ota_pubkey: toHex(i.otaPubkey),
    }).toEqual(f);
  });

  it.each(cases(V, "state"))("STATE: $name", (v) => {
    const f = rec(v, "fields");
    const s = parseStatus(bytes(str(v, "hex")));
    expect(s.kind).toBe("state");
    const st = s as StateStatus;
    expect({
      state: STATE_NAMES.indexOf(st.state),
      reason: st.reason,
      flags:
        (st.mine ? 1 : 0) |
        (st.refused ? 2 : 0) |
        (st.custom ? 4 : 0) |
        (st.restarting ? 8 : 0) |
        (st.busy ? 16 : 0),
      session: st.session,
      acked: st.acked,
      total: st.total,
      left_s: st.leftS ?? 65535,
      source: st.source,
    }).toEqual(f);
  });

  it.each(cases(V, "check"))("CHECK: $name", (v) => {
    const f = rec(v, "fields");
    const s = parseStatus(bytes(str(v, "hex")));
    if (s.kind !== "check") throw new Error("not a CHECK");
    const trust = rec(V, "trust");
    const newer = rec(V, "newer");
    expect({
      reason: s.reason,
      trust: trust[s.trust],
      newer: newer[s.newer],
      version: s.version,
    }).toEqual(f);
  });

  it.each(cases(V, "ctrl"))("CTRL encode: $name", (v) => {
    let out: Uint8Array;
    switch (str(v, "op")) {
      case "header_put":
        out = encodeHeaderPut(num(v, "off"), bytes(str(v, "data")));
        break;
      case "check":
        out = encodeCheck(num(v, "file_len"));
        break;
      case "begin":
        out = encodeBegin(num(v, "file_len"));
        break;
      case "cancel":
        out = encodeCancel(num(v, "session"));
        break;
      default:
        throw new Error("unknown vector op");
    }
    expect(toHex(out)).toBe(str(v, "hex"));
  });

  it.each(cases(V, "data"))("DATA encode: $name", (v) => {
    const payload = bytes(str(v, "payload"));
    expect(toHex(encodeData(num(v, "offset"), payload, 240))).toBe(str(v, "hex"));
  });

  it.each(cases(V, "max_chunk"))("max_chunk for MTU $att_mtu", (v) => {
    expect(maxChunkFor(num(v, "att_mtu"))).toBe(num(v, "max_chunk"));
  });
});

// ctrl_invalid is what the device refuses; the client never decodes CTRL, so those vectors have
// nothing to check here beyond the encoders refusing the same shapes (below).

describe("client-side rules (not in the firmware vectors)", () => {
  const frame = (f: number[], tail: number[] = []): Uint8Array => {
    const b = new Uint8Array(20);
    b.set([1, 2, 7, ...f], 0);
    b.set(tail, 4);
    return b;
  };

  it("INFO text: control bytes become ?", () => {
    const b = bytes(str(cases(V, "info")[0] ?? {}, "hex"));
    b.set([0x76, 0x31, 0x07, 0x1b, 0x5b, 0x32, 0x4a], 52);
    b.fill(0, 59, 68);
    expect(parseInfo(b).version).toBe("v1??[2J");
  });

  it("a STATE that is not mine is zeroed and loses custom and restarting", () => {
    // flags: custom | restarting | busy, no mine; garbage in session, acked, total, left_s, source
    const b = frame([0x1c], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 30, 0, 4, 0]);
    expect(parseStatus(b)).toEqual({
      kind: "state",
      state: "receiving",
      reason: 0,
      mine: false,
      refused: false,
      custom: false,
      restarting: false,
      busy: true,
      session: 0,
      acked: 0,
      total: 0,
      leftS: null,
      source: 0,
    });
  });

  it("a refused BEGIN is mine and refused with the real reason", () => {
    expect(parseStatus(frame([0x03]))).toMatchObject({ refused: true, mine: true, reason: 7 });
  });

  it("a refused flag without mine carries no reason", () => {
    expect(parseStatus(frame([0x02]))).toMatchObject({ refused: true, mine: false, reason: 0 });
  });
});

describe("INFO errors", () => {
  const good = bytes(str(cases(V, "info")[0] ?? {}, "hex"));

  it("rejects a short record", () => {
    expect(() => parseInfo(good.subarray(0, 99))).toThrow(ProtocolError);
  });
  it("rejects an empty record", () => {
    expect(() => parseInfo(new Uint8Array(0))).toThrow(ProtocolError);
  });
  it("reports another protocol version without guessing its layout", () => {
    const b = good.slice();
    b[0] = 2;
    const err = (() => {
      try {
        parseInfo(b);
        return null;
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(UnsupportedProtoError);
    expect(err instanceof UnsupportedProtoError && err.proto).toBe(2);
  });
  it("rejects a zero max_chunk or a window smaller than a chunk", () => {
    const zero = good.slice();
    new DataView(zero.buffer).setUint16(6, 0, true);
    expect(() => parseInfo(zero)).toThrow(/max_chunk/);
    const small = good.slice();
    new DataView(small.buffer).setUint32(8, 100, true);
    expect(() => parseInfo(small)).toThrow(/window/);
  });
});

describe("STATUS errors", () => {
  it("rejects a short frame, an unknown kind, state and trust", () => {
    expect(() => parseStatus(new Uint8Array(19))).toThrow(ProtocolError);
    const kind = new Uint8Array(20);
    kind[0] = 9;
    expect(() => parseStatus(kind)).toThrow(/kind/);
    const state = new Uint8Array(20);
    state[0] = 1;
    state[1] = 7;
    expect(() => parseStatus(state)).toThrow(/STATE/);
    const trust = new Uint8Array(20);
    trust[0] = 2;
    trust[2] = 3;
    expect(() => parseStatus(trust)).toThrow(/trust/);
  });
  it("keeps left_s 0 as 0 seconds, not as none", () => {
    const f = new Uint8Array(20);
    f[0] = 1;
    f[1] = 4;
    f[3] = 1;
    new DataView(f.buffer).setUint16(16, 0, true);
    const s = parseStatus(f);
    expect(s.kind === "state" && s.leftS).toBe(0);
  });
});

describe("encoders refuse what the device would drop", () => {
  it("HEADER_PUT bounds", () => {
    expect(() => encodeHeaderPut(160, new Uint8Array(1))).toThrow(RangeError);
    expect(() => encodeHeaderPut(-1, new Uint8Array(1))).toThrow(RangeError);
    expect(() => encodeHeaderPut(0, new Uint8Array(0))).toThrow(RangeError);
    expect(() => encodeHeaderPut(150, new Uint8Array(11))).toThrow(RangeError);
    expect(encodeHeaderPut(150, new Uint8Array(10))).toHaveLength(12);
  });
  it("DATA bounds", () => {
    expect(() => encodeData(0, new Uint8Array(0), 240)).toThrow(RangeError);
    expect(() => encodeData(0, new Uint8Array(241), 240)).toThrow(RangeError);
    expect(() => encodeData(-1, new Uint8Array(1), 240)).toThrow(RangeError);
    expect(() => encodeData(2 ** 32, new Uint8Array(1), 240)).toThrow(RangeError);
    // The device checks offset + len with checked_add; the encoder only needs a u32 offset.
    expect(encodeData(0xffff_ffff, new Uint8Array(1), 240)).toHaveLength(5);
  });
  it("op arguments must be u32", () => {
    expect(() => encodeBegin(-1)).toThrow(RangeError);
    expect(() => encodeCheck(1.5)).toThrow(RangeError);
    expect(() => encodeCancel(2 ** 32)).toThrow(RangeError);
  });
});

describe("header chunking", () => {
  const header = Uint8Array.from({ length: HEADER_LEN }, (_, i) => i);

  it.each([1, 18, 59, 160, 500])("covers 160 bytes in order with chunks of %i", (n) => {
    const frames = headerPuts(header, n);
    let next = 0;
    for (const f of frames) {
      expect(f[0]).toBe(1);
      expect(f[1]).toBe(next);
      expect(f.length - 2).toBeLessThanOrEqual(n);
      next += f.length - 2;
    }
    expect(next).toBe(HEADER_LEN);
    expect(Uint8Array.from(frames.flatMap((f) => [...f.subarray(2)]))).toEqual(header);
  });
  it("rejects a header that is not 160 bytes", () => {
    expect(() => headerPuts(new Uint8Array(159), 18)).toThrow(RangeError);
  });
  it("fits a CTRL write in the ATT payload (MTU - 3) with its 2-byte op header", () => {
    expect(headerChunkFor(23)).toBe(18);
    expect(headerChunkFor(247)).toBe(242);
    expect(headerChunkFor(517)).toBe(242);
    expect(headerChunkFor(0)).toBe(1);
  });
});

describe("text", () => {
  it("asciiText stops at NUL and masks non-printable bytes", () => {
    expect(asciiText(Uint8Array.of(0x61, 0x62, 0, 0x63))).toBe("ab");
    expect(asciiText(Uint8Array.of(0x61, 0x1b, 0xff, 0x7f))).toBe("a???");
  });
  it("q() quotes, masks and caps device strings", () => {
    expect(q("v1.0")).toBe("“v1.0”");
    expect(q("<img src=x onerror=alert(1)>")).toBe("“<img src=x onerror=alert(1)>”");
    expect(q("a‮b\n")).toBe("“a?b?”");
    expect(q("x".repeat(100))).toBe("“" + "x".repeat(40) + "”");
  });
  it("maps reason codes", () => {
    expect(reasonName(0)).toBeNull();
    expect(reasonName(13)).toBe("pin_default");
    expect(reasonName(14)).toBe("locked");
    expect(reasonName(15)).toBe("not_bonded");
    expect(reasonName(19)).toBe("not_trusted");
    expect(reasonName(20)).toBe("pin_restart");
    expect(reasonName(99)).toBe("other");
  });
});
