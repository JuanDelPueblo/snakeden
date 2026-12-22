// Runs the whole setup on a clean machine, twice, and opens the den.
//
//   bun scripts/setup-test.ts vm       a Debian 13 in QEMU, as in the checks on GitHub
//   bun scripts/setup-test.ts docker   Docker in Docker, which is faster
//
// Certificates come from Pebble and the config repo from a pretend Git host, both
// started by setup-world.ts. Nothing reaches Let's Encrypt, Cloudflare or GitHub.
// KEEP=1 leaves everything running. PRELOAD=1 copies the images into the VM instead
// of letting it download them.
import { $ } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startWorld, stopWorld, type World } from "./setup-world.ts";
import { versions } from "../src/setup/layout.ts";

type Machine = {
  /** Where the machine finds this computer. */
  host: string;
  /** Where this computer finds port 443 of the machine. */
  https: { address: string; port: number };
  run: (script: string) => Promise<{ code: number; out: string }>;
  copy: (from: string, to: string) => Promise<void>;
  loadImages: (images: string[]) => Promise<void>;
  restart: () => Promise<void>;
  down: () => Promise<void>;
};

const kind = process.argv[2];
if (kind !== "vm" && kind !== "docker") {
  console.error("Use: bun scripts/setup-test.ts vm|docker");
  process.exit(1);
}

const version = "0000000000000000000000000000000000000000";
const den = `ghcr.io/juandelpueblo/snakeden:${version}`;
const setupImage = `${den}-setup`;
const komodo = process.env.KOMODO_VERSION || versions.komodo;
const password = "only-for-this-test";

const started = Date.now();
let failures = 0;
const say = (line: string) =>
  console.log(`[${((Date.now() - started) / 1000).toFixed(0)} s] ${line}`);

function expect(what: string, holds: boolean, details = "") {
  say(`${holds ? "ok  " : "FAIL"} ${what}`);
  if (holds) return;
  failures++;
  if (details) console.log(details);
}

const folder = await mkdtemp(join(tmpdir(), "setup-test-"));
let machine: Machine | undefined;
try {
  await buildImages();
  machine = kind === "vm" ? await startVm() : await startDocker();
  const world = await startWorld(machine.host);
  await test(machine, world);
} catch (error) {
  failures++;
  console.error(error);
} finally {
  if (failures > 0 && machine) {
    const { out } = await machine.run(
      "docker ps -a; for c in $(docker ps -aq); do echo; docker inspect -f '{{.Name}}' $c; docker logs --tail 30 $c 2>&1; done",
    );
    console.log(out);
  }
  if (!process.env.KEEP) {
    await machine?.down();
    await stopWorld();
  }
  await rm(folder, { recursive: true, force: true });
}
say(failures === 0 ? "Everything works." : `${failures} checks failed.`);
process.exit(failures === 0 ? 0 : 1);

