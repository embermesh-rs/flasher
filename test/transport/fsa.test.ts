import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FsaError, openBackupFile, saveFile } from "../../src/transport/fsa";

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

  describe("without a save dialog", () => {
    let clicks: number;
    beforeEach(() => {
      vi.useFakeTimers();
      clicks = 0;
      const a = {
        click: () => {
          clicks++;
        },
        remove: () => undefined,
      };
      const body = { append: () => undefined };
      vi.stubGlobal("document", { createElement: () => a, body });
    });
    afterEach(() => {
      vi.runAllTimers();
      vi.useRealTimers();
    });

    it("asks whether the download arrived, after it began, and goes on with a yes", async () => {
      const arrived = vi.fn(() => {
        expect(clicks).toBe(1);
        return Promise.resolve(true);
      });
      expect(await saveFile("a.embackup", new Uint8Array(1), arrived)).toBe("a.embackup");
      expect(arrived).toHaveBeenCalledOnce();
    });

    it("rejects as not saved with a no", async () => {
      await expect(
        saveFile("a.embackup", new Uint8Array(1), () => Promise.resolve(false)),
      ).rejects.toMatchObject({ code: "E_NOT_SAVED" });
    });

    it("asks nothing when nothing depends on the file", async () => {
      expect(await saveFile("a.json", new Uint8Array(1))).toBe("a.json");
      expect(clicks).toBe(1);
    });
  });

  it("does not ask when the save dialog wrote the file", async () => {
    vi.stubGlobal("showSaveFilePicker", pickerSaving("b.embackup").picker);
    const arrived = vi.fn(() => Promise.resolve(false));
    expect(await saveFile("a.embackup", new Uint8Array(1), arrived)).toBe("b.embackup");
    expect(arrived).not.toHaveBeenCalled();
  });
});

it("an opened backup file has a name that can't break up a dialog", async () => {
  const getFile = (): Promise<File> => Promise.resolve(new File([], "a\n\nb.embackup"));
  vi.stubGlobal("showOpenFilePicker", () => Promise.resolve([{ getFile }]));
  expect((await openBackupFile()).name).toBe("a__b.embackup");
});

it("a second click while the open dialog is up counts as cancelled, not as a failure", async () => {
  vi.stubGlobal("showOpenFilePicker", () =>
    Promise.reject(new DOMException("File picker already active.", "NotAllowedError")),
  );
  await expect(openBackupFile()).rejects.toMatchObject({ code: "E_CANCELLED" });
});
