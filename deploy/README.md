# Flasher container

Static site served by Caddy on plain HTTP :8080, non-root (uid 65532), read-only root filesystem friendly.
TLS (and so the HSTS header being meaningful) comes from the reverse proxy in front.

## Build

The image contains only firmware that `scripts/verify-firmware.mjs` re-verified inside the build.
Firmware never comes in through `COPY . .`: `public/firmware` is in `.dockerignore`. It enters through
a dedicated named build context, `firmware`, which `Dockerfile` declares as an empty stage
(`FROM scratch AS firmware`) and copies to `public/firmware/` before verifying.

Without firmware (empty catalog; this is also what CI and `docker build` on a fresh checkout give):

    docker build -f deploy/Dockerfile -t embermesh-flasher:dev .

With firmware (the deploy workflow, on a clean runner, in this order):

    npm ci --ignore-scripts
    npm run fetch                      # verifies against src/config/keys.ts, writes public/firmware
                                       # and src/generated/releases.ts
    docker build -f deploy/Dockerfile -t embermesh-flasher:dev \
      --build-context firmware=public/firmware .

`node scripts/verify-firmware.mjs` then runs before `vite build` and fails the build unless, for every
`<tag>/`: the manifest signature verifies against the keys pinned in `src/config/keys.ts` (it has no
override flags), the manifest tag equals the directory, every listed file has the listed size and
sha256, nothing unlisted is present (symlinks included), and the tags equal those in
`src/generated/releases.ts`. Firmware with the placeholder keys always fails.

`fetch-firmware.mjs` and `update-em-web.mjs` accept `--allow-placeholder`, `--pubkey-hex` and
`--ota-key-hex` for local tests only. They refuse them when `CI` is set or inside the Docker build, and
every run prints the keys it verified against.

Use fresh runners (or `--no-cache`) for deploy builds: BuildKit may reuse an earlier build's cached
layers when the repo files are identical and the `firmware` context is omitted.
`npm ci` runs with `--ignore-scripts`; none of the dependencies needs an install script.

## Run locally

    docker run --rm --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
      -p 127.0.0.1:8080:8080 embermesh-flasher:dev
    curl -sI http://127.0.0.1:8080/

## Published image

`ghcr.io/embermesh-rs/flasher`, linux/amd64, built by `.github/workflows/docker.yml` after `ci.yml` passes.
The workflow runs `node scripts/fetch-firmware.mjs` (pinned keys only, no override flags) and passes
`--build-context firmware=public/firmware`, with no layer cache. It does not run for pull requests.

| Trigger                                                          | Tags pushed                                |
| ---------------------------------------------------------------- | ------------------------------------------ |
| push to `main`, or a run on `main` by hand or by firmware-update | `latest`, `sha-<short>`                    |
| push to `dev`                                                    | `dev`, `sha-<short>`                       |
| push of tag `v*`                                                 | the tag name, e.g. `v1.2.3`, `sha-<short>` |

A `v*` tag publishes only if its commit is an ancestor of `main`; the workflow fails otherwise.
Owner: also add a repository tag ruleset for `v*` (restrict creation to maintainers, block updates and
deletions), so a published tag cannot be moved.

`.github/workflows/firmware-update.yml` (hourly, and on the `embermesh-release` event) mirrors new signed
firmware releases: it updates `firmware.json`, verifies it, merges it into `main` through its own pull request and starts this workflow with
`workflow_dispatch` on `main`, which publishes `latest`. See `docs/maintaining.md` ("Automatic updates").
The bot merges that pull request itself while the `main` ruleset requires no approvals or status checks.
For hands-off deploys, enable Arcane's image update watcher and auto-update on the stack,
running `ghcr.io/embermesh-rs/flasher:latest`; Arcane checks hourly and redeploys when `latest` changes.

Tags other than `sha-<short>` move or are chosen by hand; deploy by digest, not by tag.

## Deploy (owner)

1. The `docker` workflow (`.github/workflows/docker.yml`) publishes the image; take the digest from its job summary
   (or `docker buildx imagetools inspect ghcr.io/embermesh-rs/flasher:<tag>`).
2. In `deploy/stack.yml` replace `sha256:REPLACE` with that digest, and `REPLACE_WITH_PROXY_NETWORK` with your proxy's overlay network.
3. Add your ingress labels (commented Traefik example included) for flasher.embermesh.dev.
4. `docker stack deploy -c deploy/stack.yml flasher`

## Behaviour

- Only GET and HEAD; anything else returns 405. Unknown paths return 404 (no SPA fallback). No directory listing.
- `/assets/*` and `/firmware/*` are cached for one year, immutable; everything else is `no-cache`.
- Security headers (CSP, Permissions-Policy, HSTS without preload, COOP, CORP, nosniff, Referrer-Policy) are set in `Caddyfile`.
- Base images are pinned by digest in `Dockerfile`; update tag and digest together.
