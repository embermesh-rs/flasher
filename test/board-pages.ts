// Invented boards no source file knows, with the page em-web would give them: everything the site
// shows about them must come from that page.
import type { BoardInfo, BoardPage, BootloaderHints, UsbFilter } from "../src/wasm/types";
import { V4R8 } from "./esp-boards";

const NRF_APP: UsbFilter[] = [
  { vid: 0x2fe3, pid: 0x0004 },
  { vid: 0x2fe3, pid: 0x0006 },
];

/** An nRF52840 board with one button that is not a reset button. */
export const NO_RESET_HINTS: BootloaderHints = {
  reset: null,
  enter: "Hold the Zed's button for 7 seconds (this is a guess)",
  restart: "Hold the Zed's button for 3 seconds",
  bleName: "ZED_DFU",
  drive: "ZEDBOOT",
  stockDrive: "ZEDSTOCK",
  unknownIdNote: "Zed's own bootloader has an ID nobody published.",
};

export const NRF_PAGE: BoardPage = {
  title: "Invented Zed Node",
  maker: "Invented",
  aliases: "zed zn1",
  check: null,
  antenna: null,
  connect: null,
  downloadMode: null,
  ports: {
    app: NRF_APP,
    bootloader: [
      { vid: 0x1234, pid: 0x0001 },
      { vid: 0x1234, pid: 0x0002 },
      { vid: 0x239a, pid: null },
    ],
    serialOnly: [{ vid: 0x1234, pid: 0x0002 }],
    maint: [{ vid: 0x2fe3, pid: 0x0008 }],
  },
  hints: NO_RESET_HINTS,
  otafixTested: true,
};

export const ESP_PAGE: BoardPage = {
  title: "Invented Esp Node",
  maker: "Invented",
  aliases: "",
  check: "Make sure this is the Invented Esp Node.",
  antenna: "Attach the invented antenna.",
  connect: "Turn the invented switch on.",
  downloadMode: "hold the invented button",
  screen: "The invented screen stays dark.",
  ports: {
    app: [{ vid: 0x303a, pid: 0x1001 }],
    bootloader: [{ vid: 0x303a, pid: 0x1001 }],
    serialOnly: [],
    maint: [],
  },
  hints: null,
  otafixTested: false,
};

export const NRF_BOARD: BoardInfo = {
  name: "invented-zed",
  alias: "zed",
  chip: "nRF52840",
  flashSize: 0x100000,
  app: { addr: 0x26000, len: 0xc7000 },
  data: [
    { addr: 0xed000, len: 0x2000 },
    { addr: 0xef000, len: 0x5000 },
  ],
  ext: null,
  backupFiles: [
    { name: "lfs.bin", space: "flash", addr: 0xef000, size: 0x5000 },
    { name: "bond.bin", space: "flash", addr: 0xed000, size: 0x2000 },
    { name: "app.bin", space: "flash", addr: 0x26000, size: 0xc7000 },
  ],
  status: "untested",
  page: NRF_PAGE,
};

export const ESP_BOARD: BoardInfo = {
  ...V4R8,
  name: "invented-esp",
  alias: "zesp",
  appMarker: "embermesh-zesp-",
  page: ESP_PAGE,
};
