// File System Access helpers: save/open backup files and read the nRF52 bootloader drive.
// Every picker here must be called from a user gesture (a click handler).

export const MAX_OPEN_BYTES = 96 * 1024 * 1024;
export const MAX_INFO_BYTES = 64 * 1024;
export const MAX_CURRENT_UF2_BYTES = 4 * 1024 * 1024; // an nRF52 app (<1 MiB) is under 2 MiB as UF2

export class FsaError extends Error {
  code: "E_CANCELLED" | "E_FILE_TOO_BIG" | "E_DRIVE_FILES" | "E_NOT_SAVED";
  constructor(code: FsaError["code"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "FsaError";
    this.code = code;
  }
}

const MAX_NAME = 120;
/** A longer "extension" is no file type, and would leave no room for the name. */
const MAX_EXTENSION = 16;

/**
 * The name of a file from the user's disk, for display: no control, formatting or line-break
 * characters (they could split or reorder the text of a dialog), and not too long.
 */
export function displayName(name: string): string {
  const chars = Array.from(name.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "_"));
  if (chars.length <= MAX_NAME) return chars.join("");
  const dot = chars.lastIndexOf(".");
  const ext = dot > 0 && chars.length - dot <= MAX_EXTENSION ? chars.slice(dot) : [];
  return [...chars.slice(0, MAX_NAME - ext.length), ...ext].join("");
}

interface SaveWindow {
  showSaveFilePicker?: (o: {
    suggestedName: string;
    types?: { description: string; accept: Record<string, string[]> }[];
  }) => Promise<FileSystemFileHandle>;
  showOpenFilePicker?: (o: {
    multiple: false;
    types?: { description: string; accept: Record<string, string[]> }[];
  }) => Promise<FileSystemFileHandle[]>;
  showDirectoryPicker?: (o?: { mode?: "read" }) => Promise<FileSystemDirectoryHandle>;
}
function win(): SaveWindow {
  return globalThis as unknown as SaveWindow;
}

function isAbort(e: unknown): boolean {
  return e instanceof DOMException && e.name === "AbortError";
}

function ownBytes(b: Uint8Array): Uint8Array<ArrayBuffer> {
  const o = new Uint8Array(new ArrayBuffer(b.length));
  o.set(b);
  return o;
}

/** Whether `saveFile` knows that the file was written: not for a download. */
export function seesSaves(): boolean {
  return win().showSaveFilePicker !== undefined;
}

/**
 * Save through the save dialog; fall back to a download link. Resolves with the name the file was
 * saved under: the one the user chose in the dialog (which may differ from `name`), or `name` for
 * a download. The page is not told whether a download arrives: `arrived` asks the user, for a file
 * that what follows depends on, and a no rejects with E_NOT_SAVED.
 */
export async function saveFile(
  name: string,
  bytes: Uint8Array,
  arrived?: () => Promise<boolean>,
): Promise<string> {
  const w = win();
  const blob = new Blob([ownBytes(bytes)], { type: "application/octet-stream" });
  if (w.showSaveFilePicker) {
    try {
      const h = await w.showSaveFilePicker({ suggestedName: name });
      const ws = await h.createWritable();
      try {
        await ws.write(blob);
      } finally {
        await ws.close();
      }
      return h.name === "" ? name : displayName(h.name);
    } catch (e) {
      if (isAbort(e)) throw new FsaError("E_CANCELLED", "Save cancelled.", { cause: e });
      throw e;
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.rel = "noopener";
    document.body.append(a);
    a.click();
    a.remove();
  } finally {
    // Give the browser a tick to start the download before releasing the blob.
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 10_000);
  }
  if (arrived !== undefined && !(await arrived())) {
    throw new FsaError(
      "E_NOT_SAVED",
      "The backup file was not saved, so the run stopped before it installed anything.",
    );
  }
  return name;
}

async function readCapped(f: File, cap: number): Promise<Uint8Array> {
  if (f.size > cap) throw new FsaError("E_FILE_TOO_BIG", `${displayName(f.name)} is too large.`);
  return new Uint8Array(await f.arrayBuffer());
}

function pickWithInput(accept: string, multiple: boolean): Promise<File[]> {
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = multiple;
    input.addEventListener("change", () => {
      resolve(Array.from(input.files ?? []));
    });
    input.addEventListener("cancel", () => {
      reject(new FsaError("E_CANCELLED", "Selection cancelled."));
    });
    input.click();
  });
}

/** Open one backup file (.embackup or .tar). */
export async function openBackupFile(): Promise<{ name: string; bytes: Uint8Array }> {
  const w = win();
  let file: File;
  if (w.showOpenFilePicker) {
    try {
      const [h] = await w.showOpenFilePicker({
        multiple: false,
        types: [
          {
            description: "EmberMesh backup",
            accept: { "application/octet-stream": [".embackup", ".tar"] },
          },
        ],
      });
      if (!h) throw new FsaError("E_CANCELLED", "Selection cancelled.");
      file = await h.getFile();
    } catch (e) {
      // NotAllowedError: a second click while the dialog is open. That dialog still counts.
      if (isAbort(e) || (e instanceof DOMException && e.name === "NotAllowedError")) {
        throw new FsaError("E_CANCELLED", "Selection cancelled.", { cause: e });
      }
      throw e;
    }
  } else {
    const [f] = await pickWithInput(".embackup,.tar", false);
    if (!f) throw new FsaError("E_CANCELLED", "Selection cancelled.");
    file = f;
  }
  return { name: displayName(file.name), bytes: await readCapped(file, MAX_OPEN_BYTES) };
}

async function fileIn(dir: FileSystemDirectoryHandle, name: string): Promise<File> {
  try {
    return await (await dir.getFileHandle(name)).getFile();
  } catch (e) {
    throw new FsaError("E_DRIVE_FILES", `${name} not found in the chosen folder.`, { cause: e });
  }
}

/**
 * Read INFO_UF2.TXT and CURRENT.UF2 from the bootloader drive. `folder` uses the directory
 * picker (falling back to files when the API is missing); `files` asks for the two files with a
 * multi-file input. Chrome refuses folders under its blocked paths ("This folder contains system
 * files"), which includes where Linux mounts removable drives (/run/media, /media), so Linux users
 * need `files`. Call only from a user gesture.
 */
export async function pickDrive(
  mode: "folder" | "files" = "folder",
): Promise<{ infoUf2: string; currentUf2: Uint8Array }> {
  const w = win();
  let info: File;
  let current: File;
  if (mode === "folder" && w.showDirectoryPicker) {
    try {
      const dir = await w.showDirectoryPicker({ mode: "read" });
      info = await fileIn(dir, "INFO_UF2.TXT");
      current = await fileIn(dir, "CURRENT.UF2");
    } catch (e) {
      if (isAbort(e)) throw new FsaError("E_CANCELLED", "Selection cancelled.", { cause: e });
      throw e;
    }
  } else {
    const files = await pickWithInput(".txt,.uf2,.TXT,.UF2", true);
    const find = (n: string): File | undefined => files.find((f) => f.name.toUpperCase() === n);
    const i = find("INFO_UF2.TXT");
    const c = find("CURRENT.UF2");
    if (!i || !c) {
      throw new FsaError("E_DRIVE_FILES", "Select both INFO_UF2.TXT and CURRENT.UF2.");
    }
    info = i;
    current = c;
  }
  const infoBytes = await readCapped(info, MAX_INFO_BYTES);
  const currentUf2 = await readCapped(current, MAX_CURRENT_UF2_BYTES);
  return { infoUf2: new TextDecoder().decode(infoBytes), currentUf2 };
}
