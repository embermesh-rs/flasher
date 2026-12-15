# Maintaining the flasher

For the maintainer who releases firmware and deploys the site. For what the checks protect, see
[security.md](security.md).

The flasher does not build firmware. The firmware repository (`embermesh-rs/embermesh`) builds and
signs a release. This repository mirrors chosen releases into a static site, checks them, and
deploys the site as a Docker image.

```text
firmware repo: tag v1.19.0.2-rc.1 --> Release workflow --> GitHub pre-release
                                         (files + signed manifest.json)
flasher repo:  firmware.json --> npm run fetch --> public/firmware/<tag>/
                                 --> docker build (verify again) --> image --> deploy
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

### Pin the keys

Edit `src/config/keys.ts`:

- `MANIFEST_PUBKEYS_HEX`: an array of manifest public keys (64 lowercase hex each). Any one of them
  verifies a manifest. To rotate: add the new key, deploy, release with the new key, then remove the
  old one.
- `OTA_PUBKEY_HEX`: the OTA public key. Each manifest's `otaKey` must equal it.

The scripts read these with a regular expression, so keep each value a plain string literal.

The file ships with the all-zero placeholder. With the placeholder, `fetch` refuses to run, and
`verify-firmware` fails if any firmware is present. Pin the real keys before you deploy firmware.

### List the tags

Edit `firmware.json`:

```json
{ "tags": ["v1.19.0.2"], "tools": "v1.19.0.2" }
```

With nothing to ship, use `{ "tags": [], "tools": null }`. `npm run fetch` then writes an empty
`src/generated/releases.ts` and exits 0 without checking keys (it fetches and trusts nothing). It
refuses the placeholder keys as soon as any tag or tools tag is listed.

- `tags`: the releases the site offers, newest first. The first is labelled "latest" and loads first.
- `tools`: the release whose maint, wipe and OTAFIX packages the site uses. It may be a tag that is
  not in `tags`; it is mirrored too.

### Automatic updates

`.github/workflows/firmware-update.yml` keeps `firmware.json` current, so a release needs no change
here. It runs hourly, on a manual run, and when the embermesh release workflow sends the
`embermesh-release` event. `scripts/update-firmware-list.mjs` lists the releases of
`embermesh-rs/embermesh` and keeps the newest 10 that are published (not drafts, pre-releases
included) and have `manifest.json` and `manifest.json.sig`. `tools` becomes the newest listed tag that
has `embermesh-tools-<tag>.tar.gz`. If the list changed, the workflow runs `fetch-firmware.mjs`
(full verification against the pinned keys; a bad signature or hash fails the run and pushes
nothing), commits `firmware.json` to a `firmware/<run id>` branch as `github-actions[bot]`, opens a
pull request and merges it itself (the `main` ruleset requires pull requests, and GitHub Actions cannot
be on a ruleset's bypass list), then starts `docker.yml` on `main` with `gh workflow run`, which
publishes `latest`. The explicit start is needed because a merge made with `GITHUB_TOKEN` does not
start other workflows.

Things to set up or know:

- The bot merges its own pull request. That works while the `main` ruleset requires no approvals and
  no status checks, and "Allow GitHub Actions to create and approve pull requests" is on (Settings →
  Actions → General). If you add required approvals or checks, the merge is refused: the pull request
  stays open for you to merge, and the image is built when you do.
- Deploy: in Arcane, turn on the image update watcher and auto-update for the flasher stack, and run
  the stack on `ghcr.io/embermesh-rs/flasher:latest`. Arcane's hourly check then redeploys the new image.
  The digest-pinned `deploy/stack.yml` flow is for manual deploys only.
- Revoking: a release that still exists upstream would be listed again. Add its tag to an `"exclude"`
  array in `firmware.json` (the script keeps that key); deleting or drafting the release also works.
- GitHub turns off scheduled workflows after 60 days without repository activity; the dispatch event
  and a manual run still work.

### Mirror and check

```sh
npm ci --ignore-scripts
npm run fetch
```

`fetch` downloads each release from GitHub, verifies the manifest signature, tag, prerelease flag and
`otaKey`, checks the size and SHA-256 of every file, and only then writes `public/firmware/<tag>/` and
`src/generated/releases.ts`. It aborts, writing nothing, on any failure. `npm run fetch -- --dry-run`
verifies without writing.

Environment: `EM_RELEASE_REPO` (default `embermesh-rs/embermesh`) and `GITHUB_TOKEN` (for rate limits
or a private repository).

`public/firmware/` and `src/generated/releases.ts` are generated. Check the repository's
`.gitignore` for what is committed (unverified).

### Revoke a release

Remove its tag from `firmware.json` and deploy. With automatic updates, also add the tag to
`"exclude"` in `firmware.json` (see "Automatic updates"), or the next run lists it again. `verify-firmware` fails the Docker build if
`public/firmware/` holds a tag that `src/generated/releases.ts` does not list, so a revoked release
cannot ride along in a stale directory. To drop a signing key, remove it from `MANIFEST_PUBKEYS_HEX`.

### Update em-web

`vendor/em-web/` is the wasm the site runs. Replace it from a signed release, and commit the result so
the change is a reviewed diff:

```sh
node scripts/update-em-web.mjs v1.19.0.2
git diff --stat vendor/em-web
```

The script verifies the release like `fetch` and writes `vendor/em-web/VENDOR.md` with the tag and
SHA-256 of each file.

### Test without real keys

For local tests only, `fetch-firmware.mjs` and `update-em-web.mjs` accept `--fixture-dir DIR`
(releases laid out as `DIR/<tag>/`, with a `release.json` holding `{"prerelease": true|false}`),
`--allow-placeholder`, and `--pubkey-hex HEX[,HEX] --ota-key-hex HEX` (the last two only with
`--allow-placeholder`). They are refused when `CI` is set, in a Docker build, and inside a container.
Every run prints the keys it used.

## 3. Build and deploy the image

The image is Caddy serving the static build on plain HTTP port 8080, run as user 65532 with a
read-only filesystem. TLS comes from the reverse proxy in front of it.

Firmware gets into the image only through a named build context, `firmware`. `public/firmware` is in
`.dockerignore`, so `COPY . .` never carries it. The Dockerfile copies the context to
`public/firmware/` and runs `node scripts/verify-firmware.mjs`, which fails the build if anything is
wrong: a bad signature, a wrong tag, a file whose size or SHA-256 differs, an unlisted file or
symlink, or tags that differ from `src/generated/releases.ts`.

Build with firmware, on a clean runner, in this order:

```sh
npm ci --ignore-scripts
npm run fetch
docker build -f deploy/Dockerfile -t embermesh-flasher:dev \
  --build-context firmware=public/firmware .
