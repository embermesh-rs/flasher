// Manifest types (FLASHER-DESIGN.md, "Manifest").
// `manifest.json` is signed as exact bytes: Ed25519 over
// b"EMBERMESH-MANIFEST-1\0" || manifest.json bytes; `manifest.json.sig` is 128 lowercase hex + "\n".

/** Entries with a `kind` outside this list are ignored by the site. */
export type ManifestKind =
  | "esp-merged"
  | "esp-ota"
  | "nrf-dfu"
  | "nrf-uf2"
  | "nrf54-hex"
  | "maint-dfu"
  | "wipe-dfu"
  | "wipe-uf2"
  | "otafix-dfu"
  | "gdfu-dfu"
  | "em-web";

/** Which bootloader an update installs. */
export type BootKind = "otafix" | "gdfu";

/** The radio bands GDFU is built for, in MHz. */
export const GDFU_BANDS = ["433", "868", "915"] as const;
export type GdfuBand = (typeof GDFU_BANDS)[number];

export interface OtafixBootloader {
  name: string;
  version: string;
  boardId: string;
  softdevice: string;
  upstreamUrl: string;
  upstreamSha256: string;
  /** Board-IDs of the stock bootloaders this update replaces (they differ from `boardId`). */
  replacesBoardIds?: string[];
  /** gdfu-dfu only: the radio band of the build. Outside `GDFU_BANDS` it is never offered. */
  band?: string;
}

/** The `bootloader` object of a gdfu-dfu entry that may be offered. */
export interface GdfuBootloader extends OtafixBootloader {
  band: GdfuBand;
}

export interface ManifestFile {
  /** Matches `^(tools/)?[A-Za-z0-9._-]+$`, unique within the manifest. */
  path: string;
  /** At most 64 MiB. */
  size: number;
  sha256: string;
  /** Wire value; may be outside `ManifestKind` (such entries are ignored). */
  kind: string;
  board: string | null;
  role: string | null;
  dfu?: { sdReq: number[] };
  maintProtocol?: number;
  bootloader?: OtafixBootloader;
}

export interface Manifest {
  format: 1;
  /** Must equal the directory name `firmware/<tag>/`. */
  tag: string;
  version: string;
  prerelease: boolean;
  /** 40 hex. */
  commit: string;
  /** RFC 3339 UTC. */
  created: string;
  /** 64 hex. */
  otaKey: string;
  files: ManifestFile[];
}
