import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkSpace,
  otherWriter,
  removeOldBackups,
  sourcesOf,
} from "./backup.ts";
import type { Mount } from "./compose.ts";
import { container, fakeDocker } from "./fake-docker.ts";

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "backup-"));
});
afterEach(() => rm(folder, { recursive: true, force: true }));

const mount = (Source: string, Destination: string, RW = true): Mount =>
  Source.startsWith("/")
    ? { Type: "bind", Source, Destination, RW }
    : { Type: "volume", Name: Source, Source: "/var/lib", Destination, RW };

test("copies the data of Komodo, but nothing of the apps or the machine", () => {
  const sources = sourcesOf(
    [
      container("komodo-mongo-1", {
        image: "mongo:8.0",
        mounts: [
          mount("mongo-data", "/data/db"),
          mount("/srv/config", "/data/configdb"),
        ],
      }),
      container("komodo-core-1", {
        image: "ghcr.io/moghtech/komodo-core:2.3.4",
        mounts: [
          mount("keys", "/config/keys"),
          mount("/etc/snakeden/backups/komodo-daily", "/backups"),
          mount("/opt/komodo/core.config.toml", "/config/config.toml", false),
        ],
      }),
      container("komodo-periphery-1", {
        image: "ghcr.io/moghtech/komodo-periphery:2.3.4",
        environment: { PERIPHERY_ROOT_DIRECTORY: "/opt/apps" },
        mounts: [
          mount("keys", "/config/keys"),
          mount("/var/run/docker.sock", "/var/run/docker.sock"),
          mount("/proc", "/proc"),
          mount("/opt/apps", "/opt/apps"),
          mount("/etc/komodo", "/etc/komodo"),
          mount("/", "/host"),
          mount("apps", "/opt/apps/volumes"),
        ],
      }),
    ],
    "/etc/snakeden",
  );
  expect(sources).toEqual([
    { type: "volume", from: "mongo-data", file: "1.tar" },
    { type: "bind", from: "/srv/config", file: "2.tar" },
    { type: "volume", from: "keys", file: "3.tar" },
  ]);
});

test("copies what Komodo keeps in /etc/komodo, but not the apps there or the logs of the machine", () => {
  const sources = sourcesOf(
    [
      container("komodo-mongo-1", {
        image: "mongo:8.0",
        mounts: [
          mount("/etc/komodo/database", "/data/db"),
          mount("/etc/localtime", "/etc/localtime"),
        ],
      }),
      container("komodo-core-1", {
        image: "ghcr.io/moghtech/komodo-core:2.3.4",
        mounts: [
          mount("/etc/komodo", "/etc/komodo"),
          mount("/var/log", "/var/log"),
        ],
      }),
    ],
    "/etc/snakeden",
  );
  expect(sources).toEqual([
    { type: "bind", from: "/etc/komodo/database", file: "1.tar" },
  ]);
});

test("copies a folder inside another one only once", () => {
  const traefik = container("traefik-traefik-1", {
    mounts: [
      mount("/srv/traefik", "/data"),
      mount("/srv/traefik/logs", "/logs"),
      mount("/srv/traefik-2", "/more"),
    ],
  });
  expect(sourcesOf([traefik], "/etc/snakeden")).toEqual([
    { type: "bind", from: "/srv/traefik", file: "1.tar" },
    { type: "bind", from: "/srv/traefik-2", file: "2.tar" },
  ]);
});

test("finds a running container of something else that writes to the same data", async () => {
  const find = (
    mounts: Mount[],
    settings: { running?: boolean; project?: string } = {},
  ) =>
    otherWriter(
      fakeDocker([container("logs-reader-1", { mounts, ...settings })]),
      "traefik",
      [
        { type: "volume", from: "logs", file: "1.tar" },
        { type: "bind", from: "/srv/traefik", file: "2.tar" },
      ],
    );
  expect(await find([mount("logs", "/logs")])).toBe("logs-reader-1");
  expect(await find([mount("/srv/traefik/a", "/a")])).toBe("logs-reader-1");
  expect(await find([mount("logs", "/logs", false)])).toBeUndefined();
  expect(
    await find([mount("logs", "/logs")], { running: false }),
  ).toBeUndefined();
  expect(
    await find([mount("logs", "/logs")], { project: "traefik" }),
  ).toBeUndefined();
  // Many containers see much of the machine, for example to back it up.
  expect(await find([mount("/srv", "/srv")])).toBeUndefined();
});

test("stops when there isn't enough space, or when nobody knows", async () => {
  const check = (out: string) =>
    checkSpace(
      { run: async () => ({ code: 0, out, error: "" }) },
      "image",
      folder,
      [{ type: "volume", from: "keys", file: "1.tar" }],
    );
  const disk = (free: number) => `/dev/vda 264212084 18971556 ${free} 26% /v\n`;
  await check(`1000000\ttotal\n${disk(2_000_000)}`);
  await expect(check(`1000000\ttotal\n${disk(1_000_000)}`)).rejects.toThrow(
    "it needs 1.1 GB, and 1.0 GB is free",
  );
  await expect(check("")).rejects.toThrow("There isn't enough space");
});

test("keeps the newest five backups of updates and all others", async () => {
  const parent = join(folder, "backups/komodo");
  for (const day of [1, 2, 3, 4, 5, 6, 7, 8]) {
    await mkdir(join(parent, `2026-01-0${day}`), { recursive: true });
    // The first and the last weren't made by an update.
    if (day > 1 && day < 8) {
      await Bun.write(join(parent, `2026-01-0${day}`, "update.json"), "{}");
    }
  }
  await removeOldBackups(folder, "komodo");
  expect((await readdir(parent)).sort()).toEqual(
    [1, 3, 4, 5, 6, 7, 8].map((day) => `2026-01-0${day}`),
  );
});
