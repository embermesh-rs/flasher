import { afterEach, describe, expect, it, vi } from "vitest";
import { FsaError, saveFile } from "../../src/transport/fsa";

afterEach(() => {
  vi.unstubAllGlobals();
});

function pickerSaving(name: string): { picker: ReturnType<typeof vi.fn>; written: Blob[] } {
  const written: Blob[] = [];
  const picker = vi.fn(() =>
    Promise.resolve({
      name,
      createWritable: () =>
        Promise.resolve({
          write: (b: Blob) => {
            written.push(b);
            return Promise.resolve();
          },
          close: () => Promise.resolve(),
        }),
    }),
  );
  return { picker, written };
}

describe("saveFile", () => {
  it("returns the name the user chose in the dialog, not the suggested one", async () => {
    const { picker, written } = pickerSaving("my-node.embackup");
    vi.stubGlobal("showSaveFilePicker", picker);
    const saved = await saveFile("xiao-aabb01-2026.embackup", new Uint8Array([1, 2, 3]));
    expect(picker).toHaveBeenCalledWith({ suggestedName: "xiao-aabb01-2026.embackup" });
    expect(saved).toBe("my-node.embackup");
    expect(written).toHaveLength(1);
  });

  it("falls back to the suggested name when the handle gives none", async () => {
    vi.stubGlobal("showSaveFilePicker", pickerSaving("").picker);
    expect(await saveFile("a.embackup", new Uint8Array(1))).toBe("a.embackup");
  });

  it("reports a closed dialog as a cancel", async () => {
    vi.stubGlobal(
      "showSaveFilePicker",
      vi.fn(() => Promise.reject(new DOMException("closed", "AbortError"))),
    );
    await expect(saveFile("a.embackup", new Uint8Array(1))).rejects.toBeInstanceOf(FsaError);
  });
});
