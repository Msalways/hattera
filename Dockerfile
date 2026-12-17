# Hattera harness server — hosted/self-hosted tenant image, and the
# OMB Cloud Pro home machine (docs/cloud-pro.md).
#
# Build the renderer + the self-contained server bundle, then ship only those
# artifacts on a slim Node runtime. The runtime stage holds what changes
# rarely (browser libraries, agent-browser and Chromium), and each image
# adds its engine CLIs before the app files, which change with every commit:
# a code-only change rebuilds only the small app layers, so a pull downloads
# only those. The server keeps binding 127.0.0.1 inside the container (the
# loopback-trust invariant is the auth model); deploy/docker-compose.yml puts
# Caddy in the same network namespace to terminate TLS and authentication at
# the edge.
#
#   docker build -t hattera .
#   docker build --build-arg ENGINES="@anthropic-ai/claude-code @openai/codex" -t hattera .
#   docker build --target cloud-home -t omb-cloud-home .
#
# HOME is the /data volume, so engine CLI logins (~/.claude, ~/.codex, ~/.grok,
# ...) and Hattera's own state (~/.openmausbot) persist across container
# restarts.

FROM caddy:2.10.2 AS edge
# Official Caddy carries a privileged-port file capability. The Cloud home's
# edge uses the unprivileged 8080, and a plain copy to a fresh inode drops the
# capability (and the build user's ownership).
RUN cp /usr/bin/caddy /caddy

# App-owned userspace networking; no TUN device, privileged runtime or host daemon.
FROM --platform=$BUILDPLATFORM golang:1.27.3-bookworm AS network-build
WORKDIR /network
COPY network/go.mod network/go.sum ./
RUN go mod download
COPY network/ ./
ARG TARGETOS
ARG TARGETARCH
RUN CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH:-amd64} go build -p=2 -trimpath -ldflags="-s -w" -o /out/hattera-network . \
  && HATTERA_LICENSE_GOOS=${TARGETOS:-linux} HATTERA_LICENSE_GOARCH=${TARGETARCH:-amd64} go run -p=2 ./cmd/notices > /out/THIRD_PARTY_NOTICES.txt

FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS build
WORKDIR /src
# pinned to package.json#packageManager; corepack is being removed from Node
RUN npm install -g pnpm@10.33.0
# The image never runs Electron, so skip its ~100MB postinstall download.
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# every workspace member's manifest must exist before install resolves the lockfile
COPY apps/docs/package.json ./apps/docs/package.json
COPY cloudflare/control-plane/package.json ./cloudflare/control-plane/package.json
# package.json's `prepare` runs during install. The script itself is written to
# no-op without a .git (it exits 0 here), but node still has to be able to LOAD
# it, and .dockerignore keeps .git out — so copy it in before install or the
# whole build dies on MODULE_NOT_FOUND.
COPY scripts/install-git-hooks.mjs ./scripts/install-git-hooks.mjs
# node-pty (the desktop Terminal tab) has no Linux prebuild, so install
# compiles it with node-gyp. The image never opens a terminal (it is off on a
# hosted workspace) and never stages pty, so the tools stay in this stage.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
RUN pnpm install --frozen-lockfile
COPY . .
# The Cloud home runs these as root, so nobody else may write them.
# The Data engine's native modules (server/data/engine.ts), staged like the
# desktop app's extraResources; the runtime stages copy this tree.
ARG TARGETARCH
RUN node --input-type=module -e 'import { stageDuckdb } from "./scripts/prepare-duckdb.mjs"; const arch = process.env.TARGETARCH === "amd64" ? "x64" : process.env.TARGETARCH; if (arch !== "x64" && arch !== "arm64") throw new Error(`Unsupported Docker architecture: ${arch}`); await stageDuckdb({ root: process.cwd(), targets: [{ platform: "linux", arch }] });' \
  && chmod -R go-w dist-native/duckdb
RUN pnpm build:server && pnpm exec vite build && chmod -R go-w dist dist-server

FROM node:24-bookworm-slim AS runtime
# Install Chrome's Bookworm libraries directly: agent-browser --with-deps
# invokes sudo even as root, and this image deliberately does not ship sudo.
# git + curl: agent CLIs shell out to git; curl backs the healthcheck.
# libatomic1: Hermes' official installer stages its own glibc Node.js, which
# links libatomic.so.1; without it Settings cannot install Hermes here.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git xz-utils libatomic1 \
    libxcb-shm0 libx11-xcb1 libx11-6 libxcb1 libxext6 libxrandr2 \
    libxcomposite1 libxcursor1 libxdamage1 libxfixes3 libxi6 libgtk-3-0 \
    libpangocairo-1.0-0 libpango-1.0-0 libatk1.0-0 libcairo-gobject2 \
    libcairo2 libgdk-pixbuf-2.0-0 libxrender1 libasound2 libfreetype6 \
    libfontconfig1 libdbus-1-3 libnss3 libnss3-tools libnspr4 \
    libatk-bridge2.0-0 libdrm2 libxkbcommon0 libatspi2.0-0 libcups2 \
    libxshmfence1 libgbm1 fonts-noto-color-emoji fonts-noto-cjk fonts-freefont-ttf \
  && if [ "$(dpkg --print-architecture)" = "arm64" ]; then apt-get install -y --no-install-recommends chromium; fi \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --create-home --home-dir /data --shell /bin/bash maus
