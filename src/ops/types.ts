// Operations contract (FLASHER-DESIGN.md, "Operations"). Implementations live in src/ops/*.ts.
import type { VerifiedImage } from "../catalog/manifest";
import type { NoProof } from "../drivers/nrf52/app-proof";
import type { DeviceDriver, RunCtx } from "../drivers/types";
import type { BackupFileName } from "../wasm/types";

/** `VerifiedImage` instances are made only by catalog/manifest.ts; check with `instanceof`. */
export type ImageSource =
  VerifiedImage | { verified: false; name: string; bytes: Uint8Array; acknowledged: true };
export interface SessionBackup {
  board: string;
  deviceId: string;
  files: Map<BackupFileName, Uint8Array>;
  savedSha256: string | null;
  /** The name of the file it was last saved as. */
  savedName?: string;
  /**
   * Read from an nRF52840 without a complete app the page can name, and why: it may hold only a
   * part of the node's data. A copy of what was there, never taken as the good one.
   */
  unverified?: NoProof;
  /**
   * The full backup of a bootloader update that went on past it in this tab and has not ended:
   * "Finish bootloader update" may put it back (session.ts `backupForFinish`). An unverified one
   * only when the user chose to go on with exactly this data.
   */
  forFinish?: true;
}
export interface Session {
  backups: SessionBackup[];
  /**
   * The backup file whose data a stopped run (bootloader update, Install or Restore) was to put on
   * the node, in place of a backup marked `forFinish`: "Finish bootloader update" asks for it by
   * this name.
   */
  fileForFinish?: { board: string; deviceId: string; name: string } | null;
  current(board: string, deviceId: string | null): SessionBackup | null;
}

/** The backup an install takes and saves itself, before it writes anything. */
export type BackupFirst = {
  /** Always sealed: there is no plaintext backup here. */
  passphrase: string;
  /** Must reject when the file was not saved: the install goes on once this resolves. */
  save: SaveFile;
};
export type FlashRequest = {
  image: ImageSource;
  role: string | null;
  keepData: boolean;
  /**
   * "This is a new node": install without the session backup requirement, after one confirm that
   * says what is at risk. Honoured by flash only, and not on the nRF54L15 (its backup is always
   * required). Everything else (device id, keep-data and data-window refusals) still applies.
   */
  skipBackup?: boolean;
  /**
   * Take a full backup in this run and save it, after the one confirm and before any write, in
   * place of the session backup an install needs. Honoured by flash only. When the backup fails,
   * is stopped or is not saved, nothing is written. Not together with `skipBackup`, and on the
   * nRF52840 only with `keepData: false`.
   */
  backupFirst?: BackupFirst;
  /**
   * Whether the install may rely on this session backup. Asked for the very one it would use; a no
   * refuses the install (E_NO_BACKUP) before anything is erased or installed. Without it, any
   * session backup of the node will do.
   */
  accepts?: (b: SessionBackup) => boolean;
};
/**
 * Hands a sealed backup file to the user. May resolve with the name the file was saved under when
 * the user changed it in the save dialog; nothing means the suggested name was kept.
 */
export type SaveFile = (name: string, bytes: Uint8Array) => Promise<string> | Promise<void>;
export type BackupRequest = {
  passphrase: string | null;
  save: SaveFile;
};
export type RestoreRequest = {
  archive: Uint8Array;
  passphrase: string | null;
  mode: "full" | "data-only";
  app: "backup" | "keep" | ImageSource;
  cloneIdentity: boolean;
  /** The file's name, which may say that it is UNVERIFIED. */
  name?: string;
};
export type EraseRequest = { files: BackupFileName[] };
export type RecoverRequest = { archive: Uint8Array; passphrase: string | null };
export type OtafixRequest = {
  updater: ImageSource;
  after: "restore" | "fresh";
  install: ImageSource | null;
  /** GDFU only: install the version already there again, to change the radio band. */
  reinstall?: boolean;
  /**
   * The packages for the board's other Board-IDs (XIAO and XIAO Sense). The run takes the one
   * that fits the drive identify reads.
   */
  otherUpdaters?: ImageSource[];
  /** OTAFIX only: the person chose OTAFIX, so it may replace an installed GDFU. */
  replaceGdfu?: boolean;
};

export type FlashOp = (d: DeviceDriver, r: FlashRequest, s: Session, ctx: RunCtx) => Promise<void>;
export type BackupOp = (
  d: DeviceDriver,
  r: BackupRequest,
  s: Session,
  ctx: RunCtx,
) => Promise<SessionBackup>;
export type RestoreOp = (
  d: DeviceDriver,
  r: RestoreRequest,
  s: Session,
  ctx: RunCtx,
) => Promise<void>;
export type EraseOp = (d: DeviceDriver, r: EraseRequest, s: Session, ctx: RunCtx) => Promise<void>;
export type RecoverOp = (
  d: DeviceDriver,
  r: RecoverRequest,
  s: Session,
  ctx: RunCtx,
) => Promise<void>;
export type OtafixUpdateOp = (
  d: DeviceDriver,
  r: OtafixRequest,
  s: Session,
  ctx: RunCtx,
) => Promise<void>;
