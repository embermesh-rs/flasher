# syntax=docker/dockerfile:1
# Build context is the flasher repo root:  docker build -f deploy/Dockerfile .

# Verified firmware enters the image only through this stage. It is empty by default (the site then
# has an empty catalog); the deploy step overrides it with
#   --build-context firmware=public/firmware
# `public/firmware` is in .dockerignore, so `COPY . .` can never carry firmware in.
FROM scratch AS firmware

FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS build
WORKDIR /app
# Makes scripts/fetch-firmware.mjs and update-em-web.mjs refuse their key-override flags.
ENV EMBERMESH_DOCKER_BUILD=1
COPY package.json package-lock.json .npmrc ./
# --ignore-scripts: none of our dependencies needs an install script (checked against the lockfile).
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts
COPY . .
COPY --from=firmware / public/firmware/
# Re-verify every firmware file against the keys pinned in src/config/keys.ts; any mismatch,
# unlisted file or unsigned directory fails the build. With no firmware it passes (empty catalog).
RUN node scripts/verify-firmware.mjs
RUN npm run build

FROM caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/dist /srv
# Caddy wants writable XDG dirs; the stack mounts a tmpfs on /tmp.
ENV XDG_CONFIG_HOME=/tmp/caddy-config XDG_DATA_HOME=/tmp/caddy-data
USER 65532:65532
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD ["wget", "-q", "--spider", "http://127.0.0.1:8080/"]
ENTRYPOINT ["caddy"]
CMD ["run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