# The bots' browser (docs/plans/browser-engine.md): the pinned agent-browser
# and Chrome for Testing on x64 or Debian Chromium on ARM64.
# Pin here and in server/browser-engine-release.ts together.
ARG AGENT_BROWSER_VERSION=0.37.0
# `agent-browser install` fetches Chrome for Testing's last-known-good Stable;
# the publish job passes that version so a Chrome release rebuilds this layer.
ARG CHROME_CACHE_TAG=""
# The global link must be the native binary for this platform (agent-browser's
# postinstall points it there); the other platforms' binaries are never run.
RUN --mount=type=cache,target=/tmp/npm-cache \
  echo "agent-browser ${AGENT_BROWSER_VERSION}, Chrome for Testing ${CHROME_CACHE_TAG:-Stable}" \
  && npm install -g --cache /tmp/npm-cache --allow-scripts=agent-browser agent-browser@${AGENT_BROWSER_VERSION} \
  && mkdir -p /opt/openmausbot-browser \
  && if [ "$(dpkg --print-architecture)" = "arm64" ]; then \
       ln -s /usr/bin/chromium /opt/openmausbot-browser/chrome; \
     else \
       HOME=/opt/openmausbot-browser agent-browser install \
       && ln -s /opt/openmausbot-browser/.agent-browser/browsers/chrome-*/chrome /opt/openmausbot-browser/chrome; \
     fi \
  && native="$(readlink -f "$(command -v agent-browser)")" \
  && case "$native" in */agent-browser/bin/agent-browser-linux-*) ;; *) echo "agent-browser is not a native binary: $native" >&2; exit 1;; esac \
  && [ "$(head -c 4 "$native")" = "$(printf '\177ELF')" ] \
  && for binary in "${native%/*}"/agent-browser-*; do [ "$binary" = "$native" ] || rm "$binary"; done \
  && agent-browser --version \
  && rm -rf /tmp/node-compile-cache
# Keep the baked-in browser outside both root's private home and /data,
# which may be an existing mounted volume. Session state still lives in HOME,
# which each image sets after its last build step, so no build step writes
# into what a fresh volume starts with.
#  OMB_DUCKDB_DIR: the DuckDB binding tree the server requires (no node_modules here).
ENV AGENT_BROWSER_EXECUTABLE_PATH=/opt/openmausbot-browser/chrome \
    OMB_DUCKDB_DIR=/app/duckdb \
    OMB_DATA_DIR=/data/.openmausbot \
    OMB_STATIC_DIR=/app/dist \
    OMB_PORT=8799 \
    OMB_WEBHOOK_PORT=8800 \
    NODE_ENV=production
WORKDIR /app

FROM runtime AS cloud-home
# Caddy and Grok are pinned, so they sit beneath the engines, which change
# more often.
COPY --from=edge /caddy /usr/local/bin/caddy
# Grok Build, the grok.com subscription engine: xAI's own installer, pinned to
# the version the Grok driver is verified against (server/drivers/acp/grok.ts).
# People sign it in from the app with a device code; its login lands in
# ~/.grok on the volume. Only the binary goes to /usr/local/bin, on every
# user's PATH and out of the volume; the installer's PATH links and shell
# setup stay in a throwaway home that the same step removes. If xAI's
# installer cannot be reached, the build fails: an image without Grok would
# offer a sign-in that cannot run. GROK_VERSION= (empty) leaves Grok out on
# purpose.
ARG GROK_VERSION=1.0.41
RUN if [ -n "$GROK_VERSION" ]; then \
      mkdir -p /tmp/grok-install \
      && curl -fsSL https://x.ai/cli/install.sh -o /tmp/grok-install/install.sh \
      && HOME=/tmp/grok-install PATH="/tmp/grok-install/.grok/bin:$PATH" bash /tmp/grok-install/install.sh "$GROK_VERSION" \
      && install -m 0755 "$(readlink -f /tmp/grok-install/.grok/bin/grok)" /usr/local/bin/grok \
      && HOME=/tmp/grok-install grok --version | grep -qF "grok $GROK_VERSION " \
      && rm -rf /tmp/grok-install; \
    fi
# Engine CLIs baked into the image (space-separated npm packages). The publish
# job passes each one's current version, or names only and today's date as
# ENGINES_CACHE_TAG when it cannot look them up. Build-time CLI caches must
# not end up in the image or a customer's volume.
ARG CLOUD_HOME_ENGINES="@anthropic-ai/claude-code @openai/codex"
ARG ENGINES_CACHE_TAG=""
RUN --mount=type=cache,target=/tmp/npm-cache \
  set -eu; echo "engines: ${CLOUD_HOME_ENGINES:-none} ${ENGINES_CACHE_TAG}"; \
  for pkg in $CLOUD_HOME_ENGINES; do \
    script_pkg="${pkg%@*}"; [ -n "$script_pkg" ] || script_pkg="$pkg"; \
    HOME=/tmp/omb-build-home npm install -g --cache /tmp/npm-cache --allow-scripts="$script_pkg" "$pkg"; \
  done; \
  rm -rf /tmp/omb-build-home /tmp/node-compile-cache
