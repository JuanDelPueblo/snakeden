// Interrupts and disturbs updates in Docker, and looks at the data afterwards. It needs a few
// minutes, so it runs only with SETUP_TEST=1. Everything made here is called "datatest-...".
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { $ } from "bun";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { appliedFile, containersOf, markApplied, up } from "./compose.ts";
import { host as realHost } from "./host.ts";
import { startPart } from "./install.ts";
import { writeSecrets } from "./secrets.ts";
import type { Host, Setup } from "./types.ts";
import { updatePart } from "./update.ts";

const project = "datatest-traefik";
const app = "datatest-app";
const image = "datatest/traefik";
const base = "python:3-alpine";
const registry = "datatest-registry";
const port = 25977;
const file = "cloud-server/traefik/compose.yaml";

let folder: string;
let path: string;
const update = (host: Host = realHost) =>
  updatePart("traefik", {
    folder,
    host,
    refresh: async () => {},
    patience: 14,
  });

/** It works as long as the file `ok` is there, which stands for everything outside that can fail. */
const compose = (tag: string) => `name: ${project}
services:
  traefik:
    image: ${image}:${tag}
    init: true
    command: sleep infinity
    healthcheck:
      { test: test -f /outside/ok, interval: 1s, retries: 1 }
    volumes: ${JSON.stringify(["data:/data", `${folder}/outside:/outside:ro`])}
volumes:
  data:
`;
const outside = {
  works: () => Bun.write(join(folder, "outside/ok"), ""),
  fails: () => rm(join(folder, "outside/ok"), { force: true }),
};

const traefik = async () => (await containersOf(realHost, project))[0]!;
const version = async () => {
  const { Config, State } = await traefik();
  return `${Config.Image.split(":")[1]} ${State.Running ? "runs" : "stopped"}`;
};
const inside = async (script: string) =>
  (await $`docker exec ${(await traefik()).Id} sh -c ${script}`.text()).trim();

/** Starts v1 and puts v2 into the config repo. */
async function installed() {
  await Bun.write(path, compose("v1"));
  await up(realHost, path);
  await markApplied(folder, "traefik", path);
  await inside("echo before > /data/file");
  await Bun.write(path, compose("v2"));
}

async function build(tag: string, content: string) {
  const dockerfile = `FROM ${base}\nLABEL datatest=${content}\n`;
  await $`docker build --quiet --tag ${image}:${tag} - < ${new Response(dockerfile)}`.quiet();
}

/** Cuts the power when setup wants to run such a command. */
const cutAt = (
  isIt: (command: string[]) => boolean,
  last: (command: string[]) => Promise<unknown>,
): Host => {
  let isOff = false;
  return {
    async run(command, options) {
      if (!isOff && isIt(command)) {
        isOff = true;
        await last(command);
      }
      if (isOff) throw new Error("The power is off");
      return realHost.run(command, options);
    },
  };
};
const putsBack = (command: string[]) =>
  command.some((word) => word.includes("-mindepth 1 -delete"));

async function cleanUp() {
  for (const name of [project, app]) {
    const ids = (await containersOf(realHost, name)).map(({ Id }) => Id);
    if (ids.length > 0) await $`docker rm -fv ${ids}`.quiet();
    await $`docker network rm ${name}_default`.quiet().nothrow();
  }
  await $`docker rm -fv ${app} ${registry}`.quiet().nothrow();
  await $`docker volume rm -f ${project}_data`.quiet().nothrow();
}

test.skipIf(!process.env.SETUP_TEST)(
  "apt still works when Docker's packages had an entry there already",
  async () => {
    const script = resolve(import.meta.dir, "../../setup.sh");
    // Everything of the script but its last line, which starts it.
    const inside = `. /etc/os-release; id=$ID
sed '$d' /setup.sh > /tmp/setup.sh; . /tmp/setup.sh; id=$ID
echo "deb [signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/$ID $VERSION_CODENAME stable" > /etc/apt/sources.list.d/docker.list
apt() { :; }; curl() { :; }; chmod() { :; }; docker() { :; }
install_docker
apt-get check`;
    const { exitCode, stderr } =
      await $`docker run --quiet --rm --network none --entrypoint sh -v ${script}:/setup.sh:ro oven/bun:1.5.0-slim -c ${inside}`
        .quiet()
        .nothrow();
    expect(stderr.toString()).toBe("");
    expect(exitCode).toBe(0);
  },
  120_000,
);

