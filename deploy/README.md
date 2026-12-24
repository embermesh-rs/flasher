# Flasher container

Static site served by Caddy on plain HTTP :8080, non-root (uid 65532), read-only root filesystem friendly.
TLS (and so the HSTS header being meaningful) comes from the reverse proxy in front.

## Build

The image holds only the static site. It contains no firmware: `/firmware/*` is served by the `fwproxy`
sidecar (below), so the image stays small and a new release needs no rebuild.

    docker build -f deploy/Dockerfile -t embermesh-flasher:dev .

`public/firmware` stays in `.dockerignore`. The browser verifies the Ed25519-signed manifest against the
keys pinned in `src/config/keys.ts` and every file's SHA-256, so the proxy is an untrusted cache.

`npm ci` runs with `--ignore-scripts`; none of the dependencies needs an install script.

## Run locally

    docker run --rm --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
      -p 127.0.0.1:8080:8080 embermesh-flasher:dev
    curl -sI http://127.0.0.1:8080/

Alone, the image answers `/firmware/*` with 502 (no `fwproxy` host); deploy the stack to get firmware.

## Published image

`ghcr.io/embermesh-rs/flasher`, linux/amd64, built by `.github/workflows/docker.yml` after `ci.yml` passes.
It does not run for pull requests.

| Trigger                                    | Tags pushed                                |
| ------------------------------------------ | ------------------------------------------ |
| push to `main`, or a run on `main` by hand | `latest`, `sha-<short>`                    |
| push to `dev`                              | `dev`, `sha-<short>`                       |
| push of tag `v*`                           | the tag name, e.g. `v1.2.3`, `sha-<short>` |

A `v*` tag publishes only if its commit is an ancestor of `main`; the workflow fails otherwise.
Owner: also add a repository tag ruleset for `v*` (restrict creation to maintainers, block updates and
deletions), so a published tag cannot be moved.

