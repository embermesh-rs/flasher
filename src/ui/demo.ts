// SIMULATED RUNS. Nothing here touches a device.
//
// Boards, regions and releases are the real catalog's (src/catalog). What is simulated is the
// device itself (its id, running firmware and bootloader) and what a run does. Loaded only by
// `?demo=1` (screenshots); it imports no driver and no operation, so it cannot reach a device.
import { PLAIN_BACKUP_WARNING } from "../backup/archive";
import type { UserPort } from "../drivers/types";
import { UserCancelledError } from "./userport";
import type { RunView } from "./run-log";
import type { FileCheck } from "./inspect-file";
import type { LocalFile, SavedBackup, TabId, UiBoard, UiState } from "./state";
import { TAB_NAMES } from "./state";

/** Boards whose simulated bootloader is the stock one (an OTAFIX update is suggested). */
const STOCK_BOOTLOADER: readonly string[] = ["lilygo-techo", "rak3401-1w"];

const DEMO_PIN = {
  name: "OTAFIX",
  version: "0.9.2",
  boardId: "simulated",
  softdevice: "simulated",
  upstreamUrl: "",
  upstreamSha256: "",
};

/** Stands in for a firmware file that the user chose, and for what its check says. */
export function sampleFirmware(b: UiBoard): { local: LocalFile; fileCheck: FileCheck } {
  const esp = b.chip === "ESP32-S3";
  const end = esp ? "merged.bin" : b.chip === "nRF52840" ? "v1.19.0.uf2" : "v1.19.0.hex";
  return {
    local: { name: `${b.id}_companion-${end}`, bytes: new Uint8Array(1) },
    fileCheck: {
      ok: true,
      kind: esp ? "full" : "app",
      namesBoard: false,
      text: `Right chip, and it fits the memory. The file doesn't say which board it is for: check its name. It is ${esp ? "a full image with its own bootloader" : "firmware only, with no bootloader"}.`,
    },
  };
}

/** The simulated node behind a board: what a driver would read once connected. */
export function withDemoDevice(b: UiBoard): UiBoard {
  if (b.chip === "ESP32-S3") {
    return {
      ...b,
      deviceId: "3C:84:27:C1:9A:10",
      firmware: "EmberMesh repeater",
      bootloader: "ESP32-S3 ROM loader, espflash 2nd stage",
      otafix: "na",
    };
  }
  const stock = STOCK_BOOTLOADER.includes(b.id);
  return {
    ...b,
    // Stands in when no release is loaded, so that the choice shows.
    otafixPin: b.otafixPin ?? (stock ? DEMO_PIN : null),
    // The demo simulates OTAFIX only.
    gdfu: null,
    deviceId: "9F2C41D07A3E55B1",
    firmware: "EmberMesh companion",
    bootloader: stock ? "Adafruit 0.6.1 (stock, no OTA fallback)" : "OTAFIX 0.9.2",
    otafix: b.chip === "nRF52840" ? (stock ? "stock" : "current") : "na",
  };
}

// ---------------------------------------------------------------------------------------------
// Simulated runs

type PlanStep = readonly [label: string, weight: number];