async function test(on: Machine, world: World) {
  await on.loadImages(
    kind === "docker" || process.env.PRELOAD
      ? [
          den,
          setupImage,
          `traefik:${versions.traefik}`,
          `mongo:${versions.mongo}`,
          `ghcr.io/moghtech/komodo-core:${komodo}`,
          `ghcr.io/moghtech/komodo-periphery:${komodo}`,
        ]
      : [den, setupImage],
  );
  await on.run("mkdir -p /root/test");
  await on.copy("setup.sh", "/root/test/setup.sh");
  await on.copy(world.certificate, world.answers.SNAKEDEN_ACME_CA!);
  const answers = join(folder, "answers");
  await Bun.write(
    answers,
    Object.entries({
      ...world.answers,
      SNAKEDEN_MODE: "new",
      SNAKEDEN_MACHINE: "Cloud server",
      SNAKEDEN_DOMAIN: "example.com",
      SNAKEDEN_LISTEN: "everyone",
      SNAKEDEN_PASSWORD: password,
      SNAKEDEN_KOMODO_VERSION: komodo,
    })
      .map(([name, value]) => `${name}=${value}\n`)
      .join(""),
  );
  await on.copy(answers, "/root/test/answers");
  const setup = (options: string) =>
    on.run(
      `cd /root/test && SNAKEDEN_VERSION=${version} sh setup.sh ${options} </dev/null 2>&1`,
    );

  const plan = await setup("--plan --yes --answers /root/test/answers");
  console.log(plan.out);
  expect("the plan works", plan.code === 0);
  const untouched = await on.run(
    "docker ps -aq; ls -A /etc/snakeden 2>/dev/null",
  );
  expect(
    "the plan changes nothing",
    untouched.out.trim() === "",
    untouched.out,
  );

  say("First run");
  const first = await setup("--yes --answers /root/test/answers");
  console.log(first.out);
  expect("the first run works", first.code === 0);
  expect(
    "it prints the address",
    first.out.includes("https://den.example.com"),
  );
  for (const secret of [
    password,
    ...Object.entries(world.answers)
      .filter(([name]) => name.endsWith("TOKEN"))
      .map(([, value]) => value),
  ]) {
    expect("it doesn't print a secret", !first.out.includes(secret));
  }
  if (first.code !== 0) return;

  const before = await snapshot(on);
  say("Second run");
  const second = await setup("--yes");
  console.log(second.out);
  expect("the second run works", second.code === 0);
  expect("it finds nothing to do", second.out.includes("Nothing to do"));
  const after = await snapshot(on);
  expect("it changes nothing", before === after, difference(before, after));

  await openDen(on, world);
  const modes = await on.run(
    "find /etc/snakeden/secrets -type f ! -perm 600; stat -c '%a %U' /etc/snakeden/secrets",
  );
  expect(
    "only root can read the secrets",
    modes.out.trim() === "700 root",
    modes.out,
  );
  const committed = await on.run(
    `cat /etc/snakeden/secrets/*.env /etc/snakeden/secrets/apps/*.env | grep -v USERNAME | cut -d= -f2- > /tmp/values; grep -rFf /tmp/values /etc/snakeden/repo; rm /tmp/values`,
  );
  expect(
    "the config repo has no secret",
    committed.out.trim() === "",
    committed.out,
  );

  say("Restart of the machine");
  await on.restart();
  await openDen(on, world);
  const third = await setup("--yes");
  expect(
    "a third run finds nothing to do",
    third.out.includes("Nothing to do"),
    third.out,
  );
}

/** Everything that a second run must leave alone. */
async function snapshot(on: Machine): Promise<string> {
  const { out } = await on.run(
    [
      "docker ps -a --no-trunc --format '{{.ID}} {{.Names}} {{.Image}}' | sort",
      "docker inspect -f '{{.Name}} {{.State.StartedAt}}' $(docker ps -q) | sort",
      "docker volume ls -q | sort",
      "docker network ls --no-trunc --format '{{.ID}} {{.Name}}' | sort",
      "docker image ls --no-trunc -q | sort -u",
      "find /etc/snakeden /etc/sysctl.d -type f -not -path '*/.git/*' -not -path '*/komodo-daily/*' -exec sha256sum {} + | sort -k2",
      "find /etc/snakeden -not -path '*/.git*' -not -path '*/komodo-daily*' -printf '%p %m %U %T@\\n' | sort",
      "cat /etc/snakeden/repo/.git/refs/heads/*",
    ].join("; "),
  );
  return out;
}

function difference(before: string, after: string): string {
  const [old, now] = [before.split("\n"), after.split("\n")];
  return [
    ...old.filter((line) => !now.includes(line)).map((line) => `- ${line}`),
    ...now.filter((line) => !old.includes(line)).map((line) => `+ ${line}`),
  ].join("\n");
}

async function openDen(on: Machine, world: World) {
  const { address, port } = on.https;
  const ask = (path: string, ...options: string[]) =>
    $`curl -sS --max-time 10 --noproxy '*' --cacert ${world.root} --connect-to ::${address}:${port} ${options} https://den.example.com${path}`
      .quiet()
      .nothrow();
  let health = await ask("/api/health");
  // After a restart, Traefik answers before SnakeDen does.
  const isUp = () => health.stdout.toString().includes('"ok":true');
  for (let i = 0; i < 60 && !isUp(); i++) {
    await Bun.sleep(3000);
    health = await ask("/api/health");
  }
  expect(
    "the den opens with a certificate from the test authority",
    isUp(),
    health.stderr.toString() + health.stdout.toString(),
  );
  const jar = join(folder, "cookies");
  const login = await ask(
    "/api/login",
    ...["-c", jar, "-H", "Origin: https://den.example.com"],
    ...["-H", "Content-Type: application/json", "-w", "%{http_code}"],
    ...["-d", JSON.stringify({ password })],
  );
  expect(
    "the password works",
    /20[04]$/.test(login.stdout.toString()),
    login.stdout.toString(),
  );
  // The stream never ends, so curl gives up after a while and still has the first message.
  let state = "";
  for (let i = 0; i < 20; i++) {
    state = (
      await ask("/api/events", "-b", jar, "-N", "--max-time", "4")
    ).stdout.toString();
    if (/"name":"Cloud server"/.test(state) && /"online":true/.test(state))
      break;
    await Bun.sleep(3000);
  }
  expect(
    "the den sees the machine through Komodo",
    /"name":"Cloud server"/.test(state) && /"online":true/.test(state),
    state.slice(0, 3000),
  );
}

