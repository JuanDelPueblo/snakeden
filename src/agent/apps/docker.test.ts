import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { get } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAppEngine, type EngineOptions } from "./engine.ts";
import { layoutOf } from "./layout.ts";
import { readPlainly } from "./plain-reader.ts";
import { allIn, type AppFiles, read, TestRepo } from "./test-machine.ts";
import type { AppEngine } from "./types.ts";

// With a real Docker, as root:
//
//   DOCKER_TEST=1 bun test src/agent/apps/docker.test.ts
//
// It needs sops, age-keygen and mkfs.btrfs. Everything made in Docker is called "dentest-...", except for
// the network "proxy". DOCKER_SOCKET names another socket, and with RESTART_DOCKER, a command that restarts
// Docker, it also plays a restart of the machine.
const isWanted = process.env.DOCKER_TEST === "1";
const socket = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
/** Restarts Docker, for whoever has one that nobody else uses. */
const restartDocker = process.env.RESTART_DOCKER;
const traefikPort = 14_433;
const app = "dentest-wiki";
const traefik = "dentest-traefik";
const silent = "dentest-silent";

const docker = (...command: string[]) => must("docker", ...command);

function must(...command: string[]): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(command, {
    env: { ...process.env, DOCKER_HOST: `unix://${socket}` },
  });
  if (exitCode !== 0) {
    throw new Error(`${command.join(" ")}: ${stderr.toString()}`);
  }
  return stdout.toString().trim();
}

/** What nobody should have to think about in a password. */
const password = `a$b $$c \${HOME} "d" 'e' \\f \\\\g #h \`i\` =é`;
const longSecret = "first line\nsecond $line\n";

const start = `#!/bin/sh
# Plays a program with a database that only newer versions can read.
own=$(cat /version)
written=$(cat /data/written-by 2>/dev/null || echo 0)
echo "version $own finds data of $written"
[ "$written" -le "$own" ] || exit 1
echo "$own" > /data/written-by
mkdir -p /www
cp /proc/self/environ /www/environ
cp /version /page /secret /www/
[ -e /broken ] && exit 1
exec httpd -f -p 80 -h /www
`;

type Version = {
  number: number;
  isBroken?: boolean;
  page?: string;
  secret?: string;
  more?: AppFiles;
};
const images = ["busybox:1.36.1", "busybox:1.37.0"];
const otherImage =
  "busybox:1.35.0@sha256:98ad9d1a2be345201bb0709b0d38655eb1b370145c7d94ca1fe9c421f76e245a";

function wiki({
  number,
  isBroken,
  page = "a page",
  secret = longSecret,
  more,
}: Version): AppFiles {
  const broken = isBroken ? '"./version:/broken:ro",' : "";
  return {
    "compose.yaml": `services:
  web:
    image: ${images[number % 2]}
    restart: unless-stopped
    init: true
    command: sh /start.sh
    environment: { PASSWORD: "\${PASSWORD}" }
    env_file: ["\${APP_SECRETS}/.env"]
    volumes: [${broken} "\${APP_DATA}/data:/data", "./start.sh:/start.sh:ro", "./version:/version:ro", "./page:/page:ro", "\${APP_SECRETS}/secret:/secret:ro"]
    networks: { default: {}, proxy: { aliases: [${app}] } }
    depends_on: { migrate: { condition: service_completed_successfully } }
    healthcheck: { test: "wget -qO /dev/null http://127.0.0.1/version", interval: 1s, retries: 30 }
  migrate:
    image: ${images[number % 2]}
    command: echo nothing to do
  user:
    image: ${images[0]}
    user: "1234:1234"
    restart: always
    init: true
    command: sh -c "touch /own/file && exec sleep 100000"
    volumes: ["\${APP_DATA}/own/deep:/own"]
  clean:
    image: ${images[0]}
    profiles: [job]
    command: sh -c "echo cleaned; exit $\{CODE:-0}"
networks: { proxy: { external: true } }
`,
    "start.sh": start,
    version: `${number}\n`,
    page: `${page}\n`,
    "traefik.yaml": `http:
  routers:
    wiki: { rule: "Host(\`wiki.example.com\`)", service: wiki }
  services:
    wiki: { loadBalancer: { servers: [{ url: "http://${app}:80" }] } }
`,
    "secrets.env": encrypt(`PASSWORD=${password}\n`, "dotenv"),
    "secrets/secret": encrypt(secret, "binary"),
    "app.toml": `[secret_files]\nsecret = "1234:1234"\n`,
    ...more,
  };
}

let folder: string;
let recipient: string;

function encrypt(text: string, type: "dotenv" | "binary"): string {
  const file = join(folder, "plain");
  writeFileSync(file, text);
  const types = ["--input-type", type, "--output-type"];
  const output = type === "binary" ? "json" : "dotenv";
  return must("sops", "encrypt", "--age", recipient, ...types, output, file);
}

