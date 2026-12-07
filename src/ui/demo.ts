// DEMO DATA AND SIMULATED RUNS. Nothing here touches a device.
//
// This module stands in for src/catalog (boards, releases, roles) and src/ops (what a run does)
// until those exist. The wiring task replaces the imports of this file in app.ts and deletes it.
// Board and region numbers mirror the approved prototype.
import type { UserPort } from "../drivers/types";
import { UserCancelledError } from "./userport";
import { confirmCode } from "./rules";
import type { RunView } from "./run-log";
import type { RoleId, SavedBackup, TabId, UiBoard, UiRegion, UiState } from "./state";
import { TAB_NAMES } from "./state";

export const DEMO_NOTICE =
  "Demo data: no device is touched. The boards, releases and progress below are samples.";

export const DEMO_RELEASES: readonly string[] = ["v1.18.0.1-rc.2 (latest)", "v1.18.0.1-rc.1"];
export const DEMO_RELEASE_VERSION = "v1.18.0.1-rc.2";
export const DEMO_BUILD = "demo";
export const DEMO_DEFAULT_BOARD = "xiao_nrf52840";

const r = (name: string, start: number, end: number, kind: UiRegion["kind"]): UiRegion => ({
  name,
  start,
  end,
  kind,
});

const ESP_REGIONS: UiRegion[] = [
  r("Boot + table", 0, 0x9000, "sys"),
  r("nvs", 0x9000, 0xd000, "sys"),
  r("otadata", 0xd000, 0x10000, "sys"),
  r("ota_0 (app)", 0x10000, 0x1d6000, "app"),
  r("ota_1 (app)", 0x1e0000, 0x39c000, "app"),
  r("Bonds", 0x39c000, 0x3a0000, "data"),
  r("/lfs", 0x3a0000, 0x400000, "data"),
];
const NRF_EXT: UiRegion[] = [r("External QSPI: contacts, channels", 0, 0x200000, "data")];
const nrfRegions = (sd: number): UiRegion[] => [
  r("SoftDevice", 0, sd, "sys"),
  r("App", sd, 0xd0000, "app"),
  r("Bonds", 0xd0000, 0xd4000, "data"),
  r("/lfs", 0xd4000, 0xf4000, "data"),
  r("Bootloader", 0xf4000, 0x100000, "boot"),
];
const ALL5: RoleId[] = ["companion", "repeater", "room_server", "sensor", "kiss"];

const NRF_BASE = {
  chip: "nRF52840",
  status: "ok",
  via: "Web Serial, app CDC then bootloader CDC",
  idKind: "USB serial",
  tabs: ["install", "backup", "restore", "erase", "bootloader"],
  roles: ALL5,
  defaultRole: "companion",
} as const satisfies Partial<UiBoard>;

const xiaoS3: UiBoard = {
  id: "xiao_esp32s3",
  name: "Seeed XIAO ESP32-S3",
  maker: "Seeed",
  chip: "ESP32-S3",
  status: "ok",
  via: "Web Serial, USB-Serial-JTAG (303A:1001)",
  idKind: "MAC",
  deviceId: "3C:84:27:C1:9A:10",
  firmware: "EmberMesh v1.18.0.1-rc.1 repeater",
  bootloader: "ESP32-S3 ROM loader, espflash 2nd stage",
  flash: "8 MB",
  otafix: "na",
  regions: [...ESP_REGIONS, r("Unused", 0x400000, 0x800000, "free")],
  ext: null,
  tabs: ["install", "backup", "restore", "erase"],
  roles: ["companion", "repeater", "room_server", "sensor", "kiss", "observer"],
  defaultRole: "repeater",
  stem: "xiao_esp32s3",
};
const xiao52: UiBoard = {
  ...NRF_BASE,
  id: "xiao_nrf52840",
  name: "Seeed XIAO nRF52840",
  maker: "Seeed",
  deviceId: "9F2C41D07A3E55B1",
  firmware: "ZephCore 1.17.1 companion",
  bootloader: "OTAFIX 0.9.2 (Board-ID XIAO-nRF52840)",
  flash: "1 MB + 2 MB QSPI",
  otafix: "current",
  regions: nrfRegions(0x27000),
  ext: NRF_EXT,
  stem: "xiao_nrf52840",
};
const techo: UiBoard = {
  ...NRF_BASE,
  id: "lilygo_techo",
  name: "LilyGo T-Echo",
  maker: "LilyGo",
  deviceId: "E41B07C2259A8D60",
  firmware: "EmberMesh v1.18.0.1-rc.1 companion",
  bootloader: "Adafruit 0.6.1 (stock, no OTA fallback)",
  flash: "1 MB + 2 MB QSPI",
  otafix: "stock",
  regions: nrfRegions(0x26000),
  ext: NRF_EXT,
  stem: "lilygo_techo",
};
const xiao54: UiBoard = {
  id: "xiao_nrf54l15",
  name: "Seeed XIAO nRF54L15",
  maker: "Seeed",
  chip: "nRF54L15",
  status: "experimental",
  via: "WebUSB, on-board CMSIS-DAP probe (2886:0066)",
  idKind: "Probe serial",
  deviceId: "69C403A1",
  firmware: "EmberMesh v1.18.0.1-rc.1 repeater",
  bootloader: "None (SWD)",
  flash: "1.5 MB RRAM",
  otafix: "na",
  regions: [
    r("App", 0, 0x14a000, "app"),
    r("Bonds", 0x14a000, 0x14e000, "data"),
    r("/lfs", 0x14e000, 0x165000, "data"),
    r("Unused", 0x165000, 0x17d000, "free"),
  ],
  ext: null,
  tabs: ["install", "backup", "restore", "erase"],
  roles: ALL5,
  defaultRole: "repeater",
  stem: "xiao_nrf54l15",
};
const heltecT1: UiBoard = {
  ...techo,
  id: "heltec_t1",
  name: "Heltec Mesh Node T1",
  maker: "Heltec",
  deviceId: "5A0E93C1B7724F08",
  bootloader: "OTAFIX 0.9.2 (Board-ID Heltec T1)",
  otafix: "current",
  ext: null,
  flash: "1 MB",
  defaultRole: "repeater",
  firmware: "EmberMesh v1.18.0.1-rc.1 repeater",
  stem: "heltec_t1",
};
const rak3401: UiBoard = {
  ...techo,
  id: "rak3401",
  name: "RAK3401 + RAK13302 1 W",
  maker: "RAKwireless",
  deviceId: "C3D8A1F2077E4B95",
  firmware: "RAK factory app",
  ext: null,
  flash: "1 MB",
  roles: ["companion", "repeater"],
  defaultRole: "repeater",
  stem: "rak3401_1w",
};
const rak3112: UiBoard = {
  ...xiaoS3,
  id: "rak3112",
  name: "RAK3112 (WisBlock)",
  maker: "RAKwireless",
  status: "dev",
  deviceId: "48:27:E2:5D:10:9C",
  firmware: "Arduino MeshCore 1.11 repeater",
  flash: "16 MB",
  roles: ["repeater", "room_server", "sensor", "kiss", "observer"],
  regions: [...ESP_REGIONS, r("Unused", 0x400000, 0x1000000, "free")],
  stem: "rak3112",
};
const lr2021: UiBoard = {
  ...xiao54,
  id: "ablabs_lr2021",
  name: "ABLabs LR2021 + XIAO nRF54L15",
  maker: "ABLabs",
  status: "soon",
  deviceId: "E9B6E3EA",
  firmware: "Zephyr sample (blinky)",
  stem: "ablabs_lr2021",
};

