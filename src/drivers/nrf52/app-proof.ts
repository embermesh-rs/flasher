// Whether an nRF52840 node's app area holds a complete app that this page can name. This one
// function decides if the node's data counts as proven (ops/unproven.ts has what follows from it).
//
// Why the app: every run of this page writes the data before the app, and works on the data with
// a tool in the app's place. So a run that was cut off, in any browser or release, leaves the node
// without a complete app. Nothing the browser remembers is asked: other browsers, cleared storage
// and older releases would all escape that.

/** Why the app area is no proof. */
export type NoProof =
  /** Erased. */
  | "blank"
  /** The EmberMesh maintenance tool, of any release, or it runs now. */
  | "maint"
  /** The EmberMesh wipe tool, of any release. */
  | "wipe"
  /** An image with a hole in it: its write was cut off. */
  | "cut-off"
  /** Named, but its end cannot be read and it was not seen running here, so it may be cut off. */
  | "not-seen-running"
  /** No name the page knows as an app: another tool, other firmware, or anything else. */
  | "unknown";

export type AppVerdict =
  { proven: true; name: string } | { proven: false; why: NoProof; name?: string };

const PAGE = 4096;
/**
 * An erased run that reaches a page boundary ends the image when it is this long. The longest run
 * of 0xFF inside any EmberMesh nRF52840 image from v1.18.0.1-rc.2 to v1.19.0.1-rc.7 is 14 bytes.
 */
const GAP = 16;
/** Wipe tools are 5 to 8 KiB; the smallest EmberMesh app is over 150 KiB. */
const WIPE_MAX = 16 * 1024;

const FLASH_END = 0x10_0000;
const RAM = 0x2000_0000;
const RAM_END = 0x2004_0000;

/** One line for the user: what the node holds in place of a complete app the page can name. */
export function noProofText(v: Extract<AppVerdict, { proven: false }>): string {
  switch (v.why) {
    case "blank":
      return "The node has no app.";
    case "maint":
      return "The node holds the maintenance tool in place of its app.";
    case "wipe":
      return "The node holds the wipe tool in place of its app.";
    case "cut-off":
      return "The app on the node is only half written.";
    case "not-seen-running":
      return `The page did not see the app run on this node, so it can't tell whether its ${v.name ?? "own"} app is complete.`;
    case "unknown":
      return "The page doesn't know the app on the node.";
  }
}

function isErased(b: Uint8Array, from: number, to: number): boolean {
  for (let i = from; i < to; i++) if (b[i] !== 0xff) return false;
  return true;
}

/**
 * How long the image at the start of the app area is: up to the first erased gap that reaches a
 * page boundary. A DFU erases and writes only the pages of what it sends, so behind a shorter
 * image the rest of a longer, older one is still there, and that must not name this one.
 */
function imageLength(app: Uint8Array): number {
  for (let page = 0; page < app.length; page += PAGE) {
    const end = Math.min(page + PAGE, app.length);
    let tail = end;
    while (tail > page && app[tail - 1] === 0xff) tail--;
    // A gap can begin in the page before: its few erased bytes are then cut here, a page later.
    if (tail === page || end - tail >= GAP) return tail;
  }
  return app.length;
}

function inRam(x: number): boolean {
  return x >= RAM && x <= RAM_END;
}

/**
 * The exact length of an EmberMesh image, from the constants its startup code holds: the vector
 * table is at `base`, the reset handler right behind it, and the last thing in the image is the
 * initial value of the variables (`__sidata`, as long as `__edata` - `__sdata`). Checked on 206
 * released images (tools and apps) and 12 later builds. Null for an image not built that way.
 */
function emberMeshLength(app: Uint8Array, base: number): number | null {
  if (app.length < 0x180) return null;
  const v = new DataView(app.buffer, app.byteOffset, app.byteLength);
  const word = (at: number): number => v.getUint32(at, true);
  if (!inRam(word(0)) || word(4) !== base + 0x101) return null;
  if (word(0x160) !== 0xe000_ed08 || word(0x164) !== base) return null;
  const sdata = word(0x174);
  const edata = word(0x178);
  const load = word(0x17c);
  if (!inRam(sdata) || !inRam(edata) || edata < sdata) return null;
  if (load < base + 0x180 || load >= FLASH_END) return null;
  const length = load + (edata - sdata) - base;
  return length <= app.length ? length : null;
}

/** Texts only the MeshCore family's apps hold: a file of the companion, a setting of the others. */
const MESHCORE_APP = ["/contacts3", "flood.advert.interval"];
/** Texts of ZephCore's flash formatter and LR1110 updater, which are no apps. */
const FOREIGN_TOOL = ["Flash Formatter", "Firmware Updater"];

function emberMeshName(text: string): string | null {
  const m = /EmberMesh v(\d+(?:\.\d+)*(?:-rc\.\d+)?)/.exec(text);
  return m === null ? null : `EmberMesh ${m[1] ?? ""}`;
}

function foreignName(text: string): string | null {
  if (!MESHCORE_APP.some((t) => text.includes(t))) return null;
  return text.includes("ZephCore") ? "ZephCore" : "MeshCore";
}

/**
 * Judge the app area `app`, which starts at address `base`. `ran`: exactly these bytes were seen
 * running as an app, which shows that they are complete. Pass false while the maintenance tool
 * runs, when the node was already in its bootloader, and when the drive may be another node's.
 */
export function judgeApp(app: Uint8Array, base: number, ran: boolean): AppVerdict {
  if (isErased(app, 0, app.length)) return { proven: false, why: "blank" };
  const written = imageLength(app);
  if (written === 0) return { proven: false, why: "cut-off" };
  const latin1 = (end: number): string => new TextDecoder("latin1").decode(app.subarray(0, end));

  const length = emberMeshLength(app, base);
  if (length !== null) {
    // The image's own last bytes may be 0xFF, and then they look like the start of the gap.
    if (written + GAP <= length) return { proven: false, why: "cut-off" };
    const text = latin1(length);
    if (text.includes("EmberMesh Maint")) return { proven: false, why: "maint" };
    const name = emberMeshName(text);
    if (name !== null) return { proven: true, name };
    return { proven: false, why: length <= WIPE_MAX ? "wipe" : "unknown" };
  }

  // The end is not known here, so a tool that fills its last page may show the older app behind it:
  // a tool's name anywhere counts before an app's.
  const text = latin1(written);
  if (text.includes("EmberMesh Maint")) return { proven: false, why: "maint" };
  if (FOREIGN_TOOL.some((t) => text.includes(t))) return { proven: false, why: "unknown" };
  const name = emberMeshName(text) ?? foreignName(text);
  if (name === null) return { proven: false, why: "unknown" };
  return ran ? { proven: true, name } : { proven: false, why: "not-seen-running", name };
}
