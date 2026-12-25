# Maintaining the flasher

For the maintainer who releases firmware and deploys the site. For what the checks protect, see
[security.md](security.md).

The flasher does not build firmware and does not store it. The firmware repository
(`embermesh-rs/embermesh`) builds and signs a release. A caching proxy in front of the site serves
the GitHub releases, and the browser checks everything it downloads.

```text
firmware repo: tag v1.19.0.2-rc.1 --> Release workflow --> GitHub pre-release
                                         (files + signed manifest.json)
browser --> /firmware/{releases,latest}.json, /firmware/<tag>/<asset> --> fwproxy (cache) --> GitHub
browser: verify manifest signature (pinned keys), then size + SHA-256 of each file
```

## 1. Release to manifest

Tags are made by the firmware repository's Prerelease workflow (Actions, Prerelease, Run workflow, on
`dev`), which tags `v<version>-rc.<n>`. The Release workflow
(`.github/workflows/release.yml` in the firmware repository) accepts only these `-rc.<n>` tags and
publishes a GitHub **pre-release**. Do not create release tags by hand.

The jobs, in order of dependency:

| Job             | Environment | Role                                                                                                        |
| --------------- | ----------- | ----------------------------------------------------------------------------------------------------------- |
| `check`         | none        | The tag has the right form and matches `embermesh/src/version.rs`.                                          |
| `build`         | none        | nRF images and the maint and wipe tools.                                                                    |
| `signer`        | none        | Builds `xtask`, which the signing jobs run.                                                                 |
| `scripts`       | none        | Uploads `release-manifest.py`, `otafix_lock.py`, `verify-esp-key.py` and `.github/otafix.lock`.             |
| `esp-build`     | none        | Builds the XIAO ESP32-S3 images with `EM_OTA_PUBKEY`.                                                       |
| `esp-sign`      | `release`   | Signs the `.ota` packages (secret `EM_OTA_SIGNING_KEY`).                                                    |
| `em-web`        | none        | Builds the wasm package `em-web.tar.gz`.                                                                    |
| `otafix`        | none        | Fetches the OTAFIX updaters pinned in `.github/otafix.lock`, checks their SHA-256 and repackages them.      |
| `assemble`      | none        | Collects the files, checks them, builds `embermesh-tools-<tag>.tar.gz`.                                     |
| `manifest-sign` | `release`   | Makes `manifest.json`, signs it (secret `EM_MANIFEST_SIGNING_KEY`), checks it against `EM_MANIFEST_PUBKEY`. |
| `publish`       | none        | Creates a draft release with every file and the manifest, then publishes it.                                |

The release contains the images, `SHA256SUMS`, `manifest.json`, `manifest.json.sig`, and
`embermesh-tools-<tag>.tar.gz`. The tools bundle holds the maint and wipe packages, the wipe UF2s, the
OTAFIX updaters and `em-web.tar.gz`. These files are never published on their own. The manifest lists
every file, tools included, by path, size, SHA-256, kind, board and role.

If `publish` dies between the draft and the publish step, a draft is left. Delete the draft before you
re-run.

### Keys, variables and secrets (one-time)

Two Ed25519 keys, made offline and kept offline, each in its own directory outside any git work tree:

```sh
cargo xtask ota-keygen ~/em-ota-key         # the ESP32-S3 OTA key
cargo xtask ota-keygen ~/em-manifest-key    # the manifest key: a different key
```

(`ota-keygen` is documented in the firmware repository's `docs/ota.md`; it writes the key mode 600 and
prints the public key.) The manifest key must not be the OTA key; `manifest-sign` fails if they are
equal.

In the firmware repository's settings:

| Where                               | Name                      | Value                              |
| ----------------------------------- | ------------------------- | ---------------------------------- |
| Repository variable                 | `EM_OTA_PUBKEY`           | OTA public key, 64 hex digits      |
| Repository variable                 | `EM_MANIFEST_PUBKEY`      | Manifest public key, 64 hex digits |
| Secret in the `release` environment | `EM_OTA_SIGNING_KEY`      | Content of the OTA key file        |
| Secret in the `release` environment | `EM_MANIFEST_SIGNING_KEY` | Content of the manifest key file   |

On the `release` environment, set **required reviewers** and limit deployments to the `v*` tags.
Both secrets belong in that environment only.

Keep offline backups of both keys. If you lose the OTA key, nodes in the field cannot be updated over
the air to a build with a new key.

## 2. Put a release on the site

