# Flasher container

Static site served by Caddy on plain HTTP :8080, non-root (uid 65532), read-only root filesystem friendly.
TLS (and so the HSTS header being meaningful) comes from the reverse proxy in front.

## Build

From the repo root (run `npm run fetch` first to mirror firmware into `public/firmware/`; the image also works with none):

    docker build -f deploy/Dockerfile -t embermesh-flasher:dev .

## Run locally

    docker run --rm --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
      -p 127.0.0.1:8080:8080 embermesh-flasher:dev
    curl -sI http://127.0.0.1:8080/

## Deploy (owner)

1. Push the image from CI and note its digest.
2. In `deploy/stack.yml` replace `sha256:REPLACE` with that digest, and `REPLACE_WITH_PROXY_NETWORK` with your proxy's overlay network.
3. Add your ingress labels (commented Traefik example included) for flasher.embermesh.dev.
4. `docker stack deploy -c deploy/stack.yml flasher`

## Behaviour

- Only GET and HEAD; anything else returns 405. Unknown paths return 404 (no SPA fallback). No directory listing.
- `/assets/*` and `/firmware/*` are cached for one year, immutable; everything else is `no-cache`.
- Security headers (CSP, Permissions-Policy, HSTS without preload, COOP, CORP, nosniff, Referrer-Policy) are set in `Caddyfile`.
- Base images are pinned by digest in `Dockerfile`; update tag and digest together.
