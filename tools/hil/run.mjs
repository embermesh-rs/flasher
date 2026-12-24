// Bench runner: runs the flasher's own drivers (ESP32-S3, nRF52840, nRF54L15) and ops (TypeScript,
// loaded through Vite's SSR loader) against one real board through the Web Serial / WebUSB shims.
//
//   node tools/hil/run.mjs <op> --port <by-id path> --board <em board> [options]       (ESP32-S3)
//   node tools/hil/run.mjs <op> --serial <USB serial> --board <em board> --maint <zip>  (nRF52840)
//   node tools/hil/run.mjs <op> --probe <probe USB serial> --board <em board> [options] (nRF54L15)
//
// ops:  connect | identify | read | backup | flash | restore | erase | reset | backup-open | ctrl-ap
//       otafix | otafix-check (nRF52840: the OTAFIX bootloader update, and its package dry run)
//       otafix-finish (nRF52840: the update from the wipe on, after the updater went on earlier)
//       The three otafix ops install GDFU instead when --lock is gdfu.lock.
// See tools/hil/README.md.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { BENCH_TAG, benchKey, benchPath, serveBenchRelease } from "./bench-release.mjs";
import { readBootDrive } from "./drive.mjs";
import { installBoardSerial, installFakeSerial, portSerial, usbOfTty } from "./shim.mjs";
import { installProbeUsb } from "./usb.mjs";
import { makeUserPort } from "./userport.mjs";

const FLASHER = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const OPS = [
  "connect",
  "identify",
  "read",
  "backup",
  "flash",
  "restore",
  "erase",
  "reset",
  "backup-open",
  "ctrl-ap",
  "otafix",
  "otafix-check",
  "otafix-finish",
];
const ROLE_IN_NAME = /_(companion|repeater|room_server|sensor|kiss|observer)(-ota)?\.(zip|uf2|hex)$/;

const { values: a, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: "string" }, // ESP32-S3: the by-id path
    serial: { type: "string" }, // nRF52840: the board's USB serial (only its ports and drive are used)
    probe: { type: "string" }, // nRF54L15: the USB serial of the board's CMSIS-DAP probe
    maint: { type: "string" }, // nRF52840: the maint DFU zip, served as a bench-signed release entry
    // nRF52840 flash: hand --image over as a local (unverified) file, not a bench release entry
    local: { type: "boolean", default: false },
    role: { type: "string" }, // nRF52840 flash: role of the bench release entry (default: from the name)
    grants: { type: "string" }, // nRF52840: JSON file of Chrome port grants kept across runs
    board: { type: "string" },
    // nRF52840: go on with a bootloader Board-ID em-web does not know (confirms that need the typed
    // word UNKNOWN, and reads of data files). The operator vouches for the board.
    "allow-unknown-bootloader": { type: "boolean", default: false },
    yes: { type: "string", multiple: true, default: [] },
    out: { type: "string" }, // backup: directory for the .embackup; read: dump directory
    archive: { type: "string" }, // restore: the .embackup
    image: { type: "string" }, // flash: local merged image (ESP32-S3), DFU zip or UF2 (nRF52840)
    "keep-data": { type: "boolean", default: false },
    mode: { type: "string", default: "data-only" }, // restore: data-only | full
    app: { type: "string", default: "keep" }, // restore full: backup | keep
    clone: { type: "boolean", default: false },
    files: { type: "string" }, // erase / read: comma list
    "no-passphrase": { type: "boolean", default: false },
    // identify/read/backup never reset the chip (esptool leaves it in the ROM loader); by default
    // the runner resets it afterwards so the node runs again. This flag leaves it as the op did.
    "no-reset": { type: "boolean", default: false },
    // flash: take (and discard) a backup into the session first, as the app requires for a local file
    "backup-first": { type: "boolean", default: false },
    // otafix / otafix-check (nRF52840): the updater DFU zip (otafix-pack output), the board's
    // wipe DFU zip, the lock that pins the updater (for the manifest's bootloader object), what
    // to do after the wipe, and (otafix-check) an INFO_UF2.TXT to run otafixCheck against.
    // --image is the app DFU zip to install last; --out saves the step-2 backup there.
    updater: { type: "string" },
    wipe: { type: "string" },
    lock: { type: "string" },
    after: { type: "string", default: "restore" },
    info: { type: "string" },
    "no-app": { type: "boolean", default: false },
    // Instructions (title substrings) the bench stops at: it cannot press a button. The op sees
    // the dialog closed. otafix: --stop-at-instruct "Double-press".
    "stop-at-instruct": { type: "string", multiple: true, default: [] },
    // otafix: at an instruction to press a button, wait up to this many seconds for a person to
    // press it (the board's USB port shows up).
    "wait-press": { type: "string" },
    // otafix with a GDFU lock: install the version already there again (to change the radio band).
    reinstall: { type: "boolean", default: false },
    // BENCH ONLY (otafix): accept an installed bootloader EQUAL to the pinned one, so the update
    // can be re-run on a board that already has it. The shipped rule (em-web otafixCheck: the
    // installed version must be lower) is untouched; only this process's injected em is wrapped.
    "bench-allow-same-version": { type: "boolean", default: false },
  },
});
const op = positionals[0];
const targets = [a.port, a.serial, a.probe].filter((x) => x !== undefined).length;
if (!OPS.includes(op) || !a.board || targets !== 1) {
  console.error(
    `usage: node tools/hil/run.mjs <${OPS.join("|")}> (--port <by-id path> | --serial <USB serial> | --probe <probe serial>) --board <name> [--allow-unknown-bootloader] [...]`,
  );
  process.exit(2);
}