function plan(b: UiBoard, tab: TabId, s: UiState): PlanStep[] {
  const nrf = b.chip === "nRF52840";
  const esp = b.chip === "ESP32-S3";
  const role = s.role ?? b.defaultRole;
  const ext = b.ext !== null;
  const roleLabel = s.blFw === "local" ? (s.local?.name ?? "") : (s.blFw ?? role).replace("-", " ");
  const out: PlanStep[] = [];
  const add = (label: string, weight: number): void => {
    out.push([label, weight]);
  };
  switch (tab) {
    case "install":
      add("Check board identity", 4);
      if (s.backupFirst) {
        add("Read the node twice and compare", 14);
        add("Encrypt and save the backup file", 3);
      } else if (!s.keep || b.firmware.startsWith("Zeph"))
        add("Safety backup (two reads, compared)", 10);
      if (nrf) {
        add("Reset to bootloader (1200-baud touch)", 4);
        add("Pick the bootloader port", 3);
        add(`Send ${(s.src === "local" ? s.local?.name : null) ?? role} over serial DFU`, 14);
      } else if (esp) {
        add("Stop in ROM loader", 3);
        add("Write bootloader + partition table", 5);
        add("Reset otadata, write app to ota_0", 14);
      } else {
        add("Halt core over SWD", 3);
        add("Write app window, verify read-back", 14);
      }
      if (!s.keep) add("Erase bonds and /lfs", 4);
      add("Restart and read version", 4);
      break;
    case "backup":
      add("Check board identity", 4);
      if (nrf) add("Reset to bootloader, send maint tool", 8);
      add(`Read ${esp ? "8 MB flash" : "regions"} (pass 1)`, 12);
      add("Read again (pass 2) and compare", 12);
      if (nrf) add("Put the app back", 8);
      add(s.enc ? "Encrypt and save file" : "Save file", 3);
      break;
    case "restore":
      add("Verify backup file", 3);
      add("Check board identity", 3);
      add("Safety backup of the node as it is now", 14);
      if (nrf) add("Send maint tool", 6);
      add("Write changed sectors", 12);
      add("Read back and compare SHA-256", 8);
      add("Restart", 4);
      break;
    case "erase":
      add("Check board identity", 3);
      if (nrf) add("Send maint tool", 6);
      add("Erase selected regions", 8);
      add("Read back: all blank", 4);
      if (nrf) add("Put the app back", 8);
      add("Restart", 3);
      break;
    case "recover":
      add("Check board identity", 3);
      add("Verify backup file", 3);
      add("Erase the whole chip", 8);
      add("Write full.bin, changed sectors only", 14);
      add("Read back and compare SHA-256", 12);
      add("Restart", 4);
      break;
    case "bootloader":
      add("Check board identity and Board-ID", 3);
      add(`Back up app, bonds, /lfs${ext ? ", ext" : ""}`, 14);
      if (s.blSave) add("Encrypt and download the backup file", 3);
      add("Reset to bootloader", 4);
      add("Send OTAFIX updater over serial DFU", 8);
      add("Updater writes the bootloader and resets", 6);
      add("Check INFO_UF2.TXT reports OTAFIX 0.9.2", 3);
      add(`Full wipe: bonds, /lfs${ext ? ", external flash" : ""}`, 8);
      if (s.blFw === "none") {
        add("Erase the app area", 4);
        add("Leave the node in the bootloader (UF2 drive)", 3);
      } else {
        if (s.blAfter === "restore") add("Restore identity and contacts from the backup", 10);
        add(`Install ${s.blFw === "local" ? "" : "EmberMesh "}${roleLabel}`, 12);
        add("Restart and read version", 4);
      }
      break;
  }
  return out;
}

/** Not a hash of anything: a 64-hex stand-in so the backup box has something to show. */
function demoHash(seed: string): string {
  let h = 2166136261;
  let out = "";
  for (let i = 0; i < 64; i++) {
    h = Math.imul(h ^ (seed.charCodeAt(i % seed.length) + i), 16777619) >>> 0;
    out += (h & 15).toString(16);
  }
  return out;
}

export function demoBackupName(b: UiBoard): string {
  return `${b.id}-${b.deviceId.replace(/[^0-9A-Za-z]/g, "").slice(-6)}-2026-12-01.embackup`;
}

function demoBackupSize(b: UiBoard): string {
  if (b.chip === "ESP32-S3") return b.flash;
  return b.ext !== null ? "2.8 MB" : "0.8 MB";
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}

export interface DemoRun {
  board: UiBoard;
  tab: TabId;
  /** What the run panel is titled, when not after the tab. */
  title?: string;
  state: UiState;
  ui: UserPort;
  view: RunView;
  signal: AbortSignal;
  /** Called once the user has agreed and the run really begins. */
  onBegin: () => void;
  /** The release tag the install would use, if one is loaded. */
  release: string | null;
}
export type DemoOutcome =
  { status: "done"; backup: SavedBackup | null } | { status: "stopped" } | { status: "declined" };

/**
 * Ask whatever the real operation would ask first. The first call here must be made without any
 * await before it, so the dialog opens inside the click that started the run.
 */
