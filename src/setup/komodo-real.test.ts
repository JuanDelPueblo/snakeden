// Runs the steps against a real Komodo in Docker. It needs a lot of time, so it runs only with
// SETUP_TEST=1. KOMODO_VERSION chooses the version. Everything made here is called "setuptest-...",
// except the den, whose Compose project is always "snakeden".
import { $ } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "../drivers/komodo/api.ts";
import { finish } from "../drivers/komodo/changes.ts";
import { translateSync } from "../drivers/komodo/config.ts";
import { host } from "./host.ts";
import { komodoSteps, serverName } from "./komodo.ts";
import {
  denFile,
  komodoFile,
  machinesFile,
  ownKomodo,
  secretFiles,
} from "./layout.ts";
import { newSecret, readSecrets, writeSecrets } from "./secrets.ts";
import { apply, plan } from "./steps.ts";
import type { Answers, Setup } from "./types.ts";

const version = process.env.KOMODO_VERSION || "2.4.0";
const project = "setuptest-komodo";
const network = "setuptest-proxy";
const gitContainer = "setuptest-git";
const image = "oven/bun:1.5.0-alpine";
const file = "cloud-server/snakeden/compose.yaml";
const proxy = { entrypoint: "websecure", network };
const place = async () => ({ ...ownKomodo(`${project}-core-1`), network });

/** Serves a bare repository as plain files to those who know the token. */
const gitServer = `
Bun.serve({ port: 80, async fetch(request) {
  const login = atob((request.headers.get("authorization") ?? "").replace("Basic ", ""));
  const token = (await Bun.file("/git/token").text()).trim();
  if (login !== "token:" + token) {
    return new Response("", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="git"' } });
  }
  const file = Bun.file("/git" + new URL(request.url).pathname);
  return (await file.exists()) ? new Response(file) : new Response("", { status: 404 });
} });`;

let folder: string;
let setup: Setup;
let healthcheck = "test -s /config/machines.toml && test -r $$DEN_SECRETS";
let extraMachines = "";
/** What a config source in Komodo reads. */
let resources = "";
let installsApps = false;

const steps = () =>
  komodoSteps(setup, place, {
    file,
    patience: 30,
    installsApps: async () => installsApps,
  });
const planned = async () =>
  (await plan(steps())).map(({ step, sentences }) => [step.id, ...sentences]);
const run = () => apply(steps(), () => {});
const denId = async () =>
  (
    await $`docker ps -q --no-trunc --filter label=com.docker.compose.project=snakeden`.text()
  ).trim();

async function client(secretFile: string) {
  const { core, network } = await place();
  const address =
    await $`docker inspect -f ${`{{(index .NetworkSettings.Networks "${network}").IPAddress}}`} ${core}`.text();
  const { KOMODO_KEY = "", KOMODO_SECRET = "" } = await readSecrets(
    folder,
    secretFile,
  );
  return connect(`http://${address.trim()}:9120`, KOMODO_KEY, KOMODO_SECRET);
}

async function setToken(token: string) {
  setup.answers.repoToken = token;
  await Bun.write(join(folder, "token"), token);
  await $`docker cp ${join(folder, "token")} ${gitContainer}:/git/token`.quiet();
}

/** Commits the files of the den and serves them. */
async function pushDen() {
  const work = join(folder, "work");
  const bare = join(folder, "config");
  await rm(bare, { recursive: true, force: true });
  const compose = denFile(setup, proxy, await place()).replace(
    /image: .*/,
    // A function, because "$$" means something else in a text.
    () => `image: ${image}
    init: true
    user: "1000"
    command: ["sh", "-c", "cat $$DEN_SECRETS; sleep infinity"]
    healthcheck: { test: ${JSON.stringify(healthcheck)}, interval: 1s, retries: 2 }`,
  );
  await Bun.write(join(work, file), compose);
  await Bun.write(
    join(work, "cloud-server/snakeden/machines.toml"),
    machinesFile(setup.answers, "Cloud server") + extraMachines,
  );
  await Bun.write(join(work, "resources.toml"), resources);
  await $`git init -q -b main && git add . && git -c user.name=Test -c user.email=test@example.com commit -qm Change`
    .cwd(work)
    .quiet();
  await $`git clone -q --bare ${work} ${bare} && git -C ${bare} update-server-info`.quiet();
  await $`docker exec ${gitContainer} rm -rf /git/home/config`.quiet();
  await $`docker cp ${bare} ${gitContainer}:/git/home/config`.quiet();
}

