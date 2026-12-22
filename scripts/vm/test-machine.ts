// Adds a real Debian machine to a real den with a real Komodo, and takes it out again.
//
//   bun run build && bun scripts/build-helper.ts --only x64
//   bun scripts/vm/test-machine.ts          KOMODO_VERSION=2.3.4 tests another Komodo
//
// The machine is a VM of vm.sh. README.md there says what it needs. With KVM this takes some minutes.
// KEEP=1 leaves everything running after a failure. EXTRA_CA names a file with certificates that the VM
// has to trust as well, for a network that opens HTTPS.
import { $ } from "bun";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { connect, createServer as createTcpServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { KomodoClient } from "komodo_client";
import type { Invitation } from "../../src/core/machine-care.ts";
import type { DenState, Machine, Operation } from "../../src/core/types.ts";
import { makeCertificate } from "../../src/drivers/truenas/fake-certificates.ts";
import { createKey, limitedKey } from "../test-komodo.ts";

const komodoVersion = process.env.KOMODO_VERSION || "2.4.0";
/** Komodo is updated to this one while the machine is there. */
const newerKomodo = "2.4.0";
/** An older build than the one in vm.sh, so that updates wait. */
const debianBuild = "20261026-2643";
/** What the VM calls this computer. */
const hostAddress = "10.0.2.2";
const root = join(import.meta.dir, "../..");
const vmName = `machine-${komodoVersion.replaceAll(".", "-")}`;
const project = `machinetest-${komodoVersion.replaceAll(".", "-")}`;
/** Without KVM, everything in the VM takes many times longer. */
const slowness = existsSync("/dev/kvm") ? 1 : 8;
const password = "only for this test";
const folder = await mkdtemp(join(tmpdir(), "machinetest-"));

/** Undone in the opposite order at the end. */
const cleanUps: (() => unknown)[] = [
  () => rm(folder, { recursive: true, force: true }),
];

async function step<T>(title: string, run: () => Promise<T>): Promise<T> {
  const start = performance.now();
  const seconds = () => ((performance.now() - start) / 1000).toFixed(1);
  try {
    const result = await run();
    console.log(`ok      ${seconds().padStart(7)} s  ${title}`);
    return result;
  } catch (error) {
    console.log(`FAILED  ${seconds().padStart(7)} s  ${title}`);
    throw error;
  }
}

/** Asks until there is an answer. `minutes` is meant for a machine with KVM. */
async function until<T>(
  what: string,
  minutes: number,
  ask: () => Promise<T | undefined | false>,
): Promise<T> {
  const end = performance.now() + minutes * slowness * 60_000;
  for (;;) {
    const answer = await ask();
    if (answer) return answer;
    if (performance.now() > end) {
      throw new Error(`Waited too long for ${what}.`);
    }
    await Bun.sleep(1000);
  }
}

function check(isRight: boolean, what: string): asserts isRight {
  if (!isRight) throw new Error(`This isn't true: ${what}`);
}

// Komodo and the den stay on this computer. Each gets a door with TLS, which the VM reaches.

const authority = makeCertificate({ authority: true });
const certificate = makeCertificate({
  signedBy: authority,
  names: `IP:${hostAddress}`,
});

/** Takes TLS off and passes everything on, WebSockets too. */
async function openDoor(): Promise<{
  url: string;
  leadTo(port: number): void;
}> {
  let target = 0;
  const server = createTlsServer(certificate, (outside) => {
    const inside = connect(target, "127.0.0.1");
    outside.pipe(inside).pipe(outside);
    outside.on("error", () => inside.destroy());
    inside.on("error", () => outside.destroy());
    outside.on("close", () => inside.destroy());
    inside.on("close", () => outside.destroy());
  });
  const port = await listen(server);
  cleanUps.push(() => server.close());
  return {
    url: `https://${hostAddress}:${port}`,
    leadTo: (port) => void (target = port),
  };
}

function listen(server: ReturnType<typeof createTcpServer>): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    resolve((server.address() as { port: number }).port);
  });
  return promise;
}