async function preflight(run: DemoRun): Promise<boolean> {
  const { board, tab, state: s, ui } = run;
  if (tab === "install" && s.src === "local") {
    return ui.confirm({
      title: "Install firmware",
      body: `This will write ${s.local?.name ?? "the file"} to the ${board.name} you connected.${
        s.backupFirst ? " A full backup is saved first, as an encrypted file." : ""
      }\n\nNobody has checked this file.`,
    });
  }
  if (tab === "install" && !s.keep) {
    return ui.confirm({
      title: "Start fresh?",
      body: `This erases the identity and contacts on ${board.name}. A backup from this session is taken first.`,
    });
  }
  if (tab === "backup" && !s.enc) {
    return ui.confirm({
      title: "Save without a passphrase?",
      body: `${PLAIN_BACKUP_WARNING}\n\nThe file is named PLAINTEXT. Keep it somewhere private.`,
    });
  }
  if (tab === "restore" && s.bk !== null && !s.bk.same) {
    return ui.confirm({
      title: "Copy another node's identity",
      body: `This backup is from device ${s.bk.from}. Restoring it onto ${board.deviceId} makes two nodes with the same identity. Both will pretend to be the same node and may disrupt your mesh; run only one of them. You confirmed this when you ticked the box. Type CLONE to continue.`,
      typed: "CLONE",
    });
  }
  if (tab === "recover") {
    return ui.confirm({
      title: "Erase the whole chip?",
      body: "Everything on the chip is erased, then the backup is written. What is on the device now is not saved first. Type RECOVER to continue.",
      typed: "RECOVER",
    });
  }
  if (tab === "erase") {
    return ui.confirm({
      title: "Erase now?",
      body: "This permanently erases the node's identity, keys and contacts. Only a backup can bring them back, and the backup held in this tab is lost when you close it.",
      typed: "ERASE",
    });
  }
  if (tab === "bootloader") {
    const ok = await ui.confirm({
      title: "Update the bootloader and wipe this node?",
      body: `Bonds, /lfs${board.ext !== null ? " and the external flash" : ""} are cleared after the bootloader goes in. The flasher takes a backup first.`,
    });
    if (!ok) return false;
    return ui.confirm({
      title: "Keep it on USB power",
      body: `The bootloader is about to be replaced. Keep the ${board.name} plugged into USB and do not unplug it until this finishes: power lost while the bootloader is written needs an SWD probe to recover.`,
    });
  }
  return true;
}

/** Walk the plan with timers, reporting to the run view. Resolves; never throws on cancel. */
export async function runDemo(run: DemoRun): Promise<DemoOutcome> {
  try {
    if (!(await preflight(run))) return { status: "declined" };
  } catch (e) {
    if (e instanceof UserCancelledError) return { status: "declined" };
    throw e;
  }
  const { board, tab, state: s, view, signal } = run;
  const steps = plan(board, tab, s);
  run.onBegin();
  view.begin(
    run.title ?? `${TAB_NAMES[tab]} · ${board.name}`,
    steps.map((st) => st[0]),
  );
  view.log("info", `> ${tab} on ${board.name} (${board.idKind} ${board.deviceId})`);
  const total = steps.reduce((a, st) => a + st[1], 0);
  let done = 0;
  for (const [i, [label, weight]] of steps.entries()) {
    if (signal.aborted) {
      view.log("warn", "stopped before the next step; the node was not changed further");
      view.finish("stopped");
      return { status: "stopped" };
    }
    view.startStep(i);
    view.log("info", `  ${label} …`);
    const began = performance.now();
    await sleep(weight * 120, signal);
    done += weight;
    view.endStep(i, (performance.now() - began) / 1000);
    view.setProgress(done / total);
  }
  let backup: SavedBackup | null = null;
  if (
    tab === "backup" ||
    (tab === "install" && s.backupFirst) ||
    (tab === "bootloader" && s.blSave)
  ) {
    const name = demoBackupName(board);
    backup = {
      boardId: board.id,
      name,
      enc: s.enc,
      size: demoBackupSize(board),
      hash: demoHash(name + String(Date.now())),
      viaBootloader: tab === "bootloader",
    };
    view.log("info", `sha256 ${backup.hash}  ${name}`);
  }
  const role = (s.role ?? board.defaultRole).replace("-", " ");
  const closing =
    tab === "bootloader" && s.blFw === "none"
      ? "ok: OTAFIX 0.9.2 installed, node wiped and waiting in its bootloader"
      : tab === "backup"
        ? "backup ok: both reads identical, file saved"
        : tab === "erase"
          ? "erase ok: node restarted with a new identity"
          : `ok: node restarted, running ${tab === "install" && s.src === "local" ? (s.local?.name ?? "") : tab === "install" ? `EmberMesh ${run.release ?? "(no release)"} ${role}` : "as expected"}`;
  view.log("info", closing);
  view.finish("done");
  return { status: "done", backup };
}