/** Asks Traefik for a page of the wiki, as a browser would. */
const ask = (path: string) =>
  new Promise<string>((resolve, reject) => {
    const host = "wiki.example.com";
    const request = get(
      {
        ...{ host: "127.0.0.1", port: traefikPort, path, agent: false },
        ...{ servername: host, headers: { host }, rejectUnauthorized: false },
      },
      (response) => {
        const parts: Buffer[] = [];
        response.on("data", (part: Buffer) => parts.push(part));
        response.on("end", () => resolve(Buffer.concat(parts).toString()));
      },
    );
    request.on("error", reject);
  });

const stopApps = () => {
  for (const project of [app, traefik, silent]) {
    const label = `label=com.docker.compose.project=${project}`;
    const ids = docker("ps", "--all", "--quiet", "--filter", label);
    if (ids) docker("rm", "--force", ...ids.split("\n"));
    const networks = docker("network", "ls", "--quiet", "--filter", label);
    if (networks) docker("network", "rm", ...networks.split("\n"));
  }
};

describe.skipIf(!isWanted)("with a real Docker", () => {
  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), "apps-docker-"));
    must("age-keygen", "-o", join(folder, "key"));
    recipient = must("age-keygen", "-y", join(folder, "key"));
    stopApps();
    for (const image of [...images, "traefik:v3.6"]) {
      if (!docker("images", "--quiet", image)) docker("pull", image);
    }
  }, 120_000);
  afterAll(() => {
    stopApps();
    rmSync(folder, { recursive: true, force: true });
  });

  describe.each(["btrfs", "copies"])("on a disk with %s", (kind) => {
    /** For what takes long and doesn't depend on the disk. */
    const testOnce = kind === "btrfs" ? test : test.skip;
    let root: string;
    let repo: TestRepo;
    let options: Omit<EngineOptions, "readApp">;
    let engine: AppEngine;

    const startEngine = () => {
      engine = createAppEngine({
        ...options,
        readApp: readPlainly,
        firewall: { open: async () => {} },
      });
      return engine;
    };
    const deploy = async (version: Version) =>
      await engine.deploy(app, repo.save(app, wiki(version)));
    const report = async () =>
      (await engine.list()).find(({ id }) => id === app)!;
    const data = () =>
      read(join(layoutOf(root).app(app).data, "data/written-by"));

    beforeAll(() => {
      const place = join(folder, kind);
      mkdirSync(place);
      if (kind === "btrfs") {
        const image = join(folder, "disk");
        must("truncate", "--size", "2G", image);
        must("mkfs.btrfs", "--quiet", image);
        must("mount", "-o", "loop", image, place);
      }
      root = join(place, "snakeden");
      repo = new TestRepo(join(folder, `config-${kind}`));
      options = {
        machine: "home",
        repo: { url: repo.folder },
        keyFile: join(folder, "key"),
        ...{ root, socket },
        traefik: { host: "127.0.0.1", port: traefikPort },
        leastFreeBytes: 0,
        timing: {
          limitMs: 12_000,
          steadyMs: 800,
          crashingMs: 3_000,
          everyMs: 200,
        },
      };
      startEngine();
    });
    afterAll(() => {
      stopApps();
      if (kind === "btrfs") must("umount", join(folder, kind));
    });

    test("Traefik and an app behind it", async () => {
      const commit = repo.save(traefik, {
        "compose.yaml": `services:
  traefik:
    image: traefik:v3.6
    restart: unless-stopped
    command:
      - --entrypoints.websecure.address=:443
      - --entrypoints.websecure.http.tls=true
      - --providers.file.directory=/apps
    ports: ["127.0.0.1:${traefikPort}:443"]
    volumes: ["${layoutOf(root).traefik}:/apps:ro"]
    networks: [proxy]
networks: { proxy: { external: true } }
`,
      });
      await engine.deploy(traefik, commit);
      await deploy({ number: 1 });
      expect(await ask("/version")).toBe("1\n");
      expect(await ask("/secret")).toBe(longSecret);
      const environment = (await ask("/environ")).split("\0");
      expect(environment).toContain(`PASSWORD=${password}`);
      expect(await report()).toMatchObject({
        state: "running",
        services: [
          { name: "clean", role: "job", state: "stopped" },
          { name: "migrate", role: "once", state: "done" },
          { name: "user", role: "service", state: "running" },
          { name: "web", role: "service", version: "1.37.0", state: "running" },
        ],
      });
      const own = join(layoutOf(root).app(app).data, "own/deep");
      expect(statSync(own).uid).toBe(1234);
      const inode = statSync(layoutOf(root).app(app).data).ino;
      if (kind === "btrfs") expect(inode).toBe(256);
    }, 120_000);

    test("a file or a secret alone reaches the containers", async () => {
      await deploy({ number: 1, page: "another page" });
      expect(await ask("/page")).toBe("another page\n");
      const secret = "another secret";
      await deploy({ number: 1, page: "another page", secret });
      expect(await ask("/secret")).toBe(secret);
    }, 60_000);

    test("an update, one that doesn't work, and the way back", async () => {
      await deploy({ number: 2 });
      expect(await ask("/version")).toBe("2\n");
      await expect(deploy({ number: 3, isBroken: true })).rejects.toThrow(
        /^web .* The version before runs again, with its data from before\.$/,
      );
      expect(await ask("/version")).toBe("2\n");
      expect(data()).toBe("2\n");
      const failed = await engine.logs(app, { of: "failed", service: "web" });
      expect(failed.map(({ text }) => text)).toContain(
        "version 3 finds data of 2",
      );

      const before = (await report()).snapshots[0]!;
      const { snapshot } = await engine.undo(app, before.id);
      expect(await ask("/version")).toBe("1\n");
      expect(data()).toBe("1\n");
      await engine.undo(app, snapshot!);
      expect(await ask("/version")).toBe("2\n");
      expect(data()).toBe("2\n");
    }, 180_000);

    testOnce(
      "an address that leads nowhere",
      async () => {
        const file = wiki({ number: 2 })["traefik.yaml"]!;
        const more = { "traefik.yaml": file.replace(":80", ":81") };
        await expect(deploy({ number: 2, more })).rejects.toThrow(
          "Traefik can't reach this app for wiki.example.com.",
        );
        expect(await ask("/version")).toBe("2\n");
      },
      60_000,
    );

    testOnce(
      "an app that answers as Traefik does without the app",
      async () => {
        // Any program in Go can say "404 page not found", such as another Traefik.
        const commit = repo.save(silent, {
          "compose.yaml": `services:
  web:
    image: traefik:v3.6
    command: --entrypoints.web.address=:80
    networks: { proxy: { aliases: [${silent}] } }
networks: { proxy: { external: true } }
`,
          "traefik.yaml": `http:
  routers:
    silent: { rule: "Host(\`silent.example.com\`)", service: silent }
  services:
    silent: { loadBalancer: { servers: [{ url: "http://${silent}:80" }] } }
`,
        });
        await engine.deploy(silent, commit);
        await engine.remove(silent, { keepData: false });
      },
      60_000,
    );

    testOnce(
      "a service and an image that nobody needs any more go away",
      async () => {
        const file = wiki({ number: 2 })["compose.yaml"]!;
        const isThere = () => docker("images", "--all", "--digests");
        const other = file.replace(/(?<=user:\n {4}image: ).*/, otherImage);
        await deploy({ number: 2, more: { "compose.yaml": other } });
        expect(isThere()).toContain(otherImage.split("@")[1]!);
        const compose = file.replace(/\n {2}user:[^]*?(?=\n {2}clean:)/, "");
        await deploy({ number: 2, more: { "compose.yaml": compose } });
        const names = docker("ps", "--all", "--format", "{{.Names}}");
        expect(names).toContain(`${app}-web-1`);
        expect(names).not.toContain(`${app}-user-1`);
        await deploy({ number: 2 });
        expect(isThere()).not.toContain(otherImage.split("@")[1]!);
      },
      60_000,
    );

    test("data that a snapshot wouldn't have is never at risk", async () => {
      const { data } = layoutOf(root).app(app);
      const place = join(data, "own/films");
      mkdirSync(place);
      must("mount", "-t", "tmpfs", "none", place);
      writeFileSync(join(place, "film"), "");
      const why = `Something is mounted at ${place}`;
      await expect(deploy({ number: 3 })).rejects.toThrow(why);
      expect(allIn(place)).toEqual(["film"]);
      must("umount", place);
      if (kind === "btrfs") {
        must("btrfs", "subvolume", "create", join(place, "deep"));
        await expect(deploy({ number: 3 })).rejects.toThrow("subvolumes in");
        must("btrfs", "subvolume", "delete", join(place, "deep"));
      }
      expect(await ask("/version")).toBe("2\n");
    }, 60_000);

    testOnce(
      "logs, an automation, use and what changes outside",
      async () => {
        const lines = await engine.logs(app, { service: "web", lines: 5 });
        expect(lines).toMatchObject([
          { service: "web", text: "version 2 finds data of 2" },
        ]);
        expect(Date.now() - Date.parse(lines[0]!.at!)).toBeLessThan(60_000);
        await engine.runJob(app, "clean");
        expect(await engine.logs(app, { of: { job: "clean" } })).toMatchObject([
          ...(await engine.logs(app, { of: { job: "clean" } })).slice(0, -1),
          { text: "cleaned" },
        ]);
        const usage = (await engine.usage())[app]!;
        expect(usage.memoryBytes).toBeGreaterThan(10_000);
        expect((await engine.usage())[app]!.cores).toBeGreaterThanOrEqual(0);

        const ended = new AbortController();
        let stoppedAt = 0;
        await engine.watch((apps) => {
          const state = apps.find(({ id }) => id === app)!.state;
          if (state === "running" && !stoppedAt) {
            stoppedAt = Date.now();
            docker("stop", "--time", "1", `${app}-web-1`);
            stoppedAt = Date.now();
          } else if (state === "partial") {
            ended.abort();
          }
        }, ended.signal);
        expect(Date.now() - stoppedAt).toBeLessThan(2_000);
        await engine.start(app);
        expect(await ask("/version")).toBe("2\n");
      },
      60_000,
    );

    /** Lets another process change the app and be killed, and answers with where that was. */
    const die = (work: object, point: number | string): string => {
      const child = Bun.spawnSync([
        process.execPath,
        join(import.meta.dir, "test-child.ts"),
        JSON.stringify({ options, app, point, ...work }),
      ]);
      return child.stdout.toString().trim();
    };

    /** The app is whole, whichever version it is. */
    const expectWhole = async (numbers: number[]) => {
      const now = await ask("/version");
      expect(numbers.map((one) => `${one}\n`)).toContain(now);
      expect(data()).toBe(now);
      const { state, problem } = await report();
      expect({ state, problem }).toEqual({
        state: "running",
        problem: undefined,
      });
      const paths = layoutOf(root).app(app);
      expect(read(join(paths.folder, "version"))).toBe(now);
      for (const path of [
        paths.nextData,
        paths.nextFolder,
        paths.nextSecrets,
      ]) {
        expect(existsSync(path)).toBe(false);
      }
      expect(JSON.parse(readFileSync(paths.state, "utf8")).change).toBe(
        undefined,
      );
      return Number(now);
    };

    testOnce(
      "a kill at every point of an update that works",
      async () => {
        let number = 2;
        const seen = new Set<string>();
        for (let point = 1; ; point++) {
          const commit = repo.save(app, wiki({ number: number + 1 }));
          const where = die({ commit }, point);
          await startEngine().recover();
          const now = await expectWhole([number, number + 1]);
          if (where === "over") break;
          seen.add(where);
          // Only what had proven itself before may stay.
          const isDone = ["proven", "tidy"].includes(where);
          expect(now, where).toBe(isDone ? number + 1 : number);
          number = now;
        }
        expect(seen).toContain("switching");
        expect(seen).toContain("up");
      },
      300_000,
    );

    testOnce(
      "a kill at each point of the way back",
      async () => {
        const number = Number(await ask("/version"));
        for (const point of ["stopped", "restored", "written down"]) {
          const version = { number: number + 1, isBroken: true };
          const commit = repo.save(app, wiki(version));
          expect(die({ commit }, `back: ${point}`)).toBe(`back: ${point}`);
          await startEngine().recover();
          await expectWhole([number]);
        }
      },
      120_000,
    );

    test("a kill at any other moment", async () => {
      let number = Number(await ask("/version"));
      for (const wait of [50, 300, 700, 1500]) {
        const commit = repo.save(app, wiki({ number: number + 1 }));
        die({ commit }, -wait);
        await startEngine().recover();
        number = await expectWhole([number, number + 1]);
      }
    }, 120_000);

    (restartDocker ? testOnce : test.skip)(
      "a restart of the machine in the middle of a change",
      async () => {
        const number = Number(await ask("/version"));
        const commit = repo.save(app, wiki({ number: number + 1 }));
        expect(die({ commit }, "up")).toBe("up");
        must("sh", "-c", restartDocker!);
        // Docker has started the new version by itself.
        expect(data()).toBe(`${number + 1}\n`);
        await startEngine().recover();
        expect(await expectWhole([number])).toBe(number);

        // Somebody has stopped it, so nothing starts it again.
        await engine.stop(app);
        must("sh", "-c", restartDocker!);
        await startEngine().recover();
        expect((await report()).state).toBe("stopped");
        await engine.start(app);
        await expectWhole([number]);
      },
      300_000,
    );

    test("nothing is left of a removed app but its data", async () => {
      const { message } = await engine.remove(app, { keepData: true });
      const kept = /^Its data is in (.*) now\.$/.exec(message!)![1]!;
      expect(allIn(kept)).toContain("data/written-by");
      await deploy({ number: 1 });
      await engine.remove(app, { keepData: false });
      await engine.remove(traefik, { keepData: false });
      const names = docker("ps", "--all", "--format", "{{.Names}}");
      expect(names).not.toContain("dentest");
      for (const place of ["apps", "cache", "secrets", "deployed"]) {
        expect(allIn(join(root, place))).toEqual([]);
      }
    }, 120_000);
  });
});