async function freePort(): Promise<number> {
  const server = createTcpServer();
  const port = await listen(server);
  await new Promise((done) => server.close(done));
  return port;
}

async function startKomodo(
  publicUrl: string,
): Promise<{ url: string; update(): Promise<void> }> {
  const port = await freePort();
  const fileOf = (version: string) => `
services:
  mongo:
    image: mongo:7
    command: --quiet --wiredTigerCacheSizeGB 0.25
    healthcheck:
      test: ["CMD", "mongosh", "--quiet", "--eval", "db.runCommand('ping').ok"]
      interval: 2s
      retries: 60
  core:
    image: ghcr.io/moghtech/komodo-core:${version}
    init: true
    depends_on:
      mongo: { condition: service_healthy }
    ports: ["127.0.0.1:${port}:9120"]
    volumes: ["keys:/config/keys"]
    environment:
      KOMODO_DATABASE_ADDRESS: mongo:27017
      KOMODO_BIND_IP: 0.0.0.0
      KOMODO_HOST: ${publicUrl}
      KOMODO_LOCAL_AUTH: "true"
      KOMODO_INIT_ADMIN_USERNAME: admin
      KOMODO_INIT_ADMIN_PASSWORD: only-for-tests
      KOMODO_DISABLE_INIT_RESOURCES: "true"
volumes: { keys: {} }
`;
  let file = fileOf(komodoVersion);
  const compose = async (...args: string[]) => {
    const command = $`docker compose -p ${project} -f - ${args} < ${Buffer.from(file)}`;
    const { exitCode, stdout, stderr } = await command.quiet().nothrow();
    if (exitCode !== 0) throw new Error(stderr.toString());
    return stdout.toString().trim();
  };
  cleanUps.push(() => compose("down", "--volumes", "--timeout", "2"));
  const url = `http://127.0.0.1:${port}`;
  const up = async () => {
    await compose("up", "-d", "--wait");
    await until("Komodo", 1, () =>
      fetch(url).then(
        ({ ok }) => ok,
        () => false,
      ),
    );
  };
  await up();
  return {
    url,
    async update() {
      file = fileOf(newerKomodo);
      await up();
    },
  };
}

async function startDen(
  url: string,
  port: number,
  komodo: { url: string; key: string; secret: string },
) {
  const machines = join(folder, "machines.toml");
  await Bun.write(
    machines,
    '[[machine]]\nname = "Home server"\nsystem = "debian"\nkomodo_server = "home"\n',
  );
  const den = Bun.spawn(["bun", join(root, "dist/main.js")], {
    env: {
      PATH: process.env.PATH,
      NODE_ENV: "production",
      PORT: String(port),
      DEN_URL: url,
      DEN_PASSWORD: password,
      DEN_SESSION_KEY: "only for this test, never for a real den",
      DEN_DATA: join(folder, "data"),
      DEN_MACHINES: machines,
      KOMODO_URL: komodo.url,
      KOMODO_KEY: komodo.key,
      KOMODO_SECRET: komodo.secret,
    },
    stdout: Bun.file(denLog),
    stderr: Bun.file(denLog),
  });
  cleanUps.push(async () => {
    den.kill();
    await den.exited;
  });

  const local = `http://127.0.0.1:${port}`;
  await until("the den", 0.5, async () => {
    check(den.exitCode === null, "the den runs");
    return fetch(`${local}/api/health`).then(
      ({ ok }) => ok,
      () => false,
    );
  });
  let cookie = "";
  const send = (path: string, body: unknown) =>
    fetch(`${local}${path}`, {
      method: "POST",
      headers: { origin: url, cookie },
      body: JSON.stringify(body),
    });
  async function post<T>(path: string, body: unknown): Promise<T> {
    const response = await send(path, body);
    const text = await response.text();
    if (!response.ok) throw new Error(`${path}: ${response.status} ${text}`);
    return (text === "" ? undefined : JSON.parse(text)) as T;
  }
  const login = await send("/api/login", { password });
  check(login.ok, "the den accepts the password");
  cookie = login.headers.get("set-cookie")!.split(";")[0]!;

  /** The first message of the stream has everything. */
  async function state(): Promise<DenState> {
    const leaving = new AbortController();
    const response = await fetch(`${local}/api/events`, {
      headers: { cookie },
      signal: leaving.signal,
    });
    let text = "";
    const decoder = new TextDecoder();
    try {
      for await (const part of response.body!) {
        text += decoder.decode(part, { stream: true });
        const found = /^event: state\ndata: (.*)\n\n/.exec(text);
        if (found) return JSON.parse(found[1]!) as DenState;
      }
    } finally {
      leaving.abort();
    }
    throw new Error("The den sent no state.");
  }

  /** Starts a change and waits for its end. */
  async function change(path: string, body: unknown, minutes: number) {
    const { id } = await post<Operation>(path, body);
    const done = await until(path, minutes, async () =>
      (await state()).operations.find(
        (one) => one.id === id && one.status !== "running",
      ),
    );
    check(
      done.status === "succeeded",
      `"${done.title}" succeeds. It says: ${done.problem}`,
    );
  }
  return { send, post, state, change };
}

