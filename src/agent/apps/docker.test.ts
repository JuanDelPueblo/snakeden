import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { get } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { denNetworkRange, sharedNetworkRange } from "../../config/compose.ts";
import { keyFileIn, newAgeKey, saveAgeKey } from "../age-key.ts";
import { connectDocker } from "../docker/docker.ts";
import { readSpace } from "../disk-space.ts";
import { run } from "../run.ts";
import { UsageReader } from "../usage.ts";
import { createAppEngine, type EngineOptions } from "./engine.ts";
import { layoutOf } from "./layout.ts";
import { allIn, type AppFiles, read, TestRepo } from "./test-machine.ts";
import type { AppEngine } from "./types.ts";
import { Volumes } from "./volumes.ts";

// With a real Docker, as root:
//
//   DOCKER_TEST=1 bun test src/agent/apps/docker.test.ts
//
// With "btrfs", "copies" or "kills" in place of 1, only that part runs, for example on machines of its own.
// It needs sops and mkfs.btrfs. Everything made in Docker is called "dentest-...", except for
// the networks "proxy" and "den". DOCKER_SOCKET names another socket, and with RESTART_DOCKER, a command that restarts
// Docker, it also plays a restart of the machine.
const wanted = process.env.DOCKER_TEST;
const parts = ["btrfs", "copies", "kills"] as const;
const socket = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
/** Restarts Docker, for whoever has one that nobody else uses. */
const restartDocker = process.env.RESTART_DOCKER;
const traefikPort = 14_433;
const app = "dentest-wiki";
const traefik = "dentest-traefik";
const silent = "dentest-silent";
const moved = "dentest-moved";
const registry = "127.0.0.1:14500";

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
    pre_stop: [{ command: sh -c "echo bye >> /own/file" }]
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
    "app.toml": `owner = "1234:1234"

[[job]]
name = "Clean up"
service = "clean"

[secret_files]
secret = "1234:1234"
`,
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
        if (response.statusCode !== 200) {
          response.resume();
          reject(
            new Error(
              `Traefik returned HTTP ${response.statusCode} for ${path}.`,
            ),
          );
          return;
        }
        const parts: Buffer[] = [];
        response.on("data", (part: Buffer) => parts.push(part));
        response.on("end", () => resolve(Buffer.concat(parts).toString()));
      },
    );
    request.on("error", reject);
  });

const stopApps = () => {
  for (const project of [app, traefik, silent, moved, "dentest-site"]) {
    const label = `label=com.docker.compose.project=${project}`;
    const ids = docker("ps", "--all", "--quiet", "--filter", label);
    if (ids) docker("rm", "--force", ...ids.split("\n"));
    const networks = docker("network", "ls", "--quiet", "--filter", label);
    if (networks) docker("network", "rm", ...networks.split("\n"));
  }
};

