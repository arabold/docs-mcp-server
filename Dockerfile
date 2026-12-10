# Base stage with build dependencies
FROM node:22-trixie-slim AS base

WORKDIR /app

# Install build dependencies for native modules (better-sqlite3, tree-sitter, etc.)
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
  python3 \
  make \
  g++ \
  && rm -rf /var/lib/apt/lists/*

# Build stage
FROM base AS builder

# Accept build argument for PostHog API key
ARG POSTHOG_API_KEY
ENV POSTHOG_API_KEY=$POSTHOG_API_KEY

# Copy package files
COPY package*.json ./

# Install all dependencies (including dev dependencies for building)
RUN npm ci

# Drop the musl-linked native builds. npm selects platform packages by `os`
# and `cpu`; it only filters on `libc` when the lockfile records that field,
# which npm 10 does not write. Both the glibc and musl variants therefore get
# installed, and on this Debian base the musl ones can never load. Pruning
# them keeps ~190 MB of dead binaries (over half of it `@xberg-io/xberg`)
# out of the runtime image.
RUN find node_modules -maxdepth 3 -type d -name '*-linux-*-musl' -prune -exec rm -rf {} +

# Copy source code
COPY . .

# Build application
RUN npm run build

# Drop all dev dependencies (release tooling, test runners, linters and
# everything only they pull in) so the production stage below copies a
# production-only tree instead of the entire development install.
RUN npm prune --omit=dev

# `npm prune` reifies the tree and can restore the musl variants removed
# above, so the musl prune runs once more, now on the pruned tree.
RUN find node_modules -maxdepth 3 -type d -name '*-linux-*-musl' -prune -exec rm -rf {} +

# Production stage
FROM base AS production

# Set environment variables for Playwright
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
ENV PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium

# Install Chromium from apt-get
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
  chromium \
  && rm -rf /var/lib/apt/lists/*

# Copy package files and database
COPY package*.json .
COPY db db

# Copy built files from builder
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/public ./public
COPY --from=builder /app/dist ./dist

# Set data directory for the container
ENV DOCS_MCP_STORE_PATH=/data
ENV XDG_CONFIG_HOME=/config
# SQLite writes its temporary files, such as the copy VACUUM makes of the whole
# store, next to the store on the volume instead of the container's /tmp,
# which may be too small. It unlinks them as soon as it opens them.
ENV SQLITE_TMPDIR=/data

# Create the writable runtime directories and hand ownership to the
# unprivileged `node` user that ships with the base image (uid 1000).
# Group 0 gets the owner's permissions so that OpenShift, which runs the
# image with a random uid but always with group 0, can write them too.
# `/app` is intentionally left root-owned so the runtime user cannot
# tamper with code or `node_modules` if it is ever compromised.
RUN mkdir -p /data /config \
  && chown node:0 /data /config \
  && chmod g=u /data /config

# Define volumes
VOLUME /data
VOLUME /config

# Expose the default port of the application
EXPOSE 6280
ENV PORT=6280
ENV HOST=0.0.0.0
ENV DOCS_MCP_PROTOCOL=http

# Drop privileges before running the app. Named Docker volumes inherit
# this ownership automatically; if you bind-mount a host directory onto
# /data or /config instead, it must be writable by uid 1000 — e.g.
# `chown 1000:1000 ./data` or `docker run --user "$(id -u):$(id -g)"`.
USER node

# Set the command to run the application
ENTRYPOINT ["node", "--enable-source-maps", "dist/index.js"]
