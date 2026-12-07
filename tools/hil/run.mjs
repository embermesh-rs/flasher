// Bench runner: runs the flasher's own drivers (ESP32-S3, nRF52840) and ops (TypeScript, loaded
// through Vite's SSR loader) against one real board through the Web Serial shim.
//
//   node tools/hil/run.mjs <op> --port <by-id path> --board <em board> [options]       (ESP32-S3)
//   node tools/hil/run.mjs <op> --serial <USB serial> --board <em board> --maint <zip>  (nRF52840)
//
// ops:  identify | read | backup | flash | restore | erase | reset
// See tools/hil/README.md.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { BENCH_TAG, benchKey, benchPath, serveBenchRelease } from "./bench-release.mjs";
import { readBootDrive } from "./drive.mjs";
import { installBoardSerial, installFakeSerial } from "./shim.mjs";
import { makeUserPort } from "./userport.mjs";

const FLASHER = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const OPS = ["identify", "read", "backup", "flash", "restore", "erase", "reset"];
const ROLE_IN_NAME = /_(companion|repeater|room_server|sensor|kiss|observer)(-ota)?\.(zip|uf2)$/;

const { values: a, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: "string" }, // ESP32-S3: the by-id path
    serial: { type: "string" }, // nRF52840: the board's USB serial (only its ports and drive are used)
    maint: { type: "string" }, // nRF52840: the maint DFU zip, served as a bench-signed release entry
    // nRF52840 flash: hand --image over as a local (unverified) file, not a bench release entry
    local: { type: "boolean", default: false },
    role: { type: "string" }, // nRF52840 flash: role of the bench release entry (default: from the name)
    grants: { type: "string" }, // nRF52840: JSON file of Chrome port grants kept across runs
    board: { type: "string" },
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
  },
});
const op = positionals[0];
if (!OPS.includes(op) || !a.board || !(a.port || a.serial) || (a.port && a.serial)) {
  console.error(
    `usage: node tools/hil/run.mjs <${OPS.join("|")}> (--port <by-id path> | --serial <USB serial>) --board <name> [...]`,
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
const serial = a.serial ? installBoardSerial(a.serial, { log, grants }) : installFakeSerial(a.port);
// nRF52840: a one-run manifest key, pinned in this process's SSR loader only (bench-release.mjs).
const key = a.serial ? benchKey(FLASHER) : null;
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
try {
  const load = (p) => server.ssrLoadModule(p);
  const rawEm = await load("/vendor/em-web/em_web.js");
  rawEm.initSync({ module: readFileSync(join(FLASHER, "vendor/em-web/em_web_bg.wasm")) });
  const em = await load("/src/wasm/em.ts");
  const { Esp32s3 } = await load("/src/drivers/esp32s3.ts");
  const { Nrf52 } = await load("/src/drivers/nrf52/driver.ts");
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
  setOpsDeps({ envelope: { kdf: argon2idRaw } });

  const board = em.boards().find((b) => b.name === a.board || b.alias === a.board);
  if (!board) {
    throw new Error(`unknown board ${a.board}; em-web has: ${em.boards().map((b) => b.name).join(", ")}`);
  }
  const nrf = board.chip === "nRF52840";
  if (board.chip !== "ESP32-S3" && !nrf) throw new Error(`the bench harness does not drive ${board.chip}`);
  if (nrf !== Boolean(a.serial)) throw new Error("use --serial for nRF52840 boards, --port for ESP32-S3");

  // nRF52840: the maint tool (and the flash image, unless --local) as a bench-signed release, so
  // they take the site's path: loadRelease -> fetchVerified -> VerifiedImage.
  let release = null;
  let releaseImage = null;
  if (nrf) {
    const files = [];
    const sdReq = (bytes) => readDfuZip(bytes).manifest.application.initPacket.softdeviceReq;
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
    const imagePath = op === "flash" && a.image && !a.local ? benchPath(a.image, false) : null;
    if (imagePath !== null) {
      const bytes = new Uint8Array(readFileSync(a.image));
      const zip = a.image.endsWith(".zip");
      files.push({
        path: imagePath,
        bytes,
        kind: zip ? "nrf-dfu" : "nrf-uf2",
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

  const user = makeUserPort({
    yes: a.yes,
    log,
    serial,
    drive: nrf ? () => readBootDrive(a.serial, log) : null,
  });
  const ctrl = new AbortController();
  process.on("SIGINT", () => ctrl.abort());
  const lastPct = new Map();
  const ctx = {
    signal: ctrl.signal,
    ui: user,
    log: (level, text) => log(`${level.toUpperCase()} ${text}`),
    progress: ({ step, done, total }) => {
      const pct = total === 0 ? 100 : Math.floor((done * 100) / total);
      if (pct >= (lastPct.get(step) ?? -10) + 10 || done === total) {
        lastPct.set(step, pct);
        log(`progress ${step} ${pct}%`);
      }
    },
  };
  driver = nrf ? new Nrf52(board, em, releaseTools(() => release), {}) : new Esp32s3(board, em, {});
  const session = newSession();
  log(`op=${op} board=${board.name} ${nrf ? `serial=${a.serial}` : `port=${a.port}`}`);

  const fileList = (def) =>
    (a.files ?? def).split(",").map((f) => (f.endsWith(".bin") ? f : `${f}.bin`));

  if (op === "identify") {
    const id = await driver.identify(ctx);
    log(`identity: board=${id.board} device=${id.deviceId} firmware=${id.firmware} source=${id.source}`);
    for (const f of id.facts) log(`  ${f.label}: ${f.value}`);
  } else if (op === "read") {
    if (nrf) await driver.identify(ctx);
    const files = await driver.read(fileList("bond.bin,lfs.bin"), ctx);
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
  } else if (op === "erase") {
    await ops.erase(driver, { files: fileList("bond.bin,lfs.bin") }, session, ctx);
    log("erase ok");
  }
  // ESP32-S3: identify/read/backup leave the chip in the ROM loader. nRF52840: backup, flash,
  // restore and erase put the app back themselves; after identify/read the driver's reset does
  // (or asks for a reset button press when nothing was written).
  const resetAfter = nrf ? ["identify", "read"] : ["identify", "read", "backup"];
  if (op === "reset" || (resetAfter.includes(op) && !a["no-reset"])) {
    if (nrf && op === "reset") await driver.identify(ctx);
    await driver.reset(ctx);
    log("reset: done");
  }
  const pickers = user.prompts.filter((p) => ["pickPort", "pickDrive", "save", "open"].includes(p.kind));
  log(`pickers: ${pickers.length} [${pickers.map((p) => p.kind).join(", ")}]`);
  log(`prompts: ${user.prompts.length} [${user.prompts.map((p) => p.kind).join(", ")}]`);
  log(
    `enumeration events: ${serial.events.map((e) => (e.usb ? `${e.event}:${e.usb}` : e.event)).join(", ") || "none"}`,
  );
} catch (e) {
  code = 1;
  const err = e instanceof Error ? e : new Error(String(e));
  log(`FAILED ${err.name}${err.code ? ` [${err.code}]` : ""}: ${err.message}`);
  if (err.state) log(`device state: ${err.state}`);
  if (err.cause) log(`cause: ${err.cause instanceof Error ? err.cause.message : String(err.cause)}`);
  if (process.env.EM_HIL_STACK) console.error(err.stack);
} finally {
  try {
    await driver?.close();
  } catch (e) {
    log(`close failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  serial.dispose();
  if (a.grants && serial.grants) {
    writeFileSync(a.grants, JSON.stringify([...serial.grants]), { mode: 0o600 });
  }
  await server.close();
}
process.exit(code);
