// What the operations need from the outside: em-web, the OTA key, and envelope options.
// Production uses the defaults; tests replace them with `setOpsDeps`.
import type { ArchiveCodec } from "../backup/archive";
import type { EnvelopeOptions } from "../backup/envelope";
import { OTA_PUBKEY_HEX } from "../config/keys";
import * as realEm from "../wasm/em";
import type {
  BoardInfo,
  EspChecks,
  EspReleaseLayout,
  GdfuChecks,
  OtafixPlan,
  OtaInfo,
  TableKind,
  Verdict,
} from "../wasm/types";

/** The slice of em-web the operations call. `initEm()` must have resolved before an op runs. */
export interface OpsEm extends ArchiveCodec {
  boards(): BoardInfo[];
  espTableKind(board: string, table: Uint8Array): TableKind;
  /** The ESP32-S3 board checks; null with an em-web that does not have them. */
  espChecks: EspChecks | null;
  boardText(board: string, source: string, device: string | null): string;
  espReleaseLayout(board: string, merged: Uint8Array): EspReleaseLayout;
  verifyOta(pkg: Uint8Array, board: string, role: string, otaPubkey: Uint8Array): OtaInfo;
  checkForeign(board: string, image: Uint8Array, espTable?: Uint8Array): Verdict;
  otafixCheck(board: string, infoText: string, pinnedJson: string): OtafixPlan;
  otafixAfterCheck(infoText: string, pinnedJson: string): void;
  /** The GDFU rules; null with an em-web that does not have them. */
  gdfu: GdfuChecks | null;
}

export interface OpsDeps {
  em: OpsEm;
  /** The pinned OTA public key as bytes. */
  otaPubkey: Uint8Array;
  /** Passed to every seal/open (tests inject a synchronous KDF). */
  envelope: EnvelopeOptions;
  now(): Date;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function defaults(): OpsDeps {
  return {
    em: realEm,
    otaPubkey: hexToBytes(OTA_PUBKEY_HEX),
    envelope: {},
    now: () => new Date(),
  };
}

let current: OpsDeps | null = null;

export function opsDeps(): OpsDeps {
  current ??= defaults();
  return current;
}

/** Override parts of the dependencies; `null` restores the defaults. */
export function setOpsDeps(d: Partial<OpsDeps> | null): void {
  current = d === null ? null : { ...defaults(), ...d };
}