export const DEMO_BOARDS: readonly UiBoard[] = [
  xiaoS3,
  xiao52,
  techo,
  xiao54,
  heltecT1,
  rak3401,
  rak3112,
  lr2021,
];

// ---------------------------------------------------------------------------------------------
// Simulated runs

type PlanStep = readonly [label: string, weight: number];

function plan(b: UiBoard, tab: TabId, s: UiState): PlanStep[] {
  const nrf = b.chip === "nRF52840";
  const esp = b.chip === "ESP32-S3";
  const role = s.role ?? b.defaultRole;
  const ext = b.ext !== null;
  const roleLabel = (s.blFw ?? role).replace("_", " ");
  const out: PlanStep[] = [];
  const add = (label: string, weight: number): void => {
    out.push([label, weight]);
  };
  switch (tab) {
    case "install":
      add("Check board identity", 4);
      if (!s.keep || b.firmware.startsWith("Zeph")) add("Safety backup (two reads, compared)", 10);
      if (nrf) {
        add("Reset to bootloader (1200-baud touch)", 4);
        add("Pick the bootloader port", 3);
        add(`Send ${role} over serial DFU`, 14);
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
        add(`Install EmberMesh ${roleLabel}`, 12);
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
  if (b.chip === "ESP32-S3") return b.flash === "16 MB" ? "16.0 MB" : "8.0 MB";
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
  state: UiState;
  ui: UserPort;
  view: RunView;
  signal: AbortSignal;
  /** Called once the user has agreed and the run really begins. */
  onBegin: () => void;
}
export type DemoOutcome =
  { status: "done"; backup: SavedBackup | null } | { status: "stopped" } | { status: "declined" };

/**
 * Ask whatever the real operation would ask first. The first call here must be made without any
 * await before it, so the dialog opens inside the click that started the run.
 */
async function preflight(run: DemoRun): Promise<boolean> {
  const { board, tab, state: s, ui } = run;
  if (tab === "install" && !s.keep) {
    return ui.confirm({
      title: "Start fresh?",
      body: `This erases the identity and contacts on ${board.name}. A backup from this session is taken first.`,
    });
  }
  if (tab === "restore" && s.bk !== null && !s.bk.same) {
    return ui.confirm({
      title: "Give two nodes the same identity?",
      body: `This backup came from node ${s.bk.from}, not ${board.deviceId}. Restoring it here clones that identity.`,
      typed: "clone",
    });
  }
  if (tab === "bootloader") {
    const ok = await ui.confirm({
      title: "Update the bootloader and wipe this node?",
      body: `Bonds, /lfs${board.ext !== null ? " and the external flash" : ""} are cleared after the bootloader goes in. The flasher takes a backup first.`,
      typed: confirmCode(board.deviceId),
    });
    if (!ok) return false;
    await ui.instruct({
      title: "Keep the node on USB power",
      body: "If power is lost while the bootloader is being written, the node needs an SWD probe to recover.",
      action: "USB power is connected",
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
    `${TAB_NAMES[tab]} · ${board.name}`,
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
  if (tab === "backup" || (tab === "bootloader" && s.blSave)) {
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
  const role = (s.role ?? board.defaultRole).replace("_", " ");
  const closing =
    tab === "bootloader" && s.blFw === "none"
      ? "ok: OTAFIX 0.9.2 installed, node wiped and waiting in its bootloader"
      : tab === "backup"
        ? "backup ok: both reads identical, file saved"
        : tab === "erase"
          ? "erase ok: node restarted with a new identity"
          : `ok: node restarted, running ${tab === "install" ? `EmberMesh ${DEMO_RELEASE_VERSION} ${role}` : "as expected"}`;
  view.log("info", closing);
  view.finish("done");
  return { status: "done", backup };
}
