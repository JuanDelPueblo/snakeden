FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY . .
RUN bun run build

# The program for the machines. Bun on Alpine can only build it for Alpine, and the machines have another C library.
FROM oven/bun:1.5.0-debian@sha256:5093ee12bc622d7a9bff71ead39a6f248e68d4161646ed6a208daa9464464709 AS agent
WORKDIR /app
COPY package.json bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY scripts ./scripts
COPY src ./src
# The version of this image, such as 0.1.123, and the commit. `snakeden setup` installs a den from them,
# and a machine takes a program only when the last number of its version is higher.
ARG SNAKEDEN_VERSION=
ARG SNAKEDEN_COMMIT=
# Without the secret, as in a pull request, the program isn't signed.
RUN --mount=type=secret,id=agent_release_key \
  AGENT_RELEASE_KEY="$(cat /run/secrets/agent_release_key 2>/dev/null || true)" \
  bun scripts/build-agent.ts

FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645
LABEL org.opencontainers.image.source=https://github.com/JuanDelPueblo/snakeden
LABEL org.opencontainers.image.licenses=GPL-3.0-or-later
WORKDIR /app
COPY LICENSE ./
COPY --from=build /app/dist ./dist
COPY --from=agent /app/dist/agent ./dist/agent
# A new volume at /data takes over this owner.
RUN mkdir /data && chown bun:bun /data
ENV NODE_ENV=production
USER bun
EXPOSE 4400
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --start-interval=1s \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-4400}/api/health"
ENTRYPOINT ["bun", "dist/main.js"]
