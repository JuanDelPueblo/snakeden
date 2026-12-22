FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY . .
RUN bun run build

FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS den
LABEL org.opencontainers.image.source=https://github.com/JuanDelPueblo/snakeden
LABEL org.opencontainers.image.licenses=GPL-3.0-or-later
WORKDIR /app
COPY --from=build /app/dist ./dist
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
