// A bounded Intel HEX reader for nRF54L15 release images.
//
// em-web's checkForeign() parses Intel HEX for the nRF54L15 and returns the spans as regions
// (address and length) but not their bytes, so the bytes come from here. The caller is expected to
// run checkForeign() on the same file and compare its spans with these (see `sameSpans`).
//
// Accepted: record types 00 (data), 01 (EOF), 02 (extended segment address), 03 (start segment
// address, ignored), 04 (extended linear address), 05 (start linear address, ignored); upper- or
// lower-case hex; CR/LF line ends. Refused: bad checksums, overlapping data, anything after EOF but
// blank lines, missing EOF, more than `maxBytes` of data, and data past 4 GiB.
import type { Region } from "../../wasm/types";

export interface HexSpan {
  addr: number;
  data: Uint8Array;
}

export class HexError extends Error {
  readonly code = "E_HEX";
  constructor(message: string) {
    super(message);
    this.name = "HexError";
  }
}

export interface HexLimits {
  /** Most data bytes accepted. Default 2 MiB (the nRF54L15 has 1524 KiB of RRAM). */
  maxBytes?: number;
  /** Longest file accepted in bytes. Default 8 MiB. */
  maxFileBytes?: number;
}

const MAX_RECORD_CHARS = 1 + 2 * (5 + 255); // ':' + count, address(2), type, 255 data, checksum

function hexByte(s: string, i: number, line: number): number {
  const v = Number.parseInt(s.slice(i, i + 2), 16);
  if (!/^[0-9A-Fa-f]{2}$/.test(s.slice(i, i + 2)) || Number.isNaN(v)) {
    throw new HexError(`Line ${String(line)}: not a hex digit pair.`);
  }
  return v;
}

interface Piece {
  addr: number;
  bytes: number[];
}

/** Parse Intel HEX into address-ordered, merged spans. */
export function parseIntelHex(file: Uint8Array, limits: HexLimits = {}): HexSpan[] {
  const maxBytes = limits.maxBytes ?? 2 * 1024 * 1024;
  const maxFile = limits.maxFileBytes ?? 8 * 1024 * 1024;
  if (file.length > maxFile) throw new HexError("The HEX file is too large.");
  for (const b of file) {
    // Printable ASCII, tab, CR and LF only.
    if (b !== 0x09 && b !== 0x0a && b !== 0x0d && (b < 0x20 || b > 0x7e)) {
      throw new HexError("The HEX file is not ASCII text.");
    }
  }
  const text = new TextDecoder().decode(file);

  const pieces: Piece[] = [];
  let base = 0;
  let total = 0;
  let eof = false;
  const lines = text.split(/\r?\n/);
  for (let n = 0; n < lines.length; n++) {
    const line = (lines[n] ?? "").trim();
    const lineNo = n + 1;
    if (line === "") continue;
    if (eof) throw new HexError(`Line ${String(lineNo)}: data after the end-of-file record.`);
    if (!line.startsWith(":"))
      throw new HexError(`Line ${String(lineNo)}: does not start with ':'.`);
    if (line.length > MAX_RECORD_CHARS || line.length < 11 || line.length % 2 === 0) {
      throw new HexError(`Line ${String(lineNo)}: bad record length.`);
    }
    const bytes: number[] = [];
    for (let i = 1; i < line.length; i += 2) bytes.push(hexByte(line, i, lineNo));
    const count = bytes[0] ?? 0;
    if (bytes.length !== count + 5) {
      throw new HexError(`Line ${String(lineNo)}: byte count does not match the record.`);
    }
    let sum = 0;
    for (const b of bytes) sum = (sum + b) & 0xff;
    if (sum !== 0) throw new HexError(`Line ${String(lineNo)}: bad checksum.`);
    const offset = ((bytes[1] ?? 0) << 8) | (bytes[2] ?? 0);
    const type = bytes[3];
    const data = bytes.slice(4, 4 + count);
    switch (type) {
      case 0x00: {
        const addr = base + offset;
        if (addr + count > 0x1_0000_0000) {
          throw new HexError(`Line ${String(lineNo)}: data past the 32-bit address space.`);
        }
        total += count;
        if (total > maxBytes) throw new HexError("The HEX file holds too much data.");
        const last = pieces[pieces.length - 1];
        if (last && last.addr + last.bytes.length === addr) {
          for (const b of data) last.bytes.push(b);
        } else if (count > 0) {
          pieces.push({ addr, bytes: data });
        }
        break;
      }
      case 0x01:
        if (count !== 0) throw new HexError(`Line ${String(lineNo)}: bad end-of-file record.`);
        eof = true;
        break;
      case 0x02:
        if (count !== 2) throw new HexError(`Line ${String(lineNo)}: bad segment address record.`);
        base = (((data[0] ?? 0) << 8) | (data[1] ?? 0)) * 16;
        break;
      case 0x04:
        if (count !== 2) throw new HexError(`Line ${String(lineNo)}: bad linear address record.`);
        base = ((((data[0] ?? 0) << 8) | (data[1] ?? 0)) * 0x1_0000) >>> 0;
        break;
      case 0x03:
      case 0x05:
        if (count !== 4) throw new HexError(`Line ${String(lineNo)}: bad start address record.`);
        break;
      default:
        throw new HexError(`Line ${String(lineNo)}: unknown record type.`);
    }
  }
  if (!eof) throw new HexError("The HEX file has no end-of-file record.");

  pieces.sort((a, b) => a.addr - b.addr);
  const spans: HexSpan[] = [];
  let cur: Piece | null = null;
  for (const p of pieces) {
    if (cur && p.addr < cur.addr + cur.bytes.length) {
      throw new HexError(`The HEX file writes 0x${p.addr.toString(16)} twice.`);
    }
    if (cur && p.addr === cur.addr + cur.bytes.length) {
      for (const b of p.bytes) cur.bytes.push(b);
      continue;
    }
    if (cur) spans.push({ addr: cur.addr, data: Uint8Array.from(cur.bytes) });
    cur = { addr: p.addr, bytes: p.bytes.slice() };
  }
  if (cur) spans.push({ addr: cur.addr, data: Uint8Array.from(cur.bytes) });
  for (const p of pieces) p.bytes.fill(0);
  return spans;
}

/** True if `spans` cover exactly `regions` (em-web checkForeign's plan spans), in order. */
export function sameSpans(spans: HexSpan[], regions: Region[]): boolean {
  if (spans.length !== regions.length) return false;
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i];
    const r = regions[i];
    if (!s || !r || s.addr !== r.addr || s.data.length !== r.len) return false;
  }
  return true;
}