```

Without `--build-context` the image has an empty catalog ("No firmware in this build"). That is what CI
builds. Use a fresh runner or `--no-cache` for deploy builds: BuildKit may reuse cached layers from an
earlier build when only the `firmware` context changed.

Run it locally:

```sh
docker run --rm --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  -p 127.0.0.1:8080:8080 embermesh-flasher:dev
curl -sI http://127.0.0.1:8080/
```

Deploy (Docker Swarm), by hand:

1. Push the image and note its digest.
2. In `deploy/stack.yml`, replace `sha256:REPLACE` with the digest and `REPLACE_WITH_PROXY_NETWORK`
   with your proxy's overlay network. The image name there is `ghcr.io/embermesh-rs/flasher`.
3. Add your ingress labels (a Traefik example is commented in the file).
4. `docker stack deploy -c deploy/stack.yml flasher`

The stack uses `start-first` updates and rolls back on failure. The server answers only GET and
HEAD, returns 404 for unknown paths, and sets the security headers (CSP, Permissions-Policy
`serial=(self), usb=(self)`, HSTS, COOP, CORP) in `deploy/Caddyfile`. `/assets/*` and `/firmware/*` are
cached for a year as immutable; everything else is `no-cache`. Base images are pinned by digest in
the Dockerfile: change tag and digest together.

This repository has `.github/workflows/ci.yml` (lint, typecheck, tests, build, and `verify-firmware`
on an empty catalog) and `.github/workflows/docker.yml`, which runs `ci.yml`, then fetches and verifies
firmware and pushes `ghcr.io/embermesh-rs/flasher` on pushes to `main` (tag `latest`) and `dev` (tag
`dev`) and on `v*` tags (tag name), each also as `sha-<short>`. The fetch step fails while
`src/config/keys.ts` has placeholder keys and `firmware.json` lists any tag. `firmware-update.yml` bumps `firmware.json` and starts this workflow (see "Automatic updates"). There is no
deploy workflow, so a digest-pinned deploy stays manual: take the digest from the workflow's job summary, put it in `deploy/stack.yml` as
`ghcr.io/embermesh-rs/flasher@sha256:<digest>` and run `docker stack deploy`.

## 4. Pages fallback

GitHub Pages can host the same `dist/` if the Docker host is unavailable. It has three limits:

- Pages needs the repository to be public (on a plan without private Pages).
- Pages cannot set response headers, so the CSP, Permissions-Policy and HSTS that Caddy sets are
  lost. Put the CSP in a `<meta http-equiv="Content-Security-Policy">` tag in `index.html` for that
  build. `index.html` has no such tag today. (A meta tag cannot carry `frame-ancestors`.)
- `update.html` (Bluetooth update) must not be published there. With the response headers gone, any
  site could frame it with `allow="bluetooth"` over the device chooser. The page refuses to run when
  `top !== self`, which stops that, but leave it out of a Pages build anyway.
- The page asks for `/assets/...`, `/fonts/...` and `/firmware/...` from the site root, and
  `vite.config.ts` sets no `base`. Serve it from the root of a domain (a custom domain), not from
  `/<repo>/`.

Build `dist/` as above (with firmware fetched and verified first) and publish it. The fallback is not
set up in this repository (unverified end to end).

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
   `manifest.json` and `manifest.json.sig`.
2. Flasher repo: pin the keys (first time), update `firmware.json`, run `npm run fetch`.
3. If the release changed em-web, run `node scripts/update-em-web.mjs <tag>` and commit the diff.
4. Run `npm run lint && npm run typecheck && npm test && npm run build`.
5. Push to `main` (or a `v*` tag): the `docker` workflow builds and pushes the image. Put its digest in
   `deploy/stack.yml`, deploy.
6. Open the site, check the badge says **Manifest signed**, and try a board on the bench.