async function startKomodo() {
  const database = newSecret(32);
  await writeSecrets(folder, secretFiles.database, {
    MONGO_INITDB_ROOT_USERNAME: "komodo",
    MONGO_INITDB_ROOT_PASSWORD: database,
  });
  await writeSecrets(folder, secretFiles.komodo, {
    KOMODO_DATABASE_USERNAME: "komodo",
    KOMODO_DATABASE_PASSWORD: database,
    KOMODO_INIT_ADMIN_PASSWORD: newSecret(32),
    KOMODO_JWT_SECRET: newSecret(),
    KOMODO_WEBHOOK_SECRET: newSecret(),
  });
  const root = join(folder, "komodo");
  await mkdir(root);
  const text = komodoFile(setup, proxy)
    .replace(/image: mongo:.*/, "image: mongo:8.0")
    .replace("/etc/komodo:/etc/komodo", `${root}:${root}`)
    .replace(
      "PERIPHERY_INCLUDE_DISK_MOUNTS:",
      `PERIPHERY_ROOT_DIRECTORY: ${root}\n      $&`,
    );
  await Bun.write(join(folder, "komodo.yaml"), text);
  await $`docker compose -p ${project} -f ${join(folder, "komodo.yaml")} up -d`.quiet();
  await $`docker network connect --alias git.example.com ${project}_default ${gitContainer}`.quiet();
}

async function removeAll() {
  // It refused to start, so the den on this machine isn't its own.
  if (!folder) return;
  await $`docker compose -p snakeden down --volumes --timeout 1`
    .quiet()
    .nothrow();
  await $`docker rm -f -v ${gitContainer}`.quiet().nothrow();
  await $`docker compose -p ${project} down --volumes --timeout 2`
    .quiet()
    .nothrow();
  await $`docker network rm ${network}`.quiet().nothrow();
  await rm(folder, { recursive: true, force: true });
}