const denLog = join(folder, "den.log");

// The machine.

const vm = (...args: string[]) =>
  $`${join(root, "scripts/vm/vm.sh")} ${args}`.env({
    ...process.env,
    VM_IMAGE: imagePath,
    VM_USER_DATA: join(folder, "user-data"),
  });
/** Runs a command as root in the VM. A shell there reads it. */
async function inVm(command: string): Promise<string> {
  const result = await vm("ssh", vmName, "--", command).quiet().nothrow();
  const text = `${result.stdout}${result.stderr}`;
  if (result.exitCode !== 0) {
    throw new Error(`"${command}" ended with ${result.exitCode}:\n${text}`);
  }
  return result.stdout.toString().trim();
}

const imageName = `debian-13-genericcloud-amd64-${debianBuild}.qcow2`;
const cache = process.env.VM_CACHE || join(homedir(), ".cache/snakeden-vm");
const imagePath = join(cache, imageName);

async function downloadImage(): Promise<void> {
  if (existsSync(imagePath)) return;
  await mkdir(cache, { recursive: true });
  const from = `https://cloud.debian.org/images/cloud/trixie/${debianBuild}`;
  const draft = `${imagePath}.part`;
  await $`curl -fsSL --retry 3 -o ${draft} ${from}/${imageName}`;
  const sums = await $`curl -fsSL --retry 3 ${from}/SHA512SUMS`.text();
  const expected = sums
    .split("\n")
    .find((line) => line.endsWith(` ${imageName}`));
  const actual = (await $`sha512sum ${draft}`.text()).split(" ")[0];
  check(expected?.split(" ")[0] === actual, "the image is the one of Debian");
  await rename(draft, imagePath);
}

async function startVm(): Promise<void> {
  const trusted = [authority.cert];
  if (process.env.EXTRA_CA) {
    trusted.push(await Bun.file(process.env.EXTRA_CA).text());
  }
  // JSON is YAML too.
  const settings = {
    ca_certs: { trusted },
    // The automatic updates of Debian would take away what this test wants to install.
    bootcmd: [
      "systemctl mask --now apt-daily.timer apt-daily-upgrade.timer apt-daily.service apt-daily-upgrade.service",
    ],
  };
  await Bun.write(
    join(folder, "user-data"),
    `#cloud-config\n${JSON.stringify(settings)}\n`,
  );
  await vm("down", vmName).quiet().nothrow();
  cleanUps.push(() => vm("down", vmName).quiet().nothrow());
  await vm("up", vmName).quiet();
}

/** Everything that others could connect to, without the numbers of processes. */
const listening = async () =>
  new Set(
    (await inVm("ss -H -tlnp")).split("\n").map((line) => {
      const [, , , address, , program = ""] = line.split(/\s+/);
      return `${address} ${/"([^"]+)"/.exec(program)?.[1]}`;
    }),
  );

