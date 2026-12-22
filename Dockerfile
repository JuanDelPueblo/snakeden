FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY . .
RUN bun run build

# The program for the machines. Bun on Alpine can only build it for Alpine, and the machines run Debian.
FROM oven/bun:1.5.0-debian@sha256:5093ee12bc622d7a9bff71ead39a6f248e68d4161646ed6a208daa9464464709 AS helper
WORKDIR /app
COPY package.json tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
# Without the secret, as in a pull request, the program isn't signed.
RUN --mount=type=secret,id=helper_release_key \
  HELPER_RELEASE_KEY="$(cat /run/secrets/helper_release_key 2>/dev/null || true)" \
  bun scripts/build-helper.ts

FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS den
LABEL org.opencontainers.image.source=https://github.com/JuanDelPueblo/snakeden
LABEL org.opencontainers.image.licenses=GPL-3.0-or-later
WORKDIR /app
COPY LICENSE ./
COPY --from=build /app/dist ./dist
COPY --from=helper /app/dist/helper ./dist/helper
# A new volume at /data takes over this owner.
RUN mkdir /data && chown bun:bun /data
ENV NODE_ENV=production
USER bun
EXPOSE 4400
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --start-interval=1s \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-4400}/api/health"
ENTRYPOINT ["bun", "dist/main.js"]

# What setup.sh starts. It runs as root, because it uses Docker and writes to /etc/snakeden.
FROM den AS setup
USER root
RUN apk add --no-cache docker-cli docker-cli-compose git
HEALTHCHECK NONE
ENTRYPOINT ["bun", "dist/setup.js"]

# Last, so that a build without a target makes the den.
FROM den