describe.skipIf(!wanted)("with a real Docker", () => {
  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), "apps-docker-"));
    const key = newAgeKey();
    saveAgeKey(folder, key);
    recipient = key.publicKey;
    stopApps();
    for (const image of [...images, "traefik:v3.6"]) {
      if (!docker("images", "--quiet", image)) docker("pull", image);
    }
  }, 120_000);
  afterAll(() => {
    stopApps();
    rmSync(folder, { recursive: true, force: true });
  });

  const asked = parts.filter((part) => wanted === "1" || wanted === part);
  describe.each(asked)("%s", (kind) => {
    const isBtrfs = kind !== "copies";
    const testIn = (...kinds: (typeof parts)[number][]) =>
      kinds.includes(kind) ? test : test.skip;
    let root: string;
    let repo: TestRepo;
    let options: EngineOptions;
    let engine: AppEngine;

    const startEngine = () => {
      engine = createAppEngine({
        ...options,
        firewall: { allow: async () => {} },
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
      if (isBtrfs) {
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
        keyFile: keyFileIn(folder),
        ...{ root, socket, home: join(folder, "home") },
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
      if (isBtrfs) must("umount", join(folder, kind));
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
    networks: { proxy: { ipv4_address: ${sharedNetworkRange.traefik} }, den: { ipv4_address: ${denNetworkRange.traefik} } }
networks: { proxy: { external: true }, den: { external: true } }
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
      if (isBtrfs) expect(inode).toBe(256);
    }, 120_000);

    test("Traefik reaches the den, and an app doesn't", async () => {
      const serve = "echo den > /tmp/index.html; httpd -f -p 4400 -h /tmp";
      const den = docker(
        ...["run", "--detach", "--name", silent, "--network", "den"],
        ...[images[0]!, "sh", "-c", serve],
      );
      try {
        const address = docker(
          ...[
            "inspect",
            "--format",
            "{{.NetworkSettings.Networks.den.IPAddress}}",
          ],
          den,
        );
        expect(address).toStartWith("172.30.254.1");
        const get = (container: string, host: string) =>
          docker(
            ...["exec", container, "wget", "-qO-", "-T", "2"],
            `http://${host}:4400/`,
          );
        for (const host of [silent, address]) {
          expect(get(`${traefik}-traefik-1`, host)).toBe("den");
          expect(() => get(`${app}-web-1`, host)).toThrow(
            /timed out|bad address/,
          );
        }
      } finally {
        docker("rm", "--force", den);
      }
    }, 30_000);

    testIn("btrfs", "copies")(
      "a file or a secret alone reaches the containers",
      async () => {
        await deploy({ number: 1, page: "another page" });
        expect(await ask("/page")).toBe("another page\n");
        const own = join(layoutOf(root).app(app).data, "own/deep/file");
        expect(read(own)).toBe("bye\n");
        const secret = "another secret";
        await deploy({ number: 1, page: "another page", secret });
        expect(await ask("/secret")).toBe(secret);
      },
      60_000,
    );

    testIn("btrfs", "copies")(
      "an update, one that doesn't work, and the way back",
      async () => {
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
        // Decrypted anew, for the user of the app.
        expect(await ask("/secret")).toBe("another secret");
        expect(data()).toBe("1\n");
        await engine.undo(app, snapshot!);
        expect(await ask("/version")).toBe("2\n");
        expect(data()).toBe("2\n");
      },
      180_000,
    );

    testIn("btrfs")("btrfs says itself how full it is", async () => {
      const free = async () => {
        const { usedBytes, totalBytes } = (await readSpace(run, root))!;
        expect(totalBytes).toBe(2 * 1024 ** 3);
        return totalBytes - usedBytes;
      };
      await run(["sync", "--file-system", root]);
      const before = await free();
      const file = join(root, "large");
      must("fallocate", "--length", "500M", file);
      await run(["sync", "--file-system", root]);
      const taken = before - (await free());
      expect(Math.abs(taken - 500 * 1024 ** 2)).toBeLessThan(20 * 1024 ** 2);
      rmSync(file);
    });

    testIn("btrfs", "copies")(
      "data from a backup, and the way back from it",
      async () => {
        const other = join(root, "from-backup");
        const bring = (written: string) => {
          // The backups make a volume where they can.
          if (isBtrfs) must("btrfs", "--quiet", "subvolume", "create", other);
          mkdirSync(join(other, "data"), { recursive: true });
          writeFileSync(join(other, "data/written-by"), written);
          writeFileSync(join(other, "mark"), "");
          return { data: other };
        };
        const now = () => allIn(layoutOf(root).app(app).data);
        const { snapshot } = await engine.restoreData(app, bring("1\n"));
        expect(await ask("/version")).toBe("2\n");
        expect(now()).toContain("mark");
        expect(existsSync(other)).toBe(false);
        await engine.undo(app, snapshot!);
        expect(now()).not.toContain("mark");
        expect(data()).toBe("2\n");

        // Only a newer version could read this.
        await expect(engine.restoreData(app, bring("7\n"))).rejects.toThrow(
          "The version before runs again, with its data from before.",
        );
        expect(now()).not.toContain("mark");
        expect(existsSync(other)).toBe(false);
        expect(await ask("/version")).toBe("2\n");
      },
      120_000,
    );

    testIn("btrfs")(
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

    testIn("btrfs")(
      "an app that answers as Traefik does without the app",
      async () => {
        // Any program in Go can say "404 page not found", such as another Traefik.
        const commit = repo.save(silent, {
          "compose.yaml": `services:
  silent:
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

    testIn("btrfs")(
      "a folder that was here before the app becomes a volume, with all that is in it",
      async () => {
        const { data } = layoutOf(root).app(moved);
        mkdirSync(join(data, "deep"), { recursive: true });
        must("chown", "77:78", data);
        must("chmod", "2750", data);
        writeFileSync(join(data, "deep/a"), "one");
        must("chown", "5:6", join(data, "deep/a"));
        must("ln", join(data, "deep/a"), join(data, "hard"));
        must("ln", "-s", "/nowhere", join(data, "soft"));
        must("truncate", "--size", "1G", join(data, "sparse"));
        const look = () =>
          must(...["find", data, "-printf", "%P %y %m %U:%G %n %s %l %T@\\n"])
            .split("\n")
            .sort();
        const before = look();
        const compose = (command: string) => ({
          "compose.yaml": `services:
  web:
    image: ${images[0]}
    command: ${command}
    init: true
    volumes: ["\${APP_DATA}:/data"]
`,
          "app.toml": 'owner = "1234:1234"\n',
        });
        // It doesn't matter whether the app works.
        const bad = repo.save(moved, compose('sh -c "rm /data/hard; exit 1"'));
        await expect(engine.deploy(moved, bad)).rejects.toThrow("exit code 1");
        expect(look()).toEqual(before);
        await engine.deploy(moved, repo.save(moved, compose("sleep 1000")));
        expect(look()).toEqual(before);
        expect(statSync(data).ino).toBe(256);

        // Neither of these is in a snapshot, so nothing may go on.
        const within = join(data, "deep/photos");
        const refused = async () => {
          const again = repo.save(moved, compose("sleep 2000"));
          await expect(engine.deploy(moved, again)).rejects.toThrow(
            "has btrfs subvolumes",
          );
          expect(read(join(within, "one"))).toBe("only copy");
        };
        const make = () => {
          must("btrfs", "--quiet", "subvolume", "create", within);
          writeFileSync(join(within, "one"), "only copy");
        };
        make();
        await refused();
        must("btrfs", "--quiet", "subvolume", "delete", within);
        // The app can still make one while the new version is prepared.
        engine = createAppEngine({
          ...{ ...options, firewall: { allow: async () => {} } },
          atPoint: async (point) => {
            if (point === "begun") make();
          },
        });
        await refused();
        startEngine();
        await engine.remove(moved, { keepData: true });

        // The same in an ordinary folder, from before the app.
        mkdirSync(join(data, "deep"), { recursive: true });
        make();
        await refused();
        must("btrfs", "--quiet", "subvolume", "delete", within);
        must("rm", "-r", data);
        await engine.deploy(moved, repo.save(moved, compose("sleep 1000")));
        must("sh", "-c", 'echo x > "$1/new"', "sh", data);

        // Between two steps, a kill can leave it with another name.
        const volumes = new Volumes(run);
        must("mv", data, `${data}.before`);
        must("btrfs", "--quiet", "subvolume", "create", `${data}.next`);
        await volumes.repair(data);
        expect(allIn(data)).toEqual(["new"]);
        expect(allIn(join(data, ".."))).not.toContain(`${moved}.next`);
        await engine.remove(moved, { keepData: false });
      },
      60_000,
    );

    testIn("btrfs")(
      "a link that a program puts in its own data leads nowhere",
      async () => {
        const secret = join(layoutOf(root).app(app).secrets, "secret");
        expect(existsSync(secret)).toBe(true);
        const compose = (command: string, volume: string) => `services:
  web:
    image: ${images[0]}
    init: true
    command: sh -c "${command}; exec sleep 1000"
    volumes: ["${volume}"]
`;
        const plant = `ln -s ${layoutOf(root).app(app).secrets} /data/sub`;
        const first = {
          "compose.yaml": compose(plant, "${APP_DATA}:/data"),
          "traefik.yaml": undefined,
        };
        await engine.deploy(silent, repo.save(silent, first));
        const next = {
          "compose.yaml": compose("ls /sub", "${APP_DATA}/sub:/sub"),
        };
        await expect(
          engine.deploy(silent, repo.save(silent, next)),
        ).rejects.toThrow("sub is a link");
        const logs = await engine.logs(silent);
        expect(logs.map(({ text }) => text)).not.toContain("secret");
        await engine.remove(silent, { keepData: false });
        expect(existsSync(secret)).toBe(true);
        repo.write(`home/${silent}/traefik.yaml`, "tcp: {}\n");
      },
      60_000,
    );

    testIn("btrfs")(
      "a private image",
      async () => {
        const image = `${registry}/private:1.0.0`;
        const login = join(folder, "login");
        const config = ["--config", login];
        mkdirSync(login);
        const hash = Bun.password.hashSync("secret-token", "bcrypt");
        writeFileSync(join(login, "users"), `octocat:${hash}\n`);
        docker(
          ...["run", "--detach", "--name", "dentest-registry"],
          ...["--publish", `${registry}:5000`, "--volume", `${login}:/auth:ro`],
          ...["--env", "REGISTRY_AUTH=htpasswd"],
          ...["--env", "REGISTRY_AUTH_HTPASSWD_REALM=test"],
          ...["--env", "REGISTRY_AUTH_HTPASSWD_PATH=/auth/users"],
          "registry:3.0.0",
        );
        try {
          await Bun.sleep(2_000);
          const auth = Buffer.from("octocat:secret-token").toString("base64");
          const auths = { [registry]: { auth } };
          writeFileSync(join(login, "config.json"), JSON.stringify({ auths }));
          docker("tag", images[0]!, image);
          docker(...config, "push", image);
          docker("rmi", image);
          const files = {
            "compose.yaml": `services: { web: { image: "${image}", command: sleep 1000, init: true } }\n`,
            "traefik.yaml": undefined,
          };
          const commit = repo.save(silent, files);
          await expect(engine.deploy(silent, commit)).rejects.toThrow(
            /denied|authentication required|unauthorized|no basic auth/i,
          );

          repo.write(
            "home/machine.toml",
            `[[registry]]\nhost = "${registry}"\nuser = "octocat"\n`,
          );
          const name = "REGISTRY_PASSWORD_127_0_0_1_14500";
          const secret = encrypt(`${name}=secret-token\n`, "dotenv");
          repo.write("home/secrets.env", secret);
          await engine.deploy(silent, repo.commit());
          await engine.remove(silent, { keepData: false });
          expect(allIn(root)).not.toContain("tmp");
        } finally {
          docker("rm", "--force", "--volumes", "dentest-registry");
        }
      },
      60_000,
    );

    testIn("btrfs")(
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

    testIn("btrfs")(
      "data that a snapshot wouldn't have is never at risk",
      async () => {
        const { data } = layoutOf(root).app(app);
        const place = join(data, "own/films");
        mkdirSync(place);
        must("mount", "-t", "tmpfs", "none", place);
        writeFileSync(join(place, "film"), "");
        const why = `Something is mounted at ${place}`;
        await expect(deploy({ number: 3 })).rejects.toThrow(why);
        expect(allIn(place)).toEqual(["film"]);
        must("umount", place);
        if (isBtrfs) {
          must("btrfs", "subvolume", "create", join(place, "deep"));
          await expect(deploy({ number: 3 })).rejects.toThrow(
            "has btrfs subvolumes",
          );
          must("btrfs", "subvolume", "delete", join(place, "deep"));
        }
        expect(await ask("/version")).toBe("2\n");
      },
      60_000,
    );

    testIn("btrfs")(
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
        // Linux counts in another way on a computer with the first version of cgroups.
        if (existsSync("/sys/fs/cgroup/cgroup.controllers")) {
          const reader = new UsageReader({
            docker: connectDocker({
              ...{ run, socket, home: join(folder, "home"), mark: "" },
              ...{ emptyFolder: folder, builderFolder: folder },
            }),
            ...{ apps: () => [app], vms: () => [], incusSocket: "" },
            firstLookMs: 3000,
          });
          const web = `${app}-web-1`;
          const before = (await reader.read()).apps[0]!;
          expect(before.cores).toBeLessThan(0.2);
          // One full thread, 50 MB of memory, and 100 MB of files that Linux keeps for the next time.
          docker(
            ...["exec", web, "sh", "-c"],
            "head -c 50000000 /dev/zero > /dev/shm/x; head -c 100000000 /dev/zero > /big; cat /big > /dev/null",
          );
          docker("exec", "--detach", web, "timeout", "30", "yes", "");
          await reader.read();
          await Bun.sleep(5000);
          const { machine, apps } = await reader.read();
          docker("exec", web, "sh", "-c", "pkill yes; rm /dev/shm/x /big");
          const [now] = apps;
          expect(now!.cores).toBeGreaterThan(0.6);
          expect(now!.cores).toBeLessThan(1.1);
          expect(machine!.cores).toBeGreaterThanOrEqual(now!.cores!);
          const more = now!.memoryBytes - before.memoryBytes;
          expect(more).toBeGreaterThan(45e6);
          expect(more).toBeLessThan(70e6);
        }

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

    async function readVersion() {
      const version = await ask("/version");
      expect(version).toMatch(/^\d+\n$/);
      return Number(version);
    }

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
        `${paths.data}.next`,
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

    testIn("kills")(
      "a kill at every point of an update that works",
      async () => {
        let number = await readVersion();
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

    testIn("kills")(
      "a kill at each point of the way back",
      async () => {
        const number = await readVersion();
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

    testIn("copies", "kills")(
      "a kill at any other moment",
      async () => {
        let number = await readVersion();
        for (const wait of [50, 300, 700, 1500]) {
          const commit = repo.save(app, wiki({ number: number + 1 }));
          die({ commit }, -wait);
          await startEngine().recover();
          number = await expectWhole([number, number + 1]);
        }
      },
      120_000,
    );

    (restartDocker ? testIn("kills") : test.skip)(
      "a restart of the machine in the middle of a change",
      async () => {
        const number = await readVersion();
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

    testIn("btrfs", "copies")(
      "a new folder is what a volume would be, with its owners",
      async () => {
        const image = "dentest-site:1.0";
        const source = join(folder, `site-${kind}`);
        mkdirSync(source);
        writeFileSync(
          join(source, "Dockerfile"),
          `FROM ${images[0]}
RUN mkdir -p /site/pages /empty /named && echo hello > /site/pages/one && ln -s /etc /site/etc && chown -R 33:44 /site && chmod 750 /site && chown 55:66 /empty && chown 77:88 /named
VOLUME /site
`,
        );
        docker("build", "--quiet", "--tag", image, source);
        const service = (more: string) => `
    image: ${image}
    command: sleep 100000
    init: true
    ${more}`;
        const files = (id: string, more = "") => ({
          "compose.yaml": `services:
  reader:${service(`volumes: ["\${APP_DATA}/site:/site:ro"]`)}
  writer:${service(`volumes: ["\${APP_DATA}/site:/site", "\${APP_DATA}/empty:/empty", "\${APP_DATA}/new:/new"]${more}`)}
  other:${service(`user: "1234:1234"
    volumes: ["\${APP_DATA}/named:/named", "\${APP_DATA}/own/deep:/site", "\${APP_CACHE}/c:/c"]`)}
`,
          note: id,
        });
        const site = "dentest-site";
        await engine.deploy(site, repo.save(site, files("1")));
        const { data, cache } = layoutOf(root).app(site);
        const about = (path: string) => {
          const { uid, gid, mode } = lstatSync(path);
          return `${uid}:${gid} ${(mode & 0o777).toString(8)}`;
        };
        expect(about(join(data, "site"))).toBe("33:44 750");
        expect(read(join(data, "site/pages/one"))).toBe("hello\n");
        expect(readlinkSync(join(data, "site/etc"))).toBe("/etc");
        // Nothing on the machine got another owner through the link.
        expect(statSync("/etc").uid).toBe(0);
        expect(about(join(data, "empty"))).toStartWith("55:66");
        expect(about(join(data, "new"))).toStartWith("0:0");
        // Whoever the Compose file names has to be able to write.
        expect(about(join(data, "named"))).toStartWith("1234:1234");
        expect(about(join(data, "own/deep/pages/one"))).toStartWith("1234:");
        expect(about(join(cache, "c"))).toStartWith("1234:1234");

        // A second version leaves everything as the app has it now.
        rmSync(join(data, "site/pages/one"));
        await engine.deploy(site, repo.save(site, files("2")));
        // `allIn` would go through the link.
        expect(readdirSync(join(data, "site/pages"))).toEqual([]);
        await engine.remove(site, { keepData: false });
        expect(docker("volume", "ls", "--quiet")).not.toContain(
          "snakeden-copy",
        );
        const names = docker("ps", "--all", "--format", "{{.Names}}");
        expect(names).not.toContain("snakeden-copy");
      },
      120_000,
    );

    testIn("btrfs", "copies")(
      "nothing is left of a removed app but its data",
      async () => {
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
      },
      120_000,
    );
  });
});