There is nothing to do per release. Publish it on GitHub and the site offers it: the proxy serves the
list, and the page offers the newest 10 releases that are published (not drafts; pre-releases count),
carry `manifest.json` and `manifest.json.sig`, and have a tag of the form `vA.B.C.D` or
`vA.B.C.D-rc.N`, and are at or above `"minimum"` in `firmware.json`. They are sorted by the version in
the tag (a final release above its release candidates), not by publication date. The newest final
release is labelled "latest" and loads first. Release candidates are listed only when the user ticks
"Show release candidates", and are labelled "release candidate"; the page never calls one newer than
a final an update for a node on that final. While there is no final release, all candidates are
listed and the newest takes the final's place. The tag alone decides which is which, not GitHub's
pre-release flag. GitHub's list holds ten releases, so after ten candidates the final would drop off
it: the page also reads `/firmware/latest.json` (GitHub's `releases/latest`), and keeps the final on
the list. It waits at most 3 seconds for that file, then goes on without it. Next to the selected version the page shows the `created` date of its signed manifest, and a
note when it is older than the latest. A new release shows up after the proxy's list cache (5 minutes)
expires and the page is reloaded.

### Pin the keys

Edit `src/config/keys.ts`:

- `MANIFEST_PUBKEYS_HEX`: an array of manifest public keys (64 lowercase hex each). Any one of them
  verifies a manifest. To rotate: add the new key, deploy, release with the new key, then remove the
  old one.
- `OTA_PUBKEY_HEX`: the OTA public key. Each manifest's `otaKey` must equal it.

The scripts read these with a regular expression, so keep each value a plain string literal.

The file ships with the all-zero placeholder. With the placeholder, `npm run fetch` refuses to run
and no manifest can verify in the browser. Pin the real keys before you deploy.

### What the page checks

For the release you choose, the browser:

1. fetches `/firmware/<tag>/manifest.json` and `manifest.json.sig` and checks the signature against
   the pinned keys, then the tag, the `otaKey` and every path, size and hash field;
2. for each file it installs, fetches `/firmware/<tag>/<path>` and checks the size and SHA-256;
3. for a manifest path starting `tools/` (the maint and wipe packages, the OTAFIX updaters), fetches
   `/firmware/<tag>/embermesh-tools-<tag>.tar.gz` once (at most 32 MiB), gunzips it (output at most
   128 MiB) and reads the member of that exact name, then checks size and SHA-256 as above. The
   release job packs the members as `tools/<file>`, the same string as the manifest path.

The release list and the proxy are not trusted, but they are not harmless either. A wrong or stale
list can hide releases, and it can offer an OLDER release that is genuinely signed (it passes every
check above). Two things limit that: `firmware.json` is part of the site image, and the page refuses
any release whose signed manifest tag is in `"exclude"` or below `"minimum"`, whatever the list says.

### Revoke a release

Deleting a GitHub release, or turning it back into a draft, does NOT revoke it for users: the proxy
caches release assets as immutable, and a stale list can keep offering the tag. What revokes it is the
site image:

- Add its tag to `"exclude"` in `firmware.json` (`{ "exclude": ["v1.19.0.2-rc.1"] }`), and/or raise
  `"minimum"` (a tag such as `"v1.19.0.1-rc.5"`: everything below it is refused), then deploy a new
  image. The page checks both against the tag in the signed manifest, so a cached list or cached
  files cannot get around it.
- Delete or draft the GitHub release as well if you want it gone from the list; that alone is not
  enough.

Wait for the proxy's list cache (5 minutes), and ask users to reload. A page that someone already has open keeps what it loaded until they reload it. To stop trusting a
signing key, remove it from `MANIFEST_PUBKEYS_HEX` and deploy: no manifest signed only by that key
verifies any more.

### GDFU bootloader

A release lists GDFU updaters as manifest kind `gdfu-dfu`, one per board, bootloader Board-ID and
radio band. Each has the same `dfu` and `bootloader` objects as `otafix-dfu`, with
`bootloader.name` set to `GDFU` and `bootloader.band` set to `433`, `868` or `915`. The page never
offers an entry with another name or band. The kind differs from `otafix-dfu` so that an older
flasher ignores these files. They ship in the tools bundle like the OTAFIX updaters.

The GDFU choice needs an em-web that exports `gdfuCheck` and `gdfuAfterCheck`. With an older one the
page hides it and OTAFIX works as before. Going back from GDFU to OTAFIX also needs that em-web,
since older rules refuse a `gdfu-` version.

`gdfuTested` in `em-web/src/board_page.rs` says that the GDFU install passed on the bench on that
board. Until then the page shows "Not tested on this board" and asks the user to accept that a failed
install needs an SWD probe. A missing value means not tested. It is separate from `otafixTested`.

### Update em-web

`vendor/em-web/` is the wasm the site runs. Replace it from a signed release, and commit the result so
the change is a reviewed diff:

```sh
node scripts/update-em-web.mjs v1.19.0.2
git diff --stat vendor/em-web
```

The script verifies the release like the page does (signature, tag, `otaKey`, sizes and hashes) and
writes `vendor/em-web/VENDOR.md` with the tag and SHA-256 of each file. `scripts/pick-em-web.mjs`
chooses the newest listed release that has an em-web entry; it uses the same release rules and
`firmware.json`'s `exclude` and `minimum`.

**ESP32-S3 boards and the board checks.** Every ESP32-S3 board except the XIAO ESP32-S3, the RAK3112
and the T-Deck is listed only when em-web exports `espAppBoard`, `espBoardGate` and `espPsramCheck`
and gives the board an app marker (`espUncheckable` in `src/catalog/policy.ts`). Without a marker the
site cannot tell a board's images from another's, so a new ESP32-S3 board needs one in the firmware
repository. The board then appears by itself, with the checks on, when that em-web is vendored; no
code changes.

**A new board.** The flasher needs no change for it. In the firmware repository, add the board's page
to `em-web/src/board_page.rs`: its name and maker, search words, notes, USB ids, drive and button
hints, and whether the OTAFIX update passed on the bench. Then make a release. The `em-web-update`
workflow here finds the release (it looks every hour), runs `scripts/update-em-web.mjs` and opens a
pull request that changes only `vendor/em-web/`. Review and merge it, and deploy the site. The board
is then in the list, unless its status is `unreleased`.

`src/catalog/board-data.ts` checks each page. A board with a malformed or missing page is left out, with
a warning in the browser's console, and a test fails. The other boards still work.

The tables in `src/catalog/boards-ui.ts`, `src/transport/usb-ids.ts`, `src/drivers/nrf52/hints.ts`,
`src/drivers/nrf52/shared-bootloader.ts` and `OTAFIX_BENCH_TESTED` in `src/catalog/policy.ts` are only
for an em-web that has no pages. Never add a board to them. Once the vendored em-web has pages, delete
them. The tests do not pin em-web's texts or statuses, so changing those needs nothing here.

Run the tests against an em-web build before you vendor it:

```sh
EM_WEB_DIR=/path/to/em-web npm test
```

**The images of the release.** On an nRF52840 the page takes a complete app as proof that the node's data
is complete ([Unverified data](using.md#unverified-data-nrf52840)). It reads that from the image itself, so
check each release that brings a new em-web: every app must prove itself, and the maint and wipe tools
must be told from an app. Put the release's `*-ota.zip` files and `embermesh-tools-<tag>.tar.gz` in one
folder, then:

```sh
EM_IMAGES_DIR=/path/to/folder npm test -- test/drivers/nrf52/release-images.test.ts
```

Without `EM_IMAGES_DIR` the test run says that no release images were checked. Boards that the vendored
em-web does not have are left out, so vendor it first, or also set `EM_WEB_DIR`.

### Dependency advisories

The `audit` workflow runs `npm audit` on every pull request and every Monday. A high or critical
advisory fails it; lower ones are only printed. It does not hold back the image: `docker.yml` waits
for `ci.yml` alone.

### Local development without the proxy

`npm run dev` and `npm run preview` have no `/firmware/*` route. To get firmware locally:

```sh
npm ci --ignore-scripts
npm run fetch
```

`fetch` lists the releases of `embermesh-rs/embermesh` on GitHub (the same rules as the page, minus
`exclude`), verifies the manifest signature, tag, prerelease flag and `otaKey` of each, checks the
size and SHA-256 of every file, and only then writes `public/firmware/releases.json` and
`public/firmware/<tag>/<asset>` in GitHub's layout (the tools bundle stays a `.tar.gz`). It aborts,
writing nothing, on any failure. `npm run fetch -- --dry-run` verifies without writing.

Environment: `EM_RELEASE_REPO` (default `embermesh-rs/embermesh`) and `GITHUB_TOKEN` (for rate limits
or a private repository). `public/firmware/` is generated, ignored by git and kept out of the Docker
image by `.dockerignore`.

For local tests only, `fetch-firmware.mjs` and `update-em-web.mjs` accept `--fixture-dir DIR`
(releases laid out as `DIR/<tag>/`, with a `release.json` holding `{"prerelease": true|false}`; for
`fetch-firmware.mjs` the tags must have the form the page offers),
`--allow-placeholder`, and `--pubkey-hex HEX[,HEX] --ota-key-hex HEX` (the last two only with
`--allow-placeholder`). They are refused when `CI` is set, in a Docker build, and inside a container.
Every run prints the keys it used.

## 3. Build and deploy the image

The image is Caddy serving the static build on plain HTTP port 8080, run as user 65532 with a
read-only filesystem. TLS comes from the reverse proxy in front of it. It contains no firmware:
`/firmware/*` is answered by the `fwproxy` service of the stack. See `deploy/README.md` for the
stack, the proxy routes and the deploy steps.

```sh
npm ci --ignore-scripts
docker build -f deploy/Dockerfile -t embermesh-flasher:dev .
```

Run it locally (without the proxy, so `/firmware/*` answers an error and the page shows "Release list
unavailable"):

```sh
docker run --rm --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  -p 127.0.0.1:8080:8080 embermesh-flasher:dev
curl -sI http://127.0.0.1:8080/
```

A new firmware release needs no new image. A new image is for site changes: the pinned keys and
`firmware.json`'s `exclude`.

## 4. Pages fallback

GitHub Pages can host the same `dist/` if the Docker host is unavailable. It has three limits:

- Pages needs the repository to be public (on a plan without private Pages).
- Pages cannot set response headers, so the CSP, Permissions-Policy and HSTS that Caddy sets are
  lost. Put the CSP in a `<meta http-equiv="Content-Security-Policy">` tag in `index.html` for that
  build. `index.html` has no such tag today. (A meta tag cannot carry `frame-ancestors`.)
- `update.html` (Bluetooth update) must not be published there. With the response headers gone, any
  site could frame it with `allow="bluetooth"` over the device chooser. The page refuses to run when
  `top !== self`, which stops that, but leave it out of a Pages build anyway. The same goes for
  `configure.html` and `allow="serial"`.
- The page asks for `/assets/...`, `/fonts/...` and `/firmware/...` from the site root, and
  `vite.config.ts` sets no `base`. Serve it from the root of a domain (a custom domain), not from
  `/<repo>/`.

Build `dist/` with `npm run build` and publish it. A Pages build has no firmware proxy, so it offers
no release unless you add one for `/firmware/*` (unverified end to end). The fallback is not set up in
this repository.

## 5. Bench harness

`tools/hil/` runs the flasher's own drivers and operations in Node against a real board, with shims
for Web Serial and WebUSB. Chrome's port pickers cannot be automated, so this covers everything below
the browser API. It has its own `package.json` so `serialport` never enters the site.

```sh
cd tools/hil && npm ci
EM_HIL_PASSPHRASE='at least 10 chars' \
node tools/hil/run.mjs backup --port /dev/serial/by-id/usb-Espressif_..._<MAC>-if00 \
  --board xiao-esp32s3 --out /path/to/private/dir
```

(Run the second command from the repository root.) Operations include `identify`, `read`, `backup`,
`flash`, `restore`, `erase`, `reset`, `backup-open` and `ctrl-ap`. Use `--port` for an ESP32-S3,
`--serial <USB serial>` with `--maint <zip>` for an nRF52840, and `--probe <probe USB serial>` for an
nRF54L15. `--yes <substring>` answers a confirm dialog whose title contains the text; unlisted
prompts are declined. The nRF52840 `--maint` file and a `flash --image` are served as a bench release
signed with a key made for the run, so the site's pinned keys are untouched.

Rules for the bench: you need access to the tty (group `dialout`), only one process may hold a port,
and backups hold private keys, so write them to a private directory and delete them afterwards. See
[tools/hil/README.md](../tools/hil/README.md) for all options and caveats.

## Release checklist

1. Firmware repo: tag an `-rc.<n>`; wait for the Release workflow; check the pre-release has
   `manifest.json`, `manifest.json.sig` and `embermesh-tools-<tag>.tar.gz`.
2. Flasher repo, first time only: pin the keys in `src/config/keys.ts`.
3. If the release changed em-web, run `node scripts/update-em-web.mjs <tag>`, check the release's images
   (section 2, "The images of the release") and commit the diff.
4. Run `npm run lint && npm run typecheck && npm test && npm run build`.
5. After the proxy's list cache expires (5 minutes), open the site, choose the release (tick "Show release candidates" for an `-rc.<n>`), check the badge
   says **Manifest signed**, and try a board on the bench.
