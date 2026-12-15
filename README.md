# EmberMesh web flasher

A web page that installs EmberMesh firmware on a node, backs up and restores its identity and
contacts, erases them, and updates the bootloader of nRF52840 boards. It is a static site: there is
no server code, and nothing you do on the page is sent anywhere.

- Updating a T-Deck over Bluetooth: `update.html` (see [docs/using.md](docs/using.md))
- Using it: [docs/using.md](docs/using.md)
- How it protects you, and what it does not: [docs/security.md](docs/security.md)
- Releasing and deploying (maintainers): [docs/maintaining.md](docs/maintaining.md)

## What you need

- Desktop Chrome or Edge. The page uses Web Serial and WebUSB, which other browsers do not have.
  Phones, Firefox and Safari cannot flash a node. The page says so if your browser cannot.
- A USB data cable.

## Supported boards

| Board                  | Chip     | How the page reaches it                     |
| ---------------------- | -------- | ------------------------------------------- |
| Seeed XIAO ESP32-S3    | ESP32-S3 | Web Serial                                  |
| Seeed XIAO nRF52840    | nRF52840 | Web Serial, plus the bootloader drive       |
| Heltec Mesh Node T1    | nRF52840 | Web Serial, plus the bootloader drive       |
| Heltec Mesh Node T096  | nRF52840 | Web Serial, plus the bootloader drive       |
| LilyGo T-Echo          | nRF52840 | Web Serial, plus the bootloader drive       |
| RAK3401 + RAK13302 1 W | nRF52840 | Web Serial, plus the bootloader drive       |
| Seeed XIAO nRF54L15    | nRF54L15 | WebUSB, to the board's on-board debug probe |

The RAK3112 and the AB Labs LR2021 carrier are never listed (`src/catalog/policy.ts`). Which roles
you can install (companion, repeater, room server, sensor, KISS modem, observer) depends on what the
release lists for your board.

## Privacy

The page runs in your browser. Firmware files come from the same site, not from a third party. Backup
files are built and (optionally) encrypted in your browser and saved to your computer. The only
state kept between page loads is a short note in `sessionStorage` saying which operation was running,
so the page can warn you if you closed it half-way. It holds no keys and no data. Fonts are
self-hosted.

## Develop

Node 22 or newer.

```sh
npm ci                  # install
npm run dev             # dev server (Vite)
npm run lint            # eslint and prettier --check
npm run format          # prettier --write
npm run typecheck       # tsc --noEmit
npm test                # vitest
npm run build           # production build into dist/
npm run preview         # serve dist/
npm run fetch           # mirror the releases in firmware.json (see below)
npm run verify-firmware # re-check public/firmware against the pinned keys
```

Add `?demo=1` to the page URL for a demo mode that simulates a node and its runs. It cannot touch a
real device.

`npm run dev` has no firmware unless you have run `npm run fetch`, and `fetch` refuses to run while
the keys in `src/config/keys.ts` are the all-zero placeholder. The page then shows "No firmware in
this build"; back up, restore and erase still work.

The bench harness in `tools/hil/` runs the drivers against real boards. See
[tools/hil/README.md](tools/hil/README.md).

## How firmware gets in

Firmware is not built here. Each EmberMesh release publishes a signed `manifest.json`.

1. `firmware.json` lists the release tags to ship, and the tag whose tools (maint, wipe and OTAFIX
   packages) to use.
2. `npm run fetch` downloads each release from GitHub, checks the manifest signature against the
   keys pinned in `src/config/keys.ts`, checks the size and SHA-256 of every listed file, and writes
   `public/firmware/<tag>/` and `src/generated/releases.ts`. Any mismatch stops the run.
3. `npm run verify-firmware` runs again inside the Docker build and fails it on any difference.
4. In the browser, the page checks the manifest signature again and each file's SHA-256 before it
   writes anything to a node.

Details and the exact checks are in [docs/security.md](docs/security.md) and
[docs/maintaining.md](docs/maintaining.md).

## Licence and third-party notices

The flasher is MIT licensed ([LICENSE](LICENSE)).

- `src/drivers/nrf52/dfu.ts` is a port of the serial DFU code in the MeshCore web flasher
  (`lib/dfu.js`, MIT, copyright 2025 Rastislav Vysoky). The licence text is in
  [THIRD_PARTY/meshcore-flasher-LICENSE](THIRD_PARTY/meshcore-flasher-LICENSE). That code adapts
  adafruit-nrfutil (BSD-3-Clause).
- Fonts Inter, Inter Tight and JetBrains Mono, under the SIL Open Font License. The licence texts
  are in `public/fonts/OFL-*.txt`.
- npm dependencies: esptool-js, DAPjs, fflate and hash-wasm, each under its own licence.
- `vendor/em-web/` is the EmberMesh flashing rules compiled to WebAssembly. `vendor/em-web/VENDOR.md`
  records where it came from.
