# Bench harness (hardware in the loop)

This is a bench tool, not part of the site. It has its own `package.json` so that `serialport`
never enters the site's dependencies. Nothing under `src/` imports it.

It runs the flasher's own TypeScript (the ESP32-S3 driver `src/drivers/esp32s3.ts`, the ops in
`src/ops/`, and the vendored em-web wasm) in Node, through Vite's SSR loader, against a real board
over a Web Serial shim. Chrome's port pickers cannot be automated, so this covers everything below
the Web Serial API.

```sh
cd tools/hil && npm ci            # once
EM_HIL_PASSPHRASE='at least 10 chars' \
node tools/hil/run.mjs <op> --port /dev/serial/by-id/usb-Espressif_..._<MAC>-if00 --board rak3112 [options]
```

Ops: `identify`, `read --files bond,lfs [--out dir]`, `backup --out dir`,
`flash --image merged.bin [--keep-data]`, `restore --archive file.embackup [--mode data-only|full]
[--app keep|backup] [--clone]`, `erase [--files bond,lfs]`. `--yes <substring>` (repeatable) accepts
a confirm whose title contains it (`--yes '*'` accepts all); every prompt is logged with its answer,
and an unlisted prompt is declined. Use `--no-passphrase` for a plaintext backup.

## Files

- `shim.mjs`: `ShimPort` (Web Serial semantics: `open({baudRate})`, `readable`/`writable`,
  `setSignals`, `getInfo`, `close`; no `setBaudRate`) and `FakeSerial`, a `navigator.serial` whose
  `getPorts()`/`requestPort()` return only the by-id path given. It replaces the port object when
  the device node re-enumerates (disconnect on the old, connect for the new), as Chrome does.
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
