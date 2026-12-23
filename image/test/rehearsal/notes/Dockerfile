FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645
# A large project needs about this much memory for its build.
RUN bun -e 'console.log(Buffer.alloc(1500 * 2 ** 20, 1).length)'
COPY server.ts release.json /app/
RUN mkdir /data && chown 1000:1000 /data
USER 1000:1000
HEALTHCHECK --interval=5s --start-period=20s --start-interval=1s CMD wget -q -O /dev/null http://127.0.0.1:8080/api/health
CMD ["bun", "/app/server.ts"]