describe.skipIf(!process.env.SETUP_TEST)("the data of an update", () => {
  beforeAll(async () => {
    await $`docker image inspect ${base} || docker pull ${base}`.quiet();
  }, 120_000);
  beforeEach(async () => {
    await cleanUp();
    for (const tag of ["v1", "v2"]) {
      await $`docker tag ${base} ${image}:${tag}`;
    }
    folder = await mkdtemp(join(tmpdir(), "datatest-"));
    path = join(folder, "repo", file);
    await mkdir(dirname(path), { recursive: true });
    await writeSecrets(folder, "answers.env", {
      SNAKEDEN_MACHINE: "Cloud server",
    });
    await outside.works();
  }, 60_000);
  afterEach(async () => {
    await cleanUp();
    await rm(folder, { recursive: true, force: true });
  }, 60_000);
  afterAll(async () => {
    await $`docker image rm ${image}:v1 ${image}:v2 127.0.0.1:${port}/${image}:v1`
      .quiet()
      .nothrow();
  });

  test("a repeated way back keeps what the old version wrote since", async () => {
    await installed();
    await outside.fails();
    // Neither version works, but the old one runs and has its data.
    await expect(update()).rejects.toThrow("so did the way back");
    expect(await version()).toBe("v1 runs");
    await inside("echo after > /data/file");
    await expect(update()).rejects.toThrow("Traefik isn't healthy");
    expect(await inside("cat /data/file")).toBe("after");
    await outside.works();
    expect(await update()).toMatchObject({ outcome: "undone", from: "v1" });
    expect(await inside("cat /data/file")).toBe("after");
  }, 200_000);

  test("the new version isn't taken for good when the way back was cut off", async () => {
    await installed();
    await outside.fails();
    const cut = cutAt(putsBack, async (command) => {
      // The script was at its first deletion.
      await realHost.run(
        command.map((word) => word.replace(/^\s*tar -C .* -xpf .*$/m, "exit")),
      );
    });
    await expect(update(cut)).rejects.toThrow("The power is off");
    // Docker starts it again, as with "restart: always".
    await $`docker start ${(await traefik()).Id}`.quiet();
    expect(await inside("ls /data")).toBe("");
    await outside.works();
    expect(await update()).toMatchObject({ outcome: "undone", from: "v1" });
    expect(await inside("cat /data/file")).toBe("before");
  }, 200_000);

  test("keeps a copy of what the new version wrote after an interruption", async () => {
    await installed();
    let started = false;
    const cutAfterStart: Host = {
      async run(command, options) {
        if (started) throw new Error("The power is off");
        const result = await realHost.run(command, options);
        started = command.includes("up");
        return result;
      },
    };
    // Going back can't start either, so everything stays as the power left it.
    await expect(update(cutAfterStart)).rejects.toThrow("The power is off");
    expect(await version()).toBe("v2 runs");
    // It is used for days, and then something outside fails.
    await inside("echo days of work > /data/file");
    await outside.fails();
    await update().catch(() => {});
    expect(await version()).toBe("v1 runs");
    expect(await inside("cat /data/file")).toBe("before");
    const [backup] = await readdir(join(folder, "backups/traefik"));
    const copies =
      await $`grep -rl "days of work" ${join(folder, "backups/traefik", backup!)}`
        .nothrow()
        .text();
    expect(copies).not.toBe("");
  }, 200_000);

  test("a way back that goes on without setup doesn't change anything later", async () => {
    await installed();
    await outside.fails();
    const cut = cutAt(putsBack, async (command) => {
      // Setup is stopped, but the container that it started has a slow disk and goes on.
      await realHost.run(
        command
          .map((word) =>
            word === "run"
              ? "run --detach"
              : word.replace(/^for file/, "sleep 20; for file"),
          )
          .flatMap((word) => word.split(/ (?=--detach$)/)),
      );
    });
    await expect(update(cut)).rejects.toThrow("The power is off");
    await outside.works();
    expect(await update()).toMatchObject({ outcome: "undone", from: "v1" });
    await inside("echo after > /data/file");
    await Bun.sleep(22_000);
    expect(await inside("cat /data/file")).toBe("after");
  }, 200_000);

  test("goes back when the image of the old version is gone", async () => {
    await build("v1", "old");
    await installed();
    await outside.fails();
    // Komodo removes unused images every day.
    const prune: Host = {
      async run(command, options) {
        if (command.includes("stop") && !command.includes("compose")) {
          await $`docker image rm ${image}:v1`.quiet();
        }
        return realHost.run(command, options);
      },
    };
    // Here it can't be downloaded again, but the data is back.
    await expect(update(prune)).rejects.toThrow("couldn't start it");
    const data =
      await $`docker run --rm -v ${project}_data:/data ${base} cat /data/file`.text();
    expect(data).toBe("before\n");
    await build("v1", "old");
    await outside.works();
    expect(await update()).toMatchObject({ outcome: "undone", from: "v1" });
  }, 200_000);

  test("leaves a stopped container alone that was there before", async () => {
    await installed();
    const label = "com.docker.compose";
    await $`docker run --name ${app} --label ${label}.project=${project} --label ${label}.service=older --label ${label}.oneoff=False ${base} true`.quiet();
    await outside.fails();
    await update().catch(() => {});
    expect(await version()).toBe("v1 runs");
    expect(await $`docker ps -aq --filter name=${app}`.text()).not.toBe("");
  }, 200_000);

  test("doesn't start while another app writes to the same volume", async () => {
    await installed();
    await $`docker run -d --init --name ${app} -v ${project}_data:/logs ${base} sleep infinity`.quiet();
    await outside.fails();
    // The app writes something after the copy was made.
    const busy: Host = {
      async run(command, options) {
        if (command.includes("up")) {
          await $`docker exec ${app} sh -c ${"echo line > /logs/app"}`;
        }
        return realHost.run(command, options);
      },
    };
    const error = await update(busy).catch((error: Error) => error.message);
    expect(await version()).toBe("v1 runs");
    await busy.run(["docker", "compose", "up", "--help"]);
    expect(await $`docker exec ${app} cat /logs/app`.text()).toBe("line\n");
    expect(error).toContain(`docker stop ${app}`);
  }, 200_000);

  test("a normal run keeps the version when its tag means another one now", async () => {
    // Only a registry still knows the old one after that.
    await $`docker run -d --name ${registry} -p 127.0.0.1:${port}:5000 registry:3`.quiet();
    const own = `127.0.0.1:${port}/${image}`;
    const text = compose("v1").replace(image, own);
    await build("v1", "old");
    await $`docker tag ${image}:v1 ${own}:v1`;
    await $`docker push ${own}:v1`.quiet();
    await Bun.write(path, text);
    await up(realHost, path);
    await markApplied(folder, "traefik", path);
    const { Image } = await traefik();
    // Another app on this machine downloaded the newest one.
    await build("v1", "new");
    await $`docker tag ${image}:v1 ${own}:v1`;
    await Bun.write(
      path,
      text.replace(
        "init: true",
        "init: true\n    environment: { NEW: setting }",
      ),
    );
    const step = startPart(
      {
        answers: {},
        folder,
        host: realHost,
        say: () => {},
      } as unknown as Setup,
      "traefik",
      file,
      "Start Traefik",
    );
    expect(await step.needed()).toHaveLength(1);
    await step.apply();
    expect(await inside("echo $NEW")).toBe("setting");
    expect((await traefik()).Image).toBe(Image);
    expect(await step.needed()).toEqual([]);
    expect(await Bun.file(appliedFile(folder, "traefik")).text()).toContain(
      `:v1@${Image}`,
    );
  }, 200_000);
});