const t0 = Date.now();
const stamp = () => `[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s]`;
const log = (line) => console.log(`${stamp()} ${line}`);

function passphrase() {
  if (a["no-passphrase"]) return null;
  const p = process.env.EM_HIL_PASSPHRASE;
  if (typeof p !== "string" || p.length < 10) {
    console.error("set EM_HIL_PASSPHRASE (at least 10 characters) or pass --no-passphrase");
    process.exit(2);
  }
  return p;
}
const sha = (b) => createHash("sha256").update(b).digest("hex");

const grants = a.grants && existsSync(a.grants) ? JSON.parse(readFileSync(a.grants, "utf8")) : [];
// nRF54L15: navigator.usb lists and opens only the probe with this serial (usb.mjs); no serial port.
const serial = a.probe
  ? installProbeUsb(a.probe, { log })
  : a.serial
    ? installBoardSerial(a.serial, { log, grants })
    : installFakeSerial(a.port);
// nRF52840 / nRF54L15: a one-run manifest key, pinned in this process's SSR loader only (bench-release.mjs).
const key = a.serial || a.probe ? benchKey(FLASHER) : null;
const server = await createServer({
  root: FLASHER,
  configFile: join(FLASHER, "vite.config.ts"),
  plugins: key ? [key.plugin] : [],
  logLevel: "error",
  appType: "custom",
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
let code = 0;
let driver = null;

/** EmberMesh's own USB vendor id: its app and the maintenance tool, never a bootloader. */
const EMBERMESH_VID = 0x2fe3;

/**
 * Whether the board with this serial shows its bootloader's port. The maintenance tool keeps the
 * same serial and can still be on USB after the bootloader update, so its port does not count.
 */
function bootloaderPortThere(usbSerial) {
  const dir = "/dev/serial/by-id";
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some((n) => {
    if (portSerial(n) !== usbSerial) return false;
    try {
      return usbOfTty(join(dir, n)).usbVendorId !== EMBERMESH_VID;
    } catch {
      return false; // the port went away while it was read
    }
  });
}

/** Wait for the bootloader's port of the board with this serial: a person pressed its button. */
async function waitForPort(usbSerial, seconds) {
  const until = Date.now() + seconds * 1000;
  log(`WAITING up to ${seconds} s for a person to press the button`);
  while (Date.now() < until) {
    if (bootloaderPortThere(usbSerial)) return;
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(`nobody pressed the button within ${seconds} s`);
}
let userPort = null;

/**
 * BENCH ONLY (--bench-allow-same-version): em with otafixCheck relaxed for an installed version
 * EQUAL to the pin (a newer one is still refused, and every other check is em-web's own: the
 * equal version is checked as 0.0.1, so the real rules run on the rest).
 */
function benchSameVersionEm(em, log) {
  const real = em.otafixCheck;
  return {
    ...em,
    otafixCheck(board, infoText, pinnedJson) {
      try {
        return real(board, infoText, pinnedJson);
      } catch (e) {
        if (e?.code !== "E_OTAFIX_NOT_NEWER") throw e;
        const pinned = JSON.parse(pinnedJson);
        // INFO_UF2.TXT's version reads "UF2 Bootloader <version>": compare its last word.
        const info = em.parseBootInfo(infoText);
        if (info.version.split(/\s+/).at(-1) !== pinned.version) throw e;
        log(`BENCH --bench-allow-same-version: installed ${info.version} equals the pin; allowing the update`);
        const plan = real(board, infoText.replace(pinned.version, "0.0.1"), pinnedJson);
        return { ...plan, from: info.version };
      }
    },
  };
}
try {
  const load = (p) => server.ssrLoadModule(p);
  const rawEm = await load("/vendor/em-web/em_web.js");
  rawEm.initSync({ module: readFileSync(join(FLASHER, "vendor/em-web/em_web_bg.wasm")) });
  const em = await load("/src/wasm/em.ts");
  em.loadBoardData(); // initEm() does it on the site
  const { Esp32s3 } = await load("/src/drivers/esp32s3.ts");
  const { Nrf52 } = await load("/src/drivers/nrf52/driver.ts");
  const { Nrf54 } = await load("/src/drivers/nrf54/driver.ts");
  const { openBackup } = await load("/src/ops/unproven.ts");
  const { releaseTools } = await load("/src/drivers/index.ts");
  const { readDfuZip } = await load("/src/drivers/nrf52/dfupkg.ts");
  const { newSession } = await load("/src/ops/session.ts");
  const ops = {
    backup: (await load("/src/ops/backup.ts")).backup,
    flash: (await load("/src/ops/flash.ts")).flash,
    restore: (await load("/src/ops/restore.ts")).restore,
    erase: (await load("/src/ops/erase.ts")).erase,
  };
  const { localImage, loadRelease } = await load("/src/catalog/manifest.ts");
  // Node has no Worker: run the same hash-wasm Argon2id (same parameters) on the main thread.
  const { setOpsDeps } = await load("/src/ops/deps.ts");
  const { argon2idRaw } = await load("/src/backup/kdf-core.ts");
  setOpsDeps({
    envelope: { kdf: argon2idRaw },
    ...(a["bench-allow-same-version"] ? { em: benchSameVersionEm(em, log) } : {}),
  });

  const board = em.boards().find((b) => b.name === a.board || b.alias === a.board);
  if (!board) {
    throw new Error(`unknown board ${a.board}; em-web has: ${em.boards().map((b) => b.name).join(", ")}`);
  }
  const nrf = board.chip === "nRF52840";
  const nrf54 = board.chip === "nRF54L15";
  if (board.chip !== "ESP32-S3" && !nrf && !nrf54) {
    throw new Error(`the bench harness does not drive ${board.chip}`);
  }
  if (nrf !== Boolean(a.serial) || nrf54 !== Boolean(a.probe)) {
    throw new Error("use --serial for nRF52840 boards, --probe for nRF54L15, --port for ESP32-S3");
  }

  // nRF52840: the maint tool (and the flash image, unless --local) as a bench-signed release, so
  // they take the site's path: loadRelease -> fetchVerified -> VerifiedImage. nRF54L15: the HEX
  // image the same way (kind nrf54-hex), unless --local.
  let release = null;
  let releaseImage = null;
  if (nrf || nrf54) {
    const files = [];
    const sdReq = (bytes) => readDfuZip(bytes).manifest.image.initPacket.softdeviceReq;
    if (a.maint) {
      const bytes = new Uint8Array(readFileSync(a.maint));
      files.push({
        path: benchPath(a.maint, true),
        bytes,
        kind: "maint-dfu",
        board: board.name,
        role: null,
        sdReq: sdReq(bytes),
        maintProtocol: 1,
      });
    }
    const otafixOp = op === "otafix" || op === "otafix-check" || op === "otafix-finish";
    if (otafixOp) {
      if (!nrf) throw new Error("otafix is for nRF52840 boards");
      if (!a.updater || !a.wipe || !a.lock) throw new Error(`${op} needs --updater, --wipe and --lock`);
      if (!a["no-app"] && !a.image) throw new Error(`${op} needs --image <app DFU zip> or --no-app`);
      // The manifest's bootloader object from the lock entry of this board, as release-manifest.py
      // writes it.
      const lock = JSON.parse(readFileSync(a.lock, "utf8"));
      const gdfu = lock.name === "GDFU";
      // A board can have several entries (XIAO and XIAO Sense, and GDFU's bands): the package's
      // file name says which.
      const pin = lock.entries.find(
        (e) =>
          e.board === board.name &&
          basename(a.updater).startsWith(`${e.file}${gdfu ? `_${e.band}` : ""}_update-`),
      );
      if (pin === undefined) {
        throw new Error(`${a.lock} has no entry of ${board.name} for ${basename(a.updater)}`);
      }
      const up = new Uint8Array(readFileSync(a.updater));
      files.push({
        path: benchPath(a.updater, true),
        bytes: up,
        kind: gdfu ? "gdfu-dfu" : "otafix-dfu",
        board: board.name,
        role: null,
        sdReq: sdReq(up),
        bootloader: {
          name: lock.name,
          version: lock.version,
          boardId: pin.board_id,
          softdevice: pin.softdevice,
          upstreamUrl: pin.url,
          upstreamSha256: pin.sha256,
          replacesBoardIds: pin.replaces_board_ids,
          ...(gdfu ? { band: pin.band } : {}),
        },
      });
      const wb = new Uint8Array(readFileSync(a.wipe));
      files.push({
        path: benchPath(a.wipe, true),
        bytes: wb,
        kind: "wipe-dfu",
        board: board.name,
        role: null,
        sdReq: sdReq(wb),
      });
    }
    const imageOp = op === "flash" || (otafixOp && !a["no-app"]);
    const imagePath = imageOp && a.image && !a.local ? benchPath(a.image, false) : null;
    if (imagePath !== null) {
      const bytes = new Uint8Array(readFileSync(a.image));
      const zip = a.image.endsWith(".zip");
      if (nrf54 && !a.image.endsWith(".hex")) throw new Error("nRF54L15 flash takes an Intel HEX image");
      files.push({
        path: imagePath,
        bytes,
        kind: nrf54 ? "nrf54-hex" : zip ? "nrf-dfu" : "nrf-uf2",
        board: board.name,
        role: a.role ?? ROLE_IN_NAME.exec(a.image)?.[1] ?? null,
        ...(zip ? { sdReq: sdReq(bytes) } : {}),
      });
    }
    serveBenchRelease(key, files);
    release = await loadRelease(BENCH_TAG);
    log(
      `bench release: ${release.manifest.files.map((f) => `${f.path} (${f.kind}, sha256 ${f.sha256.slice(0, 12)})`).join(", ") || "empty"}`,
    );
    if (imagePath !== null) {
      const entry = release.manifest.files.find((f) => f.path === imagePath);
      releaseImage = await release.fetchVerified(entry);
    }
  }

  const user = (userPort = makeUserPort({
    yes: a.yes,
    log,
    serial,
    usb: nrf54 ? serial : null,
    drive: nrf ? () => readBootDrive(a.serial, log) : null,
    stopAt: a["stop-at-instruct"],
    allowUnknownBootloader: a["allow-unknown-bootloader"],
    waitPress: a["wait-press"] === undefined ? null : () => waitForPort(a.serial, Number(a["wait-press"])),
  }));
  const ctrl = new AbortController();
  process.on("SIGINT", () => ctrl.abort());
  // Last printed percentage and last count per step name. A step name comes back in a later
  // stage (a second DFU in one run reports "Sending firmware" again from the start), so a count
  // that goes back, or a new total, starts the step afresh.
  const lastPct = new Map();
  const ctx = {
    signal: ctrl.signal,
    ui: user,
    log: (level, text) => log(`${level.toUpperCase()} ${text}`),
    progress: ({ step, done, total }) => {
      const prev = lastPct.get(step);
      const fresh = prev === undefined || done < prev.done || total !== prev.total;
      const pct = total === 0 ? 100 : Math.floor((done * 100) / total);
      if (fresh || pct >= prev.pct + 10 || (done === total && prev.done !== total)) {
        lastPct.set(step, { pct, done, total });
        log(`progress ${step} ${pct}%`);
      } else {
        lastPct.set(step, { ...prev, done });
      }
    },
    endStep: () => {
      lastPct.clear();
    },
  };
  driver = nrf
    ? new Nrf52(board, em, releaseTools(() => release), {})
    : nrf54
      ? new Nrf54(board, {})
      : new Esp32s3(board, em, {});
  const session = newSession();
  log(
    `op=${op} board=${board.name} ${nrf ? `serial=${a.serial}` : nrf54 ? `probe=${a.probe}` : `port=${a.port}`}`,
  );

  const fileList = (def) =>
    (a.files ?? def).split(",").map((f) => (f.endsWith(".bin") ? f : `${f}.bin`));

  if (op === "backup-open") {
    // Decrypt and check an .embackup with the site's own code (openBackup: parse, envelope, board
    // check) and write its files out, for comparing with a CLI backup. Nothing is opened on the device.
    if (!a.archive || !a.out) throw new Error("backup-open needs --archive <.embackup> --out <dir>");
    const parsed = await openBackup(driver, new Uint8Array(readFileSync(a.archive)), passphrase(), ctx);
    mkdirSync(a.out, { recursive: true, mode: 0o700 });
    log(`backup meta: board=${parsed.meta.board} device=${parsed.meta.device ?? "none"} unencrypted=${parsed.unencrypted}`);
    for (const [name, bytes] of parsed.files) {
      writeFileSync(join(a.out, name), bytes, { mode: 0o600 });
      log(`  ${name}: ${bytes.length} bytes sha256=${sha(bytes)}`);
      bytes.fill(0);
    }
  } else if (op === "ctrl-ap") {
    // Read-only look at the nRF54L CTRL-AP (AP2) and AP0's CSW, through the driver's own transport
    // and SWD layer. Only reads; registers 0x020 and up (the mailbox) are not touched.
    if (!nrf54) throw new Error("ctrl-ap is for nRF54L15 boards");
    const { DapUsbTransport, XIAO_NRF54_PROBE } = await load("/src/drivers/nrf54/usb.ts");
    const { Swd, dapjsFactory, AP_CSW, AP_IDR, MEM_AP } = await load("/src/drivers/nrf54/swd.ts");
    const dev = await user.pickUsbDevice({ purpose: "ctrl-ap read", filters: [XIAO_NRF54_PROBE] });
    const t = new DapUsbTransport(dev);
    await t.open();
    try {
      const dap = await dapjsFactory(t);
      await dap.connect();
      const swd = new Swd(dap, t.packetSize);
      const dpidr = await swd.powerUp();
      const h = (n) => `0x${(n >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;
      log(`DP IDR ${h(dpidr)}`);
      const csw = await swd.readAp(MEM_AP, AP_CSW);
      log(`AP0 CSW ${h(csw)} DeviceEn=${(csw >> 6) & 1} (0 = locked)`);
      const names = { 0x000: "RESET", 0x004: "ERASEALL", 0x008: "ERASEALLSTATUS", 0x00c: "-", 0x010: "APPROTECT.DISABLE?", 0x014: "SECUREAPPROTECT.DISABLE?", 0x018: "ERASEPROTECT.STATUS (driver)", 0x01c: "ERASEPROTECT.DISABLE?", [AP_IDR]: "IDR" };
      for (const [off, name] of Object.entries(names)) {
        log(`CTRL-AP +0x${Number(off).toString(16).padStart(3, "0")} ${name}: ${h(await swd.readAp(2, Number(off)))}`);
      }
      await swd.disconnect().catch(() => undefined);
    } finally {
      await t.close();
    }
  } else if (op === "connect") {
    // The site's Connect button: read-only, leaves the node running its app.
    const id = await driver.connect?.(ctx);
    if (!id) throw new Error("this driver has no light connect");
    log(`identity: board=${id.board} firmware=${id.firmware} source=${id.source}`);
    for (const f of id.facts) log(`  ${f.label}: ${f.value}`);
    log(`version: ${JSON.stringify(id.version ?? null)}`);
  } else if (op === "identify") {
    const id = await driver.identify(ctx);
    log(`identity: board=${id.board} device=${id.deviceId} firmware=${id.firmware} source=${id.source}`);
    for (const f of id.facts) log(`  ${f.label}: ${f.value}`);
  } else if (op === "read") {
    const wanted = fileList("bond.bin,lfs.bin");
    if (nrf || nrf54) {
      const { unknownBootloader } = await driver.identify(ctx);
      // A data file is read by the maint tool, sent with no confirm, so nobody would vouch for an
      // unknown board. app.bin comes from the drive identify read: nothing is written for it.
      const needsMaint = wanted.some((f) => f !== "app.bin");
      if (unknownBootloader !== undefined && needsMaint && !a["allow-unknown-bootloader"]) {
        throw new Error(
          `read refused: em-web does not know the bootloader's Board-ID "${unknownBootloader}" (--allow-unknown-bootloader to go on)`,
        );
      }
    }
    const files = await driver.read(wanted, ctx);
    for (const [name, bytes] of files) {
      const blank = bytes.every((x) => x === 0xff);
      log(`read ${name}: ${bytes.length} bytes sha256=${sha(bytes)} allFF=${blank}`);
      if (a.out) {
        mkdirSync(a.out, { recursive: true, mode: 0o700 });
        writeFileSync(join(a.out, name), bytes, { mode: 0o600 });
      }
    }
  } else if (op === "backup") {
    if (!a.out) throw new Error("backup needs --out <dir>");
    mkdirSync(a.out, { recursive: true, mode: 0o700 });
    const b = await ops.backup(
      driver,
      {
        passphrase: passphrase(),
        save: async (name, bytes) => {
          const p = join(a.out, basename(name));
          log(`PICKER save "${basename(name)}" (showSaveFilePicker)`);
          user.prompts.push({ kind: "save", title: basename(name), answer: true });
          writeFileSync(p, bytes, { mode: 0o600 });
          log(`saved ${p} (${bytes.length} bytes)`);
        },
      },
      session,
      ctx,
    );
    log(`backup ok: device=${b.deviceId} files=${[...b.files.keys()].join(",")}`);
  } else if (op === "flash") {
    if (!a.image) throw new Error("flash needs --image <file>");
    const bytes = new Uint8Array(readFileSync(a.image));
    if (releaseImage === null) {
      log(`PICKER open "${basename(a.image)}" (file chooser for a local image)`);
      user.prompts.push({ kind: "open", title: basename(a.image), answer: true });
    }
    if (a["backup-first"]) {
      // The session backup the flash op demands for an unverified image; not written anywhere.
      const b = await ops.backup(
        driver,
        { passphrase: passphrase(), save: async (name, buf) => log(`session backup sealed: ${name} (${buf.length} bytes, discarded)`) },
        session,
        ctx,
      );
      log(`session backup held: device=${b.deviceId}`);
    }
    await ops.flash(
      driver,
      {
        image: releaseImage ?? localImage(basename(a.image), bytes, true),
        role: null,
        keepData: a["keep-data"],
      },
      session,
      ctx,
    );
    log("flash ok");
  } else if (op === "restore") {
    if (!a.archive) throw new Error("restore needs --archive <.embackup>");
    log(`PICKER open "${basename(a.archive)}" (showOpenFilePicker)`);
    user.prompts.push({ kind: "open", title: basename(a.archive), answer: true });
    await ops.restore(
      driver,
      {
        archive: new Uint8Array(readFileSync(a.archive)),
        passphrase: passphrase(),
        mode: a.mode,
        app: a.app,
        cloneIdentity: a.clone,
      },
      session,
      ctx,
    );
    log("restore ok");
  } else if (op === "otafix-check" || op === "otafix" || op === "otafix-finish") {
    const verified = async (path) =>
      release.fetchVerified(release.manifest.files.find((f) => f.path === path));
    const updaterImg = await verified(benchPath(a.updater, true));
    const wipeImg = await verified(benchPath(a.wipe, true));
    if (!["restore", "fresh"].includes(a.after)) throw new Error("--after is restore or fresh");
    if (op === "otafix-finish") {
      // Steps from the wipe on (ops/otafix.ts otafixFinish): the drive must show the pinned
      // bootloader already. The data goes back from --archive (a backup of this node), else from
      // the backup the op takes first.
      const { otafixFinish } = await load("/src/ops/otafix.ts");
      if (a.archive) {
        log(`PICKER open "${basename(a.archive)}" (showOpenFilePicker)`);
        user.prompts.push({ kind: "open", title: basename(a.archive), answer: true });
      }
      if (a.after === "fresh" && !a.out && !a.archive) {
        throw new Error("--after fresh needs --out or --archive (the backup must be saved)");
      }
      if (a.out) mkdirSync(a.out, { recursive: true, mode: 0o700 });
      await otafixFinish(
        driver,
        {
          updater: updaterImg,
          after: a.after,
          install: a["no-app"] ? null : releaseImage,
          wipe: wipeImg,
          ...(a.archive
            ? { archive: { bytes: new Uint8Array(readFileSync(a.archive)), passphrase: passphrase() } }
            : {}),
          ...(a.out
            ? {
                passphrase: passphrase(),
                save: async (name, bytes) => {
                  const p = join(a.out, basename(name));
                  log(`PICKER save "${basename(name)}" (showSaveFilePicker)`);
                  user.prompts.push({ kind: "save", title: basename(name), answer: true });
                  writeFileSync(p, bytes, { mode: 0o600 });
                  log(`saved ${p} (${bytes.length} bytes)`);
                },
              }
            : {}),
        },
        session,
        ctx,
      );
      log("otafix-finish ok");
    } else if (op === "otafix-check") {
      // Dry run, no device: the package checks the op and the driver make before a write.
      const { nrfZip } = await load("/src/ops/flash.ts");
      const { startPayload, eraseWaitMs } = await load("/src/drivers/nrf52/dfu.ts");
      const { parseInitPacket } = await load("/src/drivers/nrf52/dfupkg.ts");
      const { otafixVerdict, otafixNotApplied } = await load("/src/ops/otafix-rules.ts");
      const { gdfuVerdict, gdfuNotApplied } = await load("/src/ops/gdfu-rules.ts");
      const pinned = updaterImg.entry.bootloader;
      const gdfu = updaterImg.entry.kind === "gdfu-dfu";
      log(`bootloader object: ${JSON.stringify(pinned)}`);
      for (const [img, label] of [
        [updaterImg, "bootloader"],
        [wipeImg, "wipe"],
        ...(releaseImage ? [[releaseImage, "app"]] : []),
      ]) {
        const z = nrfZip(img, label);
        const init = parseInitPacket(z.dat);
        log(
          `nrfZip ${label}: ${img.entry.path} ok, bin ${z.bin.length} bytes, deviceType 0x${init.deviceType.toString(16)} deviceRev ${init.deviceRev} sdReq [${init.sdReq.map((x) => `0x${x.toString(16)}`).join(",")}]`,
        );
        if (label === "app" && z.bin.length > board.app.len) throw new Error("app does not fit the app area");
        const kind = label === "bootloader" ? "bootloader" : "application";
        const sp = startPayload(kind, z.bin.length);
        log(`  START (${kind}): ${Buffer.from(sp).toString("hex")} erase wait ${eraseWaitMs(z.bin.length).toFixed(0)} ms`);
        z.bin.fill(0);
      }
      if (a.info) {
        const text = readFileSync(a.info, "utf8");
        const v = gdfu
          ? gdfuVerdict(board.name, text, pinned, a.reinstall)
          : otafixVerdict(board.name, text, pinned);
        log(`${gdfu ? "gdfuCheck" : "otafixCheck"}(${a.info}): ${v.ok ? `ok ${JSON.stringify(v.plan)}` : `refused ${v.code}: ${v.why}`}`);
        const not = (gdfu ? gdfuNotApplied : otafixNotApplied)(text, pinned);
        log(`after-check on the same text: ${not ?? "applied"}`);
      }
    } else {
      const { otafixUpdate } = await load("/src/ops/otafix.ts");
      if (a.after === "fresh" && !a.out) throw new Error("--after fresh needs --out (the backup must be saved)");
      if (a.out) mkdirSync(a.out, { recursive: true, mode: 0o700 });
      await otafixUpdate(
        driver,
        {
          updater: updaterImg,
          after: a.after,
          install: a["no-app"] ? null : releaseImage,
          wipe: wipeImg,
          // The op itself is the person's choice of OTAFIX (or, with a GDFU lock, of GDFU).
          replaceGdfu: true,
          reinstall: a.reinstall,
          ...(a.out
            ? {
                passphrase: passphrase(),
                save: async (name, bytes) => {
                  const p = join(a.out, basename(name));
                  log(`PICKER save "${basename(name)}" (showSaveFilePicker)`);
                  user.prompts.push({ kind: "save", title: basename(name), answer: true });
                  writeFileSync(p, bytes, { mode: 0o600 });
                  log(`saved ${p} (${bytes.length} bytes)`);
                },
              }
            : {}),
        },
        session,
        ctx,
      );
      log("otafix ok");
    }
  } else if (op === "erase") {
    await ops.erase(driver, { files: fileList("bond.bin,lfs.bin") }, session, ctx);
    log("erase ok");
  }
  // ESP32-S3: identify/read/backup leave the chip in the ROM loader. nRF52840: backup, flash,
  // restore and erase put the app back themselves; after identify/read the driver's reset does
  // (or asks for a reset button press when nothing was written).
  // nRF54L15: identify does not halt the core and close() lets go of a read's halt, so nothing.
  const resetAfter = nrf54 ? [] : nrf ? ["identify", "read"] : ["identify", "read", "backup"];
  if (op === "reset" || (resetAfter.includes(op) && !a["no-reset"])) {
    if ((nrf || nrf54) && op === "reset") await driver.identify(ctx);
    await driver.reset(ctx);
    log("reset: done");
  }
  const pickers = user.prompts.filter((p) => ["pickPort", "pickUsbDevice", "pickDrive", "save", "open"].includes(p.kind));
  log(`pickers: ${pickers.length} [${pickers.map((p) => p.kind).join(", ")}]`);
  log(`prompts: ${user.prompts.length} [${user.prompts.map((p) => p.kind).join(", ")}]`);
  log(
    `enumeration events: ${serial.events.map((e) => (e.usb ? `${e.event}:${e.usb}` : e.event)).join(", ") || "none"}`,
  );
} catch (e) {
  code = 1;
  const err = e instanceof Error ? e : new Error(String(e));
  log(`FAILED ${err.name}${err.code ? ` [${err.code}]` : ""}: ${err.message}`);
  if (userPort?.stoppedAt && err.code === "E_OTAFIX_PAUSED") {
    // The run stopped where it was told to (the bench cannot press reset): that is the result.
    log(`BENCH STOP: the run reached the instruction "${userPort.stoppedAt}" and stopped as asked.`);
    code = 0;
  }
  if (err.state) log(`device state: ${err.state}`);
  if (err.cause) log(`cause: ${err.cause instanceof Error ? err.cause.message : String(err.cause)}`);
  if (process.env.EM_HIL_STACK) {
    // The whole cause chain: the root error is usually several wrappers down.
    for (let c = err, depth = 0; c instanceof Error && depth < 8; c = c.cause, depth++) {
      console.error(`${depth === 0 ? "" : "caused by: "}${c.stack}`);
    }
  }
} finally {
  try {
    await driver?.close();
  } catch (e) {
    log(`close failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (code !== 0 && serial.trace?.length) {
    log(`last USB transfers (EM_HIL_USBTRACE):\n  ${serial.trace.join("\n  ")}`);
  }
  serial.dispose();
  if (a.grants && serial.grants) {
    writeFileSync(a.grants, JSON.stringify([...serial.grants]), { mode: 0o600 });
  }
  await server.close();
}
process.exit(code);