The image holds only the static site, so it changes only when the code changes; firmware appears live through
`fwproxy` as soon as a release is published on GitHub (the site's `firmware.json` decides which releases it offers).

Tags other than `sha-<short>` move or are chosen by hand; deploy by digest, not by tag.

## Deploy (owner)

1. The `docker` workflow (`.github/workflows/docker.yml`) publishes the image; take the digest from its job summary
   (or `docker buildx imagetools inspect ghcr.io/embermesh-rs/flasher:<tag>`).
2. In `deploy/stack.yml` replace `sha256:REPLACE` for `flasher` with that digest, and for `fwproxy` with the digest of
   `nginxinc/nginx-unprivileged:1.29-alpine` (pinned by digest; update tag and digest together).
   Replace `REPLACE_WITH_PROXY_NETWORK` with your proxy's overlay network, and set `TRUSTED_PROXIES` (below).
3. Add your ingress labels (commented Traefik example included) for flasher.embermesh.dev.
4. `docker stack deploy -c deploy/stack.yml flasher`

Services and networks:

| Service   | Networks                 | Notes                                                                                               |
| --------- | ------------------------ | --------------------------------------------------------------------------------------------------- |
| `flasher` | `ingress_net`, `backend` | Caddy; the only service the ingress proxy reaches.                                                  |
| `fwproxy` | `backend`, `egress`      | nginx cache; never on `ingress_net`. `backend` is internal (no route out); `egress` reaches GitHub. |

`fwproxy` runs read-only with `/tmp` on tmpfs, all capabilities dropped, no-new-privileges and a 128M limit.
Its config is the Swarm config `fwproxy_conf_v2` (`deploy/fwproxy.conf`, mounted at
`/etc/nginx/conf.d/default.conf`). Swarm configs are immutable: to change the file, rename the config
(`fwproxy_conf_v3`) in `stack.yml` and redeploy. The cache lives in the named volume `fwcache`.

## Firmware proxy

Routes (GET and HEAD only; Caddy answers other methods with 405):

| Path                                                                    | Result                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/firmware/releases.json`                                               | GitHub `releases?per_page=10` of `embermesh-rs/embermesh`, body unchanged. `Cache-Control: no-cache`; cached 5 minutes in its own zone; a stale copy is served when GitHub errors, times out, or answers 403, 429 or 5xx, but never older than about a day (the cache key carries the UTC date, and the zone drops unused entries after 1 day); 502 or 504 if nothing is cached.                                   |
| `/firmware/latest.json`                                                 | GitHub `releases/latest` of `embermesh-rs/embermesh` (the newest final release), body unchanged, with the limits and cache of `releases.json`. 404 while there is no final release, cached 5 minutes too. The page works without it: it then offers only what `releases.json` lists.                                                                                                                               |
| `/firmware/<tag>/manifest.json`, `manifest.json.sig`                    | The signed manifest and its signature. `Cache-Control: public, max-age=300`, cached 5 minutes (not immutable).                                                                                                                                                                                                                                                                                                     |
| `/firmware/<tag>/<asset>`                                               | Bytes of the GitHub release asset. `<tag>` is `vN.N.N.N` or `vN.N.N.N-rc.N`. Allowed names only: `SHA256SUMS`, `embermesh-tools-<tag>.tar.gz`, `embermesh-nrf54-tools-<tag>.tar.gz` and `[a-z0-9_]+` followed by `.uf2`, `-ota.zip`, `.hex`, `.elf`, `.ota` or `-merged.bin`. `Cache-Control: public, max-age=31536000, immutable`. Content-Type by extension (`.json`, `.zip`, `.hex`, `.gz`, else octet-stream). |
| anything else under `/firmware/` (including any other name under a tag) | 404, no upstream request.                                                                                                                                                                                                                                                                                                                                                                                          |
| `/healthz`                                                              | 200 (used by the health check; not routed by Caddy).                                                                                                                                                                                                                                                                                                                                                               |

It is not an open proxy: the upstream URL is built from fixed hosts plus the two validated path parts, no
client headers or query arguments are forwarded (only `User-Agent: embermesh-flasher-proxy`, plus the API
`Accept` and version headers), TLS is verified with SNI, and the redirect GitHub gives for an asset is followed
only to `release-assets.githubusercontent.com` or `objects.githubusercontent.com` (any other target gives 502).
Upstream `Set-Cookie`, `Cache-Control`, `Expires`, `Vary`, `Content-Type`, `Content-Disposition` and informational headers (`Via`, `X-Served-By`, `X-Cache`, `x-ms-*`, ...) are dropped, and `X-Accel-*` headers are ignored.
Each client IP (from `X-Forwarded-For`, trusted only from the `backend` subnet) is limited to about 5 requests per second, burst 40
(429 beyond that). Any percent-encoded character in a `/firmware/` path or query gives 404, as does `//` in the path;
the query string is otherwise ignored (never forwarded, not part of the cache key).

Cache: 200 for assets 365 days keyed on the path (manifest 5 minutes), 404 ten minutes, redirects never; at most 3 GB,
entries unused for 60 days are evicted. nginx stores a 200 only when the whole body arrived: a connection cut short of
the upstream `Content-Length` is not cached (tested with a fake upstream that closes after half the body; each request
went upstream again and no entry was written).

### Trust and client IP

The rate limit is per client IP, so the proxy must see the real one.

- `fwproxy` trusts `X-Forwarded-For` only from the `backend` overlay subnet, pinned in `stack.yml` (`10.250.0.0/24`)
  and in `set_real_ip_from` in `fwproxy.conf`; Caddy is the only client there. If you change the subnet, change both
  and rename the config (`fwproxy_conf_v3`).
- Caddy trusts `X-Forwarded-*` only from `TRUSTED_PROXIES` (space-separated CIDRs; the `Caddyfile` reads it from the
  environment, `stack.yml` passes it through from the deploy shell). Set it to the subnet of your ingress network.
  The default is empty: trust nobody.
- The ingress must preserve the client address: publish its port in `mode: host`, or use a proxy that sets
  `X-Forwarded-For` itself (overwriting what the client sent). Otherwise Caddy sees the ingress's own address, every
  user lands in one rate-limit bucket, and a few heavy users cause 429 for all.

  TRUSTED_PROXIES="10.0.1.0/24" docker stack deploy -c deploy/stack.yml flasher

### Clear the cache

Needed if a release is deleted and recreated under the same tag: the cache keeps the old bytes, and the browser's
hash check then fails closed. Remove the volume while the service is stopped (the volume name is prefixed by the stack name):

    docker service scale flasher_fwproxy=0
    docker volume rm flasher_fwcache      # on the node that runs fwproxy
    docker service scale flasher_fwproxy=1

If the volume is in use, wait for the task to stop. `releases.json` and `latest.json` refresh by themselves within 5 minutes.

To drop one entry only, delete its file inside the volume: entries record their key (`KEY: /firmware/<tag>/<asset>`
near the top of the file), so `grep -rl 'KEY: /firmware/<tag>/<asset>' /var/cache/nginx/fw` in the container finds it
(`docker exec` into the `fwproxy` task), and `nginx -s reload` is not needed.

### Rollback note

Deleting a GitHub release does not revoke what the cache already holds: `fwproxy` keeps serving cached assets for up to
365 days (a manifest for 5 minutes). To stop offering a release, add it to `exclude` (or raise `minimum`) in the site's
`firmware.json`; that is what the flasher honours. Delete-and-recreate under the same tag needs the cache clear above
(GitHub only replaces an asset under the same name that way). Cached 404s last 10 minutes.

## Behaviour

- Only GET and HEAD; anything else returns 405. Unknown paths return 404 (no SPA fallback). No directory listing.
- `/assets/*` and `/firmware/<tag>/<asset>` are cached for one year, immutable; everything else is `no-cache`.
- Security headers (CSP, Permissions-Policy, HSTS without preload, COOP, CORP, nosniff, Referrer-Policy) are set in `Caddyfile`
  and also apply to `/firmware/*`.
- Base images are pinned by digest; update tag and digest together.