async function buildImages() {
  say("Building the images");
  if (process.env.IMAGES) return;
  await $`docker build -q -t ${den} .`.quiet();
  await $`docker build -q --target setup -t ${setupImage} .`.quiet();
}

async function pipeImages(images: string[], into: string[]) {
  say(`Copying ${images.length} images`);
  for (const image of images) {
    await $`docker image inspect ${image} || docker pull ${image}`.quiet();
  }
  await $`docker save ${images} | ${into}`.quiet();
}

async function startVm(): Promise<Machine> {
  say("Starting a clean Debian");
  const vm = join(import.meta.dir, "vm/vm.sh");
  const name = "setup-test";
  const port = 24443;
  await $`${vm} up ${name}`.env({
    ...process.env,
    VM_FORWARD: `${port}:443`,
  });
  const run: Machine["run"] = async (script) => {
    const { exitCode, stdout } = await $`${vm} ssh ${name} -- ${script}`
      .quiet()
      .nothrow();
    return { code: exitCode, out: stdout.toString() };
  };
  return {
    host: "10.0.2.2",
    https: { address: "127.0.0.1", port },
    run,
    copy: async (from, to) => void (await $`${vm} copy ${name} ${from} ${to}`),
    loadImages: async (images) => {
      const docker = await run(
        // setup.sh installs Docker when it is missing. The images have to be there before, so this
        // lets it do only that.
        "command -v docker",
      );
      if (docker.code !== 0) {
        await $`${vm} copy ${name} setup.sh /root/setup.sh`;
        const { code, out } = await run(
          "SNAKEDEN_INSTALL_DOCKER=yes sh /root/setup.sh --only-docker </dev/null 2>&1",
        );
        console.log(out);
        expect("setup.sh installs Docker", code === 0);
      }
      await pipeImages(images, [vm, "ssh", name, "--", "docker load"]);
    },
    restart: async () => void (await $`${vm} restart ${name}`),
    down: async () => void (await $`${vm} down ${name}`),
  };
}

async function startDocker(): Promise<Machine> {
  say("Starting Docker in Docker");
  const name = "setup-test";
  const port = 24443;
  await $`docker rm -f -v ${name}`.quiet().nothrow();
  await $`docker run -d --privileged --name ${name} -e DOCKER_TLS_CERTDIR= -p 127.0.0.1:${port}:443 docker:29-dind`.quiet();
  const run: Machine["run"] = async (script) => {
    const { exitCode, stdout } = await $`docker exec ${name} sh -c ${script}`
      .quiet()
      .nothrow();
    return { code: exitCode, out: stdout.toString() };
  };
  const ready = async () => {
    for (let i = 0; i < 60; i++) {
      if ((await run("docker info")).code === 0) return;
      await Bun.sleep(1000);
    }
    throw new Error("Docker in Docker didn't start.");
  };
  await ready();
  // Periphery looks at it, and Alpine has none.
  await run("test -e /etc/hostname || hostname > /etc/hostname");
  const gateway =
    await $`docker inspect -f ${"{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}"} ${name}`.text();
  return {
    host: gateway.trim(),
    https: { address: "127.0.0.1", port },
    run,
    copy: async (from, to) =>
      void (await $`docker cp ${from} ${name}:${to}`.quiet()),
    loadImages: (images) =>
      pipeImages(images, ["docker", "exec", "-i", name, "docker", "load"]),
    restart: async () => {
      await $`docker restart ${name}`.quiet();
      await ready();
    },
    down: async () => void (await $`docker rm -f -v ${name}`.quiet()),
  };
}