COPY deploy/fly/Caddyfile /app/cloud/Caddyfile
# The root supervisor runs /app's code and hands the server its secrets, so
# no file there may be one `maus` can change: unlike the server image's, these
# copies stay root's. Only the /data volume is maus's; the launcher refuses to
# start otherwise (codeTrustProblem), and this check refuses to build.
# DuckDB and resvg change on a version bump, not per commit: beneath the app files.
COPY --from=build /src/dist-native/duckdb ./duckdb-platforms
RUN ln -s "duckdb-platforms/linux-$(node -p process.arch)" duckdb
# The licence files, with the app and beneath it: in the shared runtime stage
# they sat beneath Caddy, Grok and the engines, so a licence edit re-pulled them.
COPY --from=build /src/LICENSE /src/LICENSING.md /src/NOTICE ./
COPY --from=build /src/third_party/openmausbot/LICENSE ./third_party/openmausbot/LICENSE
COPY --from=build /src/dist-server ./dist-server
COPY --from=network-build /out/hattera-network ./network/hattera-network
COPY --from=network-build /out/THIRD_PARTY_NOTICES.txt ./network/THIRD_PARTY_NOTICES.txt
COPY --from=build /src/dist ./dist
COPY --from=build /src/package.json ./package.json
RUN export HOME=/tmp/omb-build-home \
 && chmod go-w /app/cloud /app/cloud/Caddyfile \
 && caddy version \
 && OMB_CLOUD_PUBLIC_HOST=validate.fly.dev caddy validate --config /app/cloud/Caddyfile --adapter caddyfile \
 && test -f /app/dist-server/cloud-home-start.js \
 && untrusted="$(find /app /usr/local/bin/caddy \( ! -user root -o ! -type l -perm /022 \) -print)" \
 && if [ -n "$untrusted" ]; then echo "not root's, or writable by others:" >&2; echo "$untrusted" >&2; exit 1; fi \
 && rm -rf /tmp/omb-build-home
ENV HOME=/data
VOLUME ["/data"]
EXPOSE 8080
# Fly uses the checks in fly.toml; this one serves a plain `docker run`.
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
  CMD curl -sf http://127.0.0.1:8080/api/health | grep -q openmausbot || exit 1
# Starts as root: hands a fresh volume to `maus`, runs the server and the edge
# as `maus`, and hands the server its secrets over a pipe, never an
# environment `maus` could read (server/cloud-home-start.ts). It runs only
# root's code from the image, never anything on the volume.
USER root
CMD ["node", "/app/dist-server/cloud-home-start.js"]

# The self-hosted server, last so a plain `docker build .` builds it.
FROM runtime AS server
LABEL org.opencontainers.image.title="Hattera" org.opencontainers.image.source="https://github.com/Msalways/hattera"
# Optional engine CLIs baked into the image (space-separated npm packages).
ARG ENGINES=""
RUN --mount=type=cache,target=/tmp/npm-cache \
  set -eu; for pkg in $ENGINES; do \
    script_pkg="${pkg%@*}"; [ -n "$script_pkg" ] || script_pkg="$pkg"; \
    HOME=/tmp/omb-build-home npm install -g --cache /tmp/npm-cache --allow-scripts="$script_pkg" "$pkg"; \
  done; \
  rm -rf /tmp/omb-build-home /tmp/node-compile-cache
COPY --from=build --chown=maus:maus /src/dist-native/duckdb ./duckdb-platforms
RUN ln -s "duckdb-platforms/linux-$(node -p process.arch)" duckdb
COPY --from=build --chown=maus:maus /src/LICENSE /src/LICENSING.md /src/NOTICE ./
COPY --from=build --chown=maus:maus /src/third_party/openmausbot/LICENSE ./third_party/openmausbot/LICENSE
COPY --from=build --chown=maus:maus /src/dist-server ./dist-server
COPY --from=network-build /out/hattera-network ./network/hattera-network
COPY --from=network-build /out/THIRD_PARTY_NOTICES.txt ./network/THIRD_PARTY_NOTICES.txt
COPY --from=build --chown=maus:maus /src/dist ./dist
COPY --from=build --chown=maus:maus /src/package.json ./package.json
# The default launcher starts Caddy on Render and only the server in local
# Compose, which has its own Caddy service.
COPY --from=edge /caddy /usr/local/bin/caddy
COPY deploy/render/Caddyfile ./render/Caddyfile
COPY deploy/render/start.mjs ./render/start.mjs
ENV HOME=/data
VOLUME ["/data"]
USER maus
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -sf http://127.0.0.1:8799/api/health | grep -q openmausbot || exit 1
# The launcher runs dist-server/index.js and starts it again when it asks to
# (a copied workspace committing, server/restart.ts), so the container, and a
# Caddy sharing its network, stays up through that restart.
CMD ["node", "/app/render/start.mjs"]