async function test(): Promise<void> {
  for (const path of ["main.js", "helper/snakeden-helper-x64.gz"]) {
    if (!existsSync(join(root, "dist", path))) {
      throw new Error(
        `dist/${path} is missing. Run "bun run build" and "bun scripts/build-helper.ts --only x64" first.`,
      );
    }
  }
  const komodoDoor = await openDoor();
  const denDoor = await openDoor();

  const { url: komodoUrl, update: updateKomodo } = await step(
    `Komodo ${komodoVersion} starts`,
    () => startKomodo(komodoDoor.url),
  );
  komodoDoor.leadTo(Number(new URL(komodoUrl).port));
  const komodo = KomodoClient(komodoUrl, {
    type: "api-key",
    params: await createKey(komodoUrl),
  });
  const { user_id, ...key } = await limitedKey(komodo);
  await komodo.write("UpdateUserBasePermissions", {
    user_id,
    create_servers: true,
  });

  const denPort = await freePort();
  denDoor.leadTo(denPort);
  const den = await step("The den starts", () =>
    startDen(denDoor.url, denPort, { url: komodoUrl, ...key }),
  );
  const attic = async (): Promise<Machine | undefined> =>
    (await den.state()).machines.find(({ id }) => id === "attic");
  const app = async () =>
    (await den.state()).apps.find(({ id }) => id === "attic/clock");
  const inKomodo = async () =>
    (await komodo.read("ListServers", {})).find(({ name }) => name === "attic");

  await step("The image of Debian is here", downloadImage);
  await step("The VM starts", startVm);
  const listeningBefore = await listening();

  async function pasteCommand(): Promise<void> {
    const { command, appsProblem } = await den.post<Invitation>(
      "/api/machines/invite",
      { name: "Attic" },
    );
    check(appsProblem === undefined, `it can run apps: ${appsProblem}`);
    console.log((await inVm(`${command} --yes`)).replace(/^/gm, "        | "));
  }
  await step("The pasted command adds it", pasteCommand);
  const system = await step("The den shows what it reports", () =>
    until("its report", 3, async () => {
      const machine = await attic();
      const isReady = machine?.online && machine.capabilities.includes("apps");
      return isReady ? machine.system : undefined;
    }),
  );
  check(system.name.startsWith("Debian GNU/Linux 13"), "it runs Debian 13");
  check((await inKomodo())?.info.state === "Ok", "Komodo is connected to it");
  check(
    (await den.state()).alerts.every(({ machineId }) => machineId !== "attic"),
    "nothing about it is an alert",
  );

  await step("An app starts on it", async () => {
    await komodo.write("CreateStack", {
      name: "clock",
      config: {
        server_id: "attic",
        file_contents:
          "services:\n  clock:\n    image: busybox:stable\n    init: true\n    restart: unless-stopped\n    command: sleep infinity\n",
      },
    });
    const done = await komodo.execute_and_poll("DeployStack", {
      stack: "clock",
    });
    if (!("success" in done) || !done.success) {
      throw new Error(JSON.stringify(done));
    }
    await until("the app", 2, async () => (await app())?.state === "running");
  });

  await step("Nothing new listens on it", async () => {
    const added = [...(await listening()).difference(listeningBefore)];
    check(added.length === 0, `no new port is open: ${added.join(", ")}`);
  });

  const waiting = await step("It finds updates", () =>
    until("updates", 5, async () => {
      const { updates } = (await attic())?.system ?? {};
      return updates && updates.count > 0 && updates;
    }),
  );
  await step(`It installs ${waiting.count} updates`, async () => {
    await den.change(
      "/api/machines/updates/install",
      { id: "attic", seen: waiting.id },
      20,
    );
    const left = (await attic())?.system?.updates?.count;
    check(left === 0, `no update is left: ${left}`);
  });

  await step("It restarts, and the app comes back", async () => {
    const { bootId } = (await attic())!.system!;
    await den.change(
      "/api/machines/restart",
      { id: "attic", seen: bootId, apps: ["attic/clock"] },
      12,
    );
    check((await attic())?.system?.bootId !== bootId, "it has restarted");
    check((await app())?.state === "running", "the app runs again");
  });

  if (komodoVersion !== newerKomodo) {
    await step(`It follows Komodo to ${newerKomodo}`, async () => {
      const startedAt = () =>
        inVm("docker inspect --format '{{.State.StartedAt}}' clock-clock-1");
      const before = await startedAt();
      await updateKomodo();
      // The den compares the versions every five minutes.
      await until("Periphery to follow", 9, async () =>
        (
          await inVm("docker ps --format '{{.Image}}' --filter name=periphery")
        ).endsWith(`:${newerKomodo}`),
      );
      await until(
        "the end of the change",
        2,
        async () =>
          (await den.state()).operations.find(
            ({ action }) => action === "update-periphery",
          )?.status === "succeeded",
      );
      await until(
        "Komodo to see it",
        1,
        async () => (await inKomodo())?.info.state === "Ok",
      );
      check((await startedAt()) === before, "the app has kept running");
      check((await app())?.state === "running", "the den sees the app");
    });
  }

  await step("It can't be removed while the app runs", async () => {
    const response = await den.send("/api/machines/remove", { id: "attic" });
    const text = await response.text();
    check(response.status === 409, `the den refuses: ${text}`);
    check(text.includes("Clock"), `the den names the app: ${text}`);
  });
  await step("The app stops", async () => {
    await den.change(
      "/api/apps/action",
      { id: "attic/clock", action: "stop" },
      3,
    );
    await until("the end", 1, async () => (await app())?.state === "stopped");
  });
  await step("It leaves", async () => {
    await den.change("/api/machines/remove", { id: "attic" }, 5);
    check((await attic()) === undefined, "the den has forgotten it");
    await until("the app to go", 1, async () => (await app()) === undefined);
    check((await inKomodo()) === undefined, "Komodo has forgotten it");
  });
  await step("Nothing of SnakeDen is left on it", () =>
    // The helper takes itself away last.
    until("the end of the helper", 1, async () => {
      const left = await inVm(
        "ls -d /var/lib/snakeden/*.json /var/lib/snakeden/bin /etc/systemd/system/snakeden* /usr/local/bin/snakeden-helper /etc/komodo/snakeden 2>/dev/null; pgrep -l 'snakeden|periphery'; docker ps -a --format '{{.Names}}' | grep -v clock; true",
      );
      return left === "" || (console.log(`        | ${left}`), false);
    }),
  );

  await step("The pasted command adds it again", async () => {
    await pasteCommand();
    await until("it to be ready for apps", 3, async () =>
      (await attic())?.capabilities.includes("apps"),
    );
  });
  await step("It is locked out and can't come back", async () => {
    await den.post("/api/machines/expel", { id: "attic" });
    await until("the den to forget it", 1, async () => !(await attic()));
    check((await inKomodo()) === undefined, "Komodo has forgotten it");
    await until("the helper to notice", 2, async () =>
      (await inVm("snakeden-helper status 2>&1; true")).includes(
        "Not connected",
      ),
    );
  });
}

let failed = false;
try {
  await test();
  console.log(`Everything works with Komodo ${komodoVersion}.`);
} catch (error) {
  failed = true;
  console.error(error instanceof Error ? error.message : error);
  const tail = async (title: string, text: Promise<string>) =>
    console.error(`\n--- ${title}\n${await text.catch(String)}`);
  await tail("The den", $`tail -n 50 ${denLog}`.quiet().text());
  await tail(
    "The machine",
    inVm(
      "journalctl --no-pager -n 80 -u 'snakeden*'; docker ps -a; docker logs --tail 30 snakeden-periphery 2>&1; true",
    ),
  );
}
if (failed && process.env.KEEP) {
  console.error(`Everything still runs. The files are in ${folder}.`);
} else {
  for (const cleanUp of cleanUps.reverse()) await cleanUp();
}
process.exit(failed ? 1 : 0);
