# Bench harness (hardware in the loop)

This is a bench tool, not part of the site. It has its own `package.json` so that `serialport`
never enters the site's dependencies. Nothing under `src/` imports it.

It runs the flasher's own TypeScript (the ESP32-S3 and nRF52840 drivers in `src/drivers/`, the ops in
`src/ops/`, and the vendored em-web wasm) in Node, through Vite's SSR loader, against a real board
over a Web Serial shim. Chrome's port pickers cannot be automated, so this covers everything below
the Web Serial API.

```sh
cd tools/hil && npm ci            # once
EM_HIL_PASSPHRASE='at least 10 chars' \
node tools/hil/run.mjs <op> --port /dev/serial/by-id/usb-Espressif_..._<MAC>-if00 --board rak3112 [options]
```

Ops: `connect` (the site's read-only Connect), `identify`, `read --files bond,lfs [--out dir]`, `backup --out dir`,
`flash --image merged.bin [--keep-data]`, `restore --archive file.embackup [--mode data-only|full]
[--app keep|backup] [--clone]`, `erase [--files bond,lfs]`. `--yes <substring>` (repeatable) accepts
a confirm whose title contains it (`--yes '*'` accepts all); every prompt is logged with its answer,
and an unlisted prompt is declined. Use `--no-passphrase` for a plaintext backup.

## nRF52840

```sh
EM_HIL_PASSPHRASE='at least 10 chars' \
node tools/hil/run.mjs <op> --serial <USB serial> --board heltec-t1 \
  --maint <fw-nrf/out/<board>_maint-ota.zip> [options]
```

`--serial` replaces `--port`: the shim only ever sees `/dev/serial/by-id` entries whose serial is
this number (and whose sysfs serial agrees), so the app, bootloader and maint ports of that board
are offered in turn and no other board's port can be returned. Port permissions behave as in
Chrome: `getPorts()` lists only granted devices, a grant is per (vendor, product, serial), so the
app (2fe3:0006), bootloader and maint (2fe3:0008) each need one chooser. Each run starts with no
grants (a first visit); `--grants <file>` keeps them across runs (a returning user).
With a bootloader Board-ID em-web does not know, the confirm that asks for the typed word
`UNKNOWN` is declined whatever `--yes` says, and `read` of a data file is refused.
`--allow-unknown-bootloader` permits both: pass it only when you are sure which board is attached.
`read --files app` writes nothing and needs no flag.

`pickDrive` reads `INFO_UF2.TXT` and `CURRENT.UF2` from the board's drive, found in
`/dev/disk/by-id` by the same serial, checked to be FAT and mounted read-only with `udisksctl`
when nothing has mounted it. Nothing is written to it.

The driver takes the maint tool only as a manifest-verified image, so `--maint` (and, for `flash`,
`--image` as a DFU zip or UF2) is served as a bench release: a manifest signed with a key made for
the run, which the runner pins in its own Vite SSR loader in place of the site's keys
(`bench-release.mjs`; `src/` is untouched). `flash --local` hands `--image` over as a local file
instead (UF2 only, as in the site). Every chooser the user would see is logged as `PICKER` (port,
drive, save, open) and counted at the end.

### OTAFIX

`otafix --updater <update-otafix zip> --wipe <wipe zip> --lock <otafix.lock> (--image <app zip> |
--no-app) [--after restore|fresh] [--out dir]` runs the whole bootloader update. After the updater,
OTAFIX waits in Bluetooth DFU mode (no USB) until reset is double-pressed, which the bench cannot do:
`--stop-at-instruct Double-press` closes that instruction (printed in full), the op stops with
`E_OTAFIX_PAUSED`, and the runner reports `BENCH STOP` with exit 0. The node is then advertising
`<BOARD>_DFU`.

`otafix-finish` (same package flags, plus `--archive <.embackup>` for the data to put back) runs the
rest: the drive must already show the pinned bootloader; backup, wipe, blank check, data back, app.

With `--wait-press <seconds>` the run waits at that instruction for a person to double-press reset,
then goes on to the end.

For GDFU give the same ops a GDFU updater and `gdfu.lock`; the band comes from the file name.
`--reinstall` allows the version already installed. While the node waits it sends beacons on the
band's frequency (433.175, 864.1 or 915.0 MHz, 10 dBm), and nothing shows on USB.

`--bench-allow-same-version` (bench only) wraps this process's em so `otafixCheck` accepts an
installed bootloader equal to the pin (never a newer one), to re-run the update on a board that
already has it. The site's rule is unchanged.

## nRF54L15

```sh
EM_HIL_PASSPHRASE='at least 10 chars' \
node tools/hil/run.mjs <op> --probe <probe USB serial> --board xiao-nrf54l15 [options]
```

`--probe` replaces `--port`: `navigator.usb` (`usb.mjs`, on node-usb) lists and opens only the
CMSIS-DAP probe with this serial, so no other probe on the bench can be touched. `flash` takes the
Intel HEX (served as a bench release; `--backup-first` takes the session backup the op requires).
`backup-open --archive <file> --out <dir>` decrypts an `.embackup` with the site's code, for
comparing with `cargo xtask backup`. `ctrl-ap` only reads the CTRL-AP. The node's log is on the
probe's CDC port (`...CMSIS-DAP_<serial>-if02`); it can show a reset's boot lines several seconds
after the run ends.

## Files

- `shim.mjs`: `ShimPort` (Web Serial semantics: `open({baudRate})`, `readable`/`writable`,
  `setSignals`, `getInfo`, `close`; no `setBaudRate`) and `FakeSerial`, a `navigator.serial` whose
  `getPorts()`/`requestPort()` return only the by-id path given. It replaces the port object when
  the device node re-enumerates (disconnect on the old, connect for the new), as Chrome does.
  `BoardSerial` is the nRF52840 `navigator.serial` (one board by USB serial, Chrome-like grants).
- `usb.mjs`: `ProbeUsb`, the nRF54L15 `navigator.usb` (one probe by USB serial, Chrome-like
  grants; `EM_HIL_USBTRACE` keeps the last transfers' sizes and command bytes, no payload).
- `drive.mjs`: the bootloader drive reader behind `pickDrive`.
- `bench-release.mjs`: the bench-signed release for the maint tool and flash images.
- `userport.mjs`: the prompt answerer. `run.mjs`: the runner.
- `signals.py`: DTR/RTS coprocess (see caveats).

## Caveats

- The `serialport` native `set()` always issues a break ioctl, which this CDC-ACM device must not
  get. The shim therefore never calls it: DTR/RTS go through `signals.py` (TIOCMBIS/BIC on a second
  descriptor, needs `python3`). `setSignals({break})` throws. No binding patch is needed.
- Re-enumeration is detected by polling the device node (20 ms). A reset that returns with the same
  inode inside one poll would be missed.
- Needs access to the tty (group `dialout`; wrap in `sg dialout -c` if needed). Only one process
  may hold the port: stop monitors and `cargo xtask` first.
- Backups hold private keys. Keep outputs in a private directory and delete them afterwards.
