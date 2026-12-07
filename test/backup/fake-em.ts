import type { ArchiveCodec } from "../../src/backup/archive";
import type { BackupFileName, EnvelopeParams } from "../../src/wasm/types";

/** Spec-layout header codec (lenient parse: policy checks live in the flasher). */
export function headerBytes(p: EnvelopeParams): Uint8Array {
  const h = new Uint8Array(48);
  h.set([0x45, 0x4d, 0x42, 0x4b, 1, p.kdf, 0, 0], 0);
  const dv = new DataView(h.buffer);
  dv.setUint32(8, p.mKib, true);
  dv.setUint32(12, p.t, true);
  dv.setUint32(16, p.p, true);
  h.set(p.salt, 20);
  h.set(p.iv, 36);
  return h;
}

class FakeEmError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Fake em-web: tar is a JSON blob, enough to check plumbing and byte identity. */
export function fakeEm(): ArchiveCodec {
  return {
    envelopeHeader: headerBytes,
    envelopeParse(file) {
      const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
      return {
        kdf: 1,
        mKib: dv.getUint32(8, true),
        t: dv.getUint32(12, true),
        p: dv.getUint32(16, true),
        salt: file.slice(20, 36),
        iv: file.slice(36, 48),
        ciphertextOffset: 48,
      };
    },
    packArchive(board, files) {
      const o: Record<string, string> = {};
      for (const [k, v] of Object.entries(files)) o[k] = Buffer.from(v).toString("hex");
      return new TextEncoder().encode(JSON.stringify({ board, files: o }));
    },
    unpackArchive(board, tar) {
      let j: unknown;
      try {
        j = JSON.parse(new TextDecoder().decode(tar));
      } catch (e) {
        throw new FakeEmError("E_TAR", `bad tar: ${String(e)}`);
      }
      const obj = j as { board: string; files: Record<string, string> };
      if (obj.board !== board) throw new FakeEmError("E_BOARD", "wrong board");
      const files: Record<string, Uint8Array> = {};
      for (const [k, v] of Object.entries(obj.files))
        files[k] = new Uint8Array(Buffer.from(v, "hex"));
      return {
        meta: {
          board,
          chip: "nRF52840",
          source: "test",
          device: null,
          files: Object.keys(files) as BackupFileName[],
        },
        files,
      };
    },
  };
}