describe.skipIf(!process.env.SETUP_TEST)(`a real Komodo ${version}`, () => {
  beforeAll(async () => {
    if (await denId()) throw new Error("A den runs here already.");
    folder = await mkdtemp(join(tmpdir(), "setuptest-"));
    setup = {
      answers: {
        machine: "Cloud server",
        domain: "example.com",
        repo: "http://git.example.com/home/config",
        certificates: {},
        versions: { komodo: version },
      } as Answers,
      folder,
      version: "test",
      timezone: "Etc/UTC",
      host,
      say: () => {},
    };
    await $`docker network create ${network}`.quiet();
    await $`docker run -d --init --name ${gitContainer} --network ${network} --network-alias git.example.com ${image} sh -c ${'mkdir -p /git/home && exec bun -e "$0"'} ${gitServer}`.quiet();
    const isReady = "test -d /git/home && nc -z 127.0.0.1 80";
    for (let tries = 0; ; tries++) {
      const { exitCode } = await $`docker exec ${gitContainer} sh -c ${isReady}`
        .quiet()
        .nothrow();
      if (exitCode === 0) break;
      if (tries > 100) throw new Error("The Git server doesn't start.");
      await Bun.sleep(300);
    }
    await setToken("first token/of the+repo");
    await writeSecrets(folder, secretFiles.den, {
      DEN_PASSWORD: newSecret(16),
      GITHUB_TOKEN: 'with "quotes" and $dollars',
    });
    await pushDen();
  }, 60_000);

  afterAll(removeAll, 120_000);

  test("sets everything up from nothing", async () => {
    expect((await planned()).map(([id]) => id)).toEqual([
      "komodo-key",
      "komodo-server",
      "komodo-user",
      "komodo-repo",
      "den",
    ]);
    await startKomodo();
    expect(await run()).toBe(true);
    expect(await planned()).toEqual([]);
    const id = await denId();
    expect(await run()).toBe(false);
    expect(await denId()).toBe(id);
    expect(await serverName(setup, place)).toBe("Cloud server");
  }, 400_000);

  test("the key of the den can do what it should and no more", async () => {
    const den = await client(secretFiles.den);
    const [server] = await den.read("ListServers", {});
    expect(server?.name).toBe("Cloud server");
    const [stack] = await den.read("ListStacks", {});
    expect(stack?.name).toBe("snakeden");
    await den.read("InspectStackContainer", {
      stack: "snakeden",
      service: "snakeden",
    });
    await den.read("ListSystemProcesses", { server: server!.id });
    await expect(den.read("ListUsers", {})).rejects.toBeDefined();
    await expect(
      den.write("UpdateStack", { id: stack!.id, config: { auto_pull: true } }),
    ).rejects.toBeDefined();
    // Only an administrator can install and remove apps.
    await expect(
      den.write("CreateVariable", { name: "SETUPTEST", value: "x" }),
    ).rejects.toBeDefined();
    await expect(
      den.write("CreateStack", {
        name: "setuptest-app",
        config: { server_id: server!.id },
      }),
    ).rejects.toBeDefined();
    await expect(
      den.write("DeleteStack", { id: stack!.id }),
    ).rejects.toBeDefined();
  }, 30_000);

  test("Komodo doesn't store the secrets of the den", async () => {
    const admin = await client(secretFiles.komodoAdmin);
    const stack = JSON.stringify(
      await admin.read("GetStack", { stack: "snakeden" }),
    );
    expect(stack).toContain("DEN_SECRETS");
    const secrets = await readSecrets(folder, secretFiles.den);
    for (const name of ["DEN_PASSWORD", "KOMODO_SECRET"]) {
      expect(stack).not.toContain(secrets[name]!);
    }
  }, 30_000);

  test("gives a right back that was taken away", async () => {
    const admin = await client(secretFiles.komodoAdmin);
    const users = await admin.read("ListUsers", {});
    const user = users.find(({ username }) => username === "snakeden")!;
    await admin.write("UpdatePermissionOnResourceType", {
      user_target: { type: "User", id: user._id!.$oid },
      resource_type: "Stack",
      permission: "Read" as never,
    });
    expect(await planned()).toEqual([
      ["komodo-user", expect.stringContaining("Stack")],
    ]);
    await run();
    expect(await planned()).toEqual([]);
  }, 60_000);

  test("makes the user of an older den an administrator", async () => {
    const id = await denId();
    installsApps = true;
    expect(await planned()).toEqual([
      ["komodo-user", expect.stringContaining("an administrator")],
    ]);
    await run();
    expect(await planned()).toEqual([]);
    expect(await denId()).toBe(id);
    const den = await client(secretFiles.den);
    expect(await den.getUser()).toMatchObject({
      username: "snakeden",
      admin: true,
      super_admin: false,
    });
    // Without the wish, the right stays.
    installsApps = false;
    expect(await planned()).toEqual([]);
    installsApps = true;
  }, 60_000);

  test("an administrator's key brings no password into what the den shows", async () => {
    const den = await client(secretFiles.den);
    const [server] = await den.read("ListServers", {});
    const secrets = ["stored-secret", "typed-secret", "hook-secret"];
    const name = "setuptest-app";
    await den.write("CreateVariable", {
      name: "SETUPTEST",
      value: "stored-secret",
      is_secret: true,
    });
    const { _id } = await den.write("CreateStack", {
      name,
      config: {
        server_id: server!.id,
        file_contents: `services:\n  app:\n    image: ${image}\n    env_file: .env\n`,
        environment: "TYPED='typed-secret [[SETUPTEST]]",
        webhook_secret: "hook-secret",
      },
    });
    // Compose repeats the value because its last quote is missing.
    const problem = await finish(den, () =>
      den.execute("DeployStack", { stack: name }),
    ).catch(String);
    expect(problem).toContain("[hidden]");

    resources = `[[stack]]
name = "${name}"
[stack.config]
server = "${server!.name}"
file_contents = "services: {}"

[[variable]]
name = "SETUPTEST"
value = ""
is_secret = false
`;
    await pushDen();
    const sync = await den.write("CreateResourceSync", {
      name: "setuptest-sync",
      config: {
        linked_repo: "config",
        resource_path: ["resources.toml"],
        include_variables: true,
      },
    });
    const refresh = () =>
      den.write("RefreshResourceSyncPending", { sync: sync.name });
    let pending = await refresh();
    // For some seconds, Komodo gives its last answer from Git again.
    for (let i = 0; i < 10 && !pending.info?.resource_updates?.length; i++) {
      await Bun.sleep(3000);
      pending = await refresh();
    }
    // Komodo itself hides nothing from an administrator.
    expect(JSON.stringify(pending)).toContain("typed-secret");
    const shown = translateSync(pending, {
      machines: new Map(),
      apps: new Map(),
    });
    expect(shown.changes.map(({ title }) => title)).toEqual([
      expect.stringContaining("app"),
      "Variable SETUPTEST",
    ]);
    for (const secret of secrets) {
      expect(problem).not.toContain(secret);
      expect(JSON.stringify(shown)).not.toContain(secret);
    }

    await den.write("DeleteResourceSync", { id: sync.name });
    await den.write("DeleteStack", { id: _id!.$oid });
    await den.write("DeleteVariable", { name: "SETUPTEST" });
    // The next test makes a commit, and Komodo has only just looked at Git.
    await Bun.sleep(5500);
  }, 120_000);

  test("starts the den again after a change of only its machine list", async () => {
    extraMachines = "\n# Changed\n";
    await pushDen();
    expect((await planned()).map(([id]) => id)).toEqual(["den"]);
    await run();
    const list =
      await $`docker exec ${await denId()} cat /config/machines.toml`.text();
    expect(list).toContain("# Changed");
    expect(await planned()).toEqual([]);
  }, 200_000);

  test("starts the den again with a new secret and a new token", async () => {
    await setToken("second-token");
    await writeSecrets(folder, secretFiles.den, { GITHUB_TOKEN: "new one" });
    expect((await planned()).map(([id]) => id)).toEqual(["komodo-repo", "den"]);
    await run();
    expect(await planned()).toEqual([]);
    const secrets =
      await $`docker exec ${await denId()} cat /run/secrets/snakeden.env`.text();
    expect(secrets).toContain("GITHUB_TOKEN=new one");
  }, 200_000);

  test("replaces keys that don't work any more", async () => {
    const keys = { KOMODO_KEY: "K_wrong_K", KOMODO_SECRET: "S_wrong_S" };
    await writeSecrets(folder, secretFiles.komodoAdmin, keys);
    await writeSecrets(folder, secretFiles.den, keys);
    await run();
    expect(await planned()).toEqual([]);
  }, 200_000);

  test("says when the administrator doesn't exist", async () => {
    await writeSecrets(folder, secretFiles.komodoAdmin, { KOMODO_KEY: "K_no" });
    setup.answers.komodoAdmin = "nobody";
    await expect(run()).rejects.toThrow('Komodo has no user "nobody".');
    delete setup.answers.komodoAdmin;
    await run();
  }, 60_000);

  test("shows the reason when Git refuses the token", async () => {
    extraMachines = "\n# Changed again\n";
    await pushDen();
    setup.answers.repoToken = "a wrong/token";
    const error = await run().catch(String);
    expect(error).toContain("Komodo couldn't start SnakeDen.");
    expect(error).not.toMatch(/a wrong(\/|%2F| |%20)token/);
    await setToken("second-token");
    await run();
    expect(await planned()).toEqual([]);
  }, 200_000);

  test("shows the log of a den that doesn't get healthy", async () => {
    healthcheck = "false";
    await pushDen();
    const error = await run().catch(String);
    expect(error).toContain("KOMODO_SECRET=[hidden]");
  }, 300_000);
});
