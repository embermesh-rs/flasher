# EmberMesh web flasher

A web page that installs EmberMesh firmware on a node, backs up and restores its identity and
contacts, erases them, and updates the bootloader of nRF52840 boards. It is a static site with no
server code of its own, and nothing you do on the page is sent anywhere. Firmware files are fetched
from the same site, which caches the GitHub releases of the firmware repository.

- Changing a node's settings over USB, and a serial terminal: `configure.html` (see
  [docs/using.md](docs/using.md#configure-a-node-over-usb))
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

The table shows some of the boards, not all of them. The boards, their names, USB ids and button
steps come from the EmberMesh release, through the em-web build in `vendor/em-web/`. A new board needs
no change to the page: it appears once the em-web of a release that knows it is vendored (see
[docs/maintaining.md](docs/maintaining.md)). The release also says which boards are marked untested.

The AB Labs LR2021 carrier is not listed. Which roles
you can install (companion, repeater, room server, sensor, KISS modem, observer) depends on what the
release lists for your board.

## Privacy

The page runs in your browser. Firmware files are requested from the same site (a caching proxy of the
EmberMesh GitHub releases), not from a third-party origin, and the page checks them before use. Backup
files are built and (optionally) encrypted in your browser and saved to your computer. Between page
loads the page keeps a short note in `sessionStorage` saying which operation was running, so it can
warn you if you closed it half-way, and in `localStorage` the boards you chose last and the untested
boards you acknowledged. None of it holds keys or node data. Fonts are self-hosted.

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
npm run fetch           # local dev only: verify and mirror the releases into public/firmware
```

Add `?demo=1` to the page URL for a demo mode that simulates a node and its runs. It cannot touch a
real device.

On the deployed site, `/firmware/*` comes from the caching proxy (see "How firmware gets in"). `npm run
dev` has no proxy, so it has no firmware unless you have run `npm run fetch`, which writes
`public/firmware/` in the same layout. `fetch` refuses to run while the keys in `src/config/keys.ts`
are the all-zero placeholder. The page then shows "Release list unavailable" (with a Retry button) or
"No releases"; back up, restore, erase and installing a local file still work.

The bench harness in `tools/hil/` runs the drivers against real boards. See
[tools/hil/README.md](tools/hil/README.md).

## How firmware gets in

Firmware is not built here and is not part of the Docker image. Each EmberMesh release publishes a
signed `manifest.json` on GitHub.

1. A same-origin caching proxy serves `GET /firmware/releases.json` (the GitHub "list releases"
   answer for the firmware repository, newest 10), `GET /firmware/latest.json` (the newest final
   release, which that list loses after ten pre-releases) and `GET /firmware/<tag>/<asset>` (the bytes
   of a release asset). It is configured in `deploy/`.
2. The page reads both and offers the releases that are published (not drafts), carry
   `manifest.json` and `manifest.json.sig`, and have a tag like `v1.19.0.1` or `v1.19.0.1-rc.5`.
   `firmware.json` (`{"exclude": [], "minimum": "v1.19.0.1-rc.5"}`) lists tags never to offer and the
   oldest tag the page accepts; the page also refuses a release whose signed manifest tag is
   excluded or below the minimum. Releases are sorted by version, and the newest final release is
   selected first (the newest pre-release while there is no final). The list is not trusted: a wrong
   list can offer an older signed release, which is why the minimum is enforced in the page.
   Deleting a GitHub release does not revoke it; adding it to `exclude` (or raising `minimum`) and
   redeploying does.
3. For the chosen release the page fetches the manifest, checks its Ed25519 signature against the keys
   pinned in `src/config/keys.ts`, and checks the size and SHA-256 of every file before it writes
   anything to a node. Files under `tools/` are read out of `embermesh-tools-<tag>.tar.gz`.

The proxy and the release list are not trusted: the browser's checks are the trust boundary. Details
are in [docs/security.md](docs/security.md) and [docs/maintaining.md](docs/maintaining.md).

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
