// Runs the whole setup on a clean machine, twice, and opens the den.
//
//   bun scripts/setup-test.ts vm       a Debian 13 in QEMU, as in the checks on GitHub
//   bun scripts/setup-test.ts docker   Docker in Docker, which is faster
//
// Add "existing" for a machine that has a Traefik and an older Komodo already. Setup first uses
// them as they are, then takes them over, and then updates Komodo. Add "machine" after "vm" to let
// a second machine join the new den with the command from "Add machine". That one reaches the den at
// port 443 of this computer, so this user must be allowed to use it:
//   sudo sysctl net.ipv4.ip_unprivileged_port_start=443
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
import type { Invitation } from "../src/core/machine-care.ts";
import type { DenState } from "../src/core/types.ts";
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
const scenario = process.argv[3] || "clean";
const tests = {
  clean: testClean,
  existing: testExisting,
  machine: testMachine,
};
if (
  (kind !== "vm" && kind !== "docker") ||
  !(scenario in tests) ||
  (scenario === "machine" && kind !== "vm")
) {
  console.error("Use: bun scripts/setup-test.ts vm|docker [existing|machine]");
  process.exit(1);
}
const hasExisting = scenario === "existing";

const version = "0000000000000000000000000000000000000000";
const den = `ghcr.io/juandelpueblo/snakeden:${version}`;
const setupImage = `${den}-setup`;
const komodo = process.env.KOMODO_VERSION || versions.komodo;
const oldKomodo = "2.3.4";
const password = "only-for-this-test";
const vmScript = join(import.meta.dir, "vm/vm.sh");
/** In the plan when the den's user becomes an administrator. */
const makesAdmin = "in Komodo an administrator";
const secondVm = "setup-test-attic";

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
const jar = join(folder, "cookies");
let machine: Machine | undefined;
try {
  await buildImages();
  machine = kind === "vm" ? await startVm() : await startDocker();
  // Not example.com: the den takes komodo.example.com for the placeholder in Komodo's own settings.
  const world = await startWorld(machine.host, { domain: "example.org" });
  const setup = await prepare(machine, world);
  await tests[scenario as keyof typeof tests](machine, world, setup);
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
    if (scenario === "machine") await $`${vmScript} down ${secondVm}`.nothrow();
    await machine?.down();
    await stopWorld();
  }
  await rm(folder, { recursive: true, force: true });
}
say(failures === 0 ? "Everything works." : `${failures} checks failed.`);
process.exit(failures === 0 ? 0 : 1);

type RunSetup = (options: string) => Promise<{ code: number; out: string }>;

/** Everything that the machine needs before setup runs. */
async function prepare(on: Machine, world: World): Promise<RunSetup> {
  await on.loadImages(
    kind === "docker" || process.env.PRELOAD
      ? [
          den,
          setupImage,
          `traefik:${versions.traefik}`,
          `mongo:${versions.mongo}`,
          ...[komodo, ...(hasExisting ? [oldKomodo] : [])].flatMap((tag) => [
            `ghcr.io/moghtech/komodo-core:${tag}`,
            `ghcr.io/moghtech/komodo-periphery:${tag}`,
          ]),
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
      SNAKEDEN_MACHINE: "Cloud server",
      SNAKEDEN_DOMAIN: "example.org",
      SNAKEDEN_LISTEN: "everyone",
      SNAKEDEN_PASSWORD: password,
      SNAKEDEN_KOMODO_VERSION: komodo,
    })
      .map(([name, value]) => `${name}=${value}\n`)
      .join(""),
  );
  await on.copy(answers, "/root/test/answers");
  return async (options) => {
    const result = await on.run(
      `cd /root/test && SNAKEDEN_VERSION=${version} sh setup.sh ${options} </dev/null 2>&1`,
    );
    console.log(result.out);
    return result;
  };
}

async function testClean(on: Machine, world: World, setup: RunSetup) {
  const plan = await setup("--plan --yes --answers /root/test/answers");
  expect("the plan works", plan.code === 0);
  const untouched = await on.run(
    "docker ps -aq; ls -A /etc/snakeden 2>/dev/null",
  );
  expect(
    "the plan changes nothing",
    untouched.out.trim() === "",
    untouched.out,
  );

  say("A run that is interrupted while Komodo starts");
  const interrupted = setup("--yes --answers /root/test/answers");
  await on.run(
    `for i in $(seq 180); do
       if docker ps --format '{{.Names}}' | grep -q komodo-core; then
         docker kill $(docker ps -q --filter ancestor=${setupImage}); break
       fi
       sleep 1
     done`,
  );
  expect("an interrupted run fails", (await interrupted).code !== 0);

  say("First run");
  const first = await setup("--yes --answers /root/test/answers");
  expect("the first run works", first.code === 0);
  expect(
    "it prints the address",
    first.out.includes("https://den.example.org"),
  );
  expect("SnakeDen may install apps", first.out.includes(makesAdmin));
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

/** A Traefik and a Komodo the way somebody else may have set them up. */
async function startExisting(on: Machine, world: World) {
  const traefik = `services:
  proxy:
    image: traefik:${versions.traefik}
    restart: unless-stopped
    command:
      - --providers.docker=true
      - --providers.docker.exposedbydefault=false
      - --entrypoints.http.address=:80
      - --entrypoints.https.address=:443
      - --certificatesresolvers.letsencrypt.acme.storage=/acme/acme.json
      - --certificatesresolvers.letsencrypt.acme.dnschallenge.provider=cloudflare
      - --certificatesresolvers.letsencrypt.acme.dnschallenge.resolvers=${world.answers.SNAKEDEN_DNS_RESOLVERS}
      - --certificatesresolvers.letsencrypt.acme.dnschallenge.propagation.disableanschecks=true
      - --certificatesresolvers.letsencrypt.acme.dnschallenge.propagation.requireallrns=true
      - --certificatesresolvers.letsencrypt.acme.caserver=${world.answers.SNAKEDEN_ACME_SERVER}
      - --certificatesresolvers.letsencrypt.acme.cacertificates=/ca.pem
    env_file: ./traefik.env
    environment:
      # Without it, Traefik would ask the real Cloudflare.
      CLOUDFLARE_BASE_URL: ${world.answers.SNAKEDEN_CLOUDFLARE_API}
    ports: ["80:80", "443:443"]
    networks: [edge]
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - ./acme:/acme
      - ${world.answers.SNAKEDEN_ACME_CA}:/ca.pem:ro
networks:
  edge: { name: edge }
`;
  // Like the one in Komodo's documentation.
  const komodoFile = `services:
  mongo:
    image: mongo:${versions.mongo}
    restart: unless-stopped
    command: --quiet --wiredTigerCacheSizeGB 0.25
    volumes: [mongo-data:/data/db, mongo-config:/data/configdb]
    environment:
      MONGO_INITDB_ROOT_USERNAME: \${KOMODO_DATABASE_USERNAME}
      MONGO_INITDB_ROOT_PASSWORD: \${KOMODO_DATABASE_PASSWORD}
  core:
    image: ghcr.io/moghtech/komodo-core:${oldKomodo}
    init: true
    restart: unless-stopped
    depends_on: [mongo]
    ports: [9120:9120]
    env_file: ./compose.env
    environment:
      KOMODO_DATABASE_ADDRESS: mongo:27017
    volumes: [keys:/config/keys, ./backups:/backups]
  periphery:
    image: ghcr.io/moghtech/komodo-periphery:${oldKomodo}
    init: true
    restart: unless-stopped
    depends_on: [core]
    env_file: ./compose.env
    volumes:
      - keys:/config/keys
      - /var/run/docker.sock:/var/run/docker.sock
      - /proc:/proc
      - /etc/komodo:/etc/komodo
volumes: { mongo-data: {}, mongo-config: {}, keys: {} }
`;
  const settings = `KOMODO_DATABASE_USERNAME=owner
KOMODO_DATABASE_PASSWORD=only-for-this-database
KOMODO_BIND_IP=0.0.0.0
KOMODO_HOST=https://komodo.example.org
KOMODO_PERIPHERY_PUBLIC_KEY=file:/config/keys/periphery.pub
KOMODO_LOCAL_AUTH=true
KOMODO_INIT_ADMIN_USERNAME=owner
KOMODO_INIT_ADMIN_PASSWORD=only-for-this-person
KOMODO_JWT_SECRET=only-for-this-token-only-for-this-token
KOMODO_FIRST_SERVER_NAME=vps
PERIPHERY_CORE_ADDRESS=ws://core:9120
PERIPHERY_CONNECT_AS=vps
PERIPHERY_CORE_PUBLIC_KEYS=file:/config/keys/core.pub
`;
  const place = {
    "/opt/traefik/compose.yaml": traefik,
    "/opt/traefik/traefik.env": `CF_DNS_API_TOKEN=${world.answers.SNAKEDEN_CLOUDFLARE_TOKEN}\n`,
    "/opt/komodo/compose.yaml": komodoFile,
    "/opt/komodo/compose.env": settings,
  };
  await on.run("mkdir -p /opt/traefik /opt/komodo");
  for (const [path, text] of Object.entries(place)) {
    const file = join(folder, "file");
    await Bun.write(file, text);
    await on.copy(file, path);
  }
  // The image of setup has Compose, whatever the machine has.
  const compose = (options: string) =>
    on.run(
      `docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v /opt:/opt --entrypoint docker ${setupImage} compose ${options} 2>&1`,
    );
  for (const options of [
    "-p web -f /opt/traefik/compose.yaml up -d",
    "-p my-komodo --env-file /opt/komodo/compose.env -f /opt/komodo/compose.yaml up -d",
  ]) {
    const { code, out } = await compose(options);
    if (code !== 0) throw new Error(out);
  }
  await on.run(
    "for i in $(seq 60); do docker logs my-komodo-periphery-1 2>&1 | grep -q 'Logged in' && break; sleep 1; done",
  );
}

async function testExisting(on: Machine, world: World, setup: RunSetup) {
  await startExisting(on, world);
  /** What the containers of the two are, and since when they run. */
  const theirs = async () =>
    (
      await on.run(
        "for p in web my-komodo; do docker inspect -f '{{.Name}} {{.Id}} {{.State.StartedAt}}' $(docker ps -q --filter label=com.docker.compose.project=$p); done | sort",
      )
    ).out;
  const nothingToDo = async (when: string) => {
    const before = await snapshot(on);
    const { out } = await setup("--yes");
    const after = await snapshot(on);
    expect(
      `another run ${when} changes nothing`,
      out.includes("Nothing to do") && before === after,
      difference(before, after),
    );
  };
  const before = await theirs();

  say("Setup uses them as they are");
  const used = await setup("--yes --answers /root/test/answers");
  expect("setup works", used.code === 0);
  if (used.code !== 0) return;
  expect("it leaves their containers alone", (await theirs()) === before);
  expect(
    "SnakeDen gets no administrator's rights in their Komodo",
    !used.out.includes(makesAdmin),
  );
  await openDen(on, world);
  await nothingToDo("with what was there");

  say("Setup takes them over");
  const taken = await on.run(
    `cd /root/test && SNAKEDEN_TAKE_OVER=yes SNAKEDEN_VERSION=${version} sh setup.sh --yes </dev/null 2>&1`,
  );
  console.log(taken.out);
  expect("the takeover works", taken.code === 0);
  expect("it leaves their containers alone", (await theirs()) === before);
  const kept = await on.run(
    "cd /etc/snakeden && cat repo/cloud-server/traefik/compose.yaml repo/cloud-server/komodo/compose.yaml && find backups -type f | head -50",
  );
  expect(
    "both are in the config repo and Komodo has a backup",
    /my-komodo/.test(kept.out) &&
      /\bweb\b/.test(kept.out) &&
      /core\.key/.test(kept.out),
    kept.out,
  );
  expect(
    "the config repo has no secret",
    !/only-for-this|CF_DNS_API_TOKEN=/.test(kept.out),
  );
  await nothingToDo("after the takeover");

  say("Update of Komodo");
  const clone = join(folder, "clone");
  const { port } = new URL(world.answers.SNAKEDEN_REPO!);
  const git = (...options: string[]) =>
    $`git -c user.name=Test -c user.email=test@example.com -c ${`http.extraHeader=Authorization: Basic ${Buffer.from(`x-access-token:${world.answers.SNAKEDEN_REPO_TOKEN}`).toString("base64")}`} ${options}`
      .env({ ...process.env, NO_PROXY: "127.0.0.1" })
      .quiet();
  await git("clone", `http://127.0.0.1:${port}/home/config`, clone);
  const path = join(clone, "cloud-server/komodo/compose.yaml");
  const text = await Bun.file(path).text();
  await Bun.write(
    path,
    text.replaceAll(`:${oldKomodo}`, `:${versions.komodo}`),
  );
  await git("-C", clone, "commit", "-am", "Update Komodo");
  await git("-C", clone, "push");
  const updated = await setup("update komodo");
  expect("the update works", updated.code === 0);
  const images = await on.run("docker ps --format '{{.Image}}'");
  expect(
    "the new version runs",
    images.out.includes(`komodo-core:${versions.komodo}`) &&
      !images.out.includes(oldKomodo),
    images.out,
  );
  await openDen(on, world);
  await nothingToDo("after the update");
}

async function waitFor(check: () => Promise<boolean>): Promise<boolean> {
  for (let i = 0; i < 60; i++) {
    if (await check()) return true;
    await Bun.sleep(3000);
  }
  return false;
}

/** A second machine joins the den, as somebody would do it by hand. */
async function testMachine(on: Machine, world: World, setup: RunSetup) {
  const first = await setup("--yes --answers /root/test/answers");
  expect("setup works", first.code === 0);
  if (first.code !== 0) return;
  await openDen(on, world);

  say("Starting a second machine");
  const settings = {
    ca_certs: { trusted: [await Bun.file(world.root).text()] },
  };
  const userData = join(folder, "user-data");
  await Bun.write(userData, `#cloud-config\n${JSON.stringify(settings)}\n`);
  await $`${vmScript} up ${secondVm}`.env({
    ...process.env,
    VM_MEMORY: "2048",
    VM_USER_DATA: userData,
  });
  const inSecond = async (script: string) => {
    const { exitCode, stdout, stderr } =
      await $`${vmScript} ssh ${secondVm} -- ${script}`.quiet().nothrow();
    return { code: exitCode, out: `${stdout}${stderr}` };
  };
  // Its containers need a name server too, because /etc/hosts is only for the machine itself.
  const dns = `listen-address=10.0.2.15
bind-interfaces
no-resolv
server=10.0.2.3
address=/example.org/${on.host}`;
  const names = await inSecond(`set -e
mkdir -p /etc/dnsmasq.d /etc/docker
echo '${dns}' > /etc/dnsmasq.d/test.conf
echo '{"dns":["10.0.2.15"]}' > /etc/docker/daemon.json
echo '${on.host} den.example.org komodo.example.org' >> /etc/hosts
apt-get -qq update
apt-get -qq install -y dnsmasq >/dev/null`);
  if (names.code !== 0) throw new Error(names.out);

  const invited = await browser(on, world)(
    "/api/machines/invite",
    ...["-b", jar, "-H", "Origin: https://den.example.org"],
    ...["-H", "Content-Type: application/json"],
    ...["-d", JSON.stringify({ name: "Attic" })],
  );
  const { command, appsProblem } = JSON.parse(
    invited.stdout.toString(),
  ) as Invitation;
  expect(
    "a new machine will be able to run apps",
    command !== undefined && appsProblem === undefined,
    invited.stdout.toString().replace(/"command":"[^"]*"/, ""),
  );
  const joined = await inSecond(`${command} --yes`);
  console.log(joined.out);
  expect("the command from the den works", joined.code === 0);
  const attic = async () =>
    (await denState(on, world)).machines.find(({ id }) => id === "attic");
  const isReady = await waitFor(async () => {
    const machine = await attic();
    return Boolean(
      machine?.online &&
      machine.system &&
      machine.capabilities.includes("apps"),
    );
  });
  expect(
    "the den shows the machine, and it can run apps",
    isReady,
    JSON.stringify(await attic(), null, 2),
  );
  const again = await setup("--yes");
  expect(
    "another run of setup finds nothing to do",
    again.out.includes("Nothing to do"),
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
      "find /etc/snakeden /etc/sysctl.d /opt -type f -not -path '*/.git/*' -not -path '*/komodo-daily/*' -exec sha256sum {} + | sort -k2",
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

/** Asks the den the way a browser does. */
function browser(
  { https: { address, port } }: Machine,
  { root }: World,
): (path: string, ...options: string[]) => Promise<$.ShellOutput> {
  return (path, ...options) =>
    $`curl -sS --max-time 10 --noproxy '*' --cacert ${root} --connect-to ::${address}:${port} ${options} https://den.example.org${path}`
      .quiet()
      .nothrow();
}

/** The first message of the stream. It never ends, so curl gives up after a while. */
async function denState(on: Machine, world: World): Promise<DenState> {
  const { stdout } = await browser(on, world)(
    "/api/events",
    ...["-b", jar, "-N", "--max-time", "4"],
  );
  const data = /^data: (.*)$/m.exec(stdout.toString())?.[1];
  return JSON.parse(data ?? '{"machines":[]}') as DenState;
}

async function openDen(on: Machine, world: World) {
  const ask = browser(on, world);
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
  const login = await ask(
    "/api/login",
    ...["-c", jar, "-H", "Origin: https://den.example.org"],
    ...["-H", "Content-Type: application/json", "-w", "%{http_code}"],
    ...["-d", JSON.stringify({ password })],
  );
  expect(
    "the password works",
    /20[04]$/.test(login.stdout.toString()),
    login.stdout.toString(),
  );
  const isOnline = await waitFor(async () =>
    (await denState(on, world)).machines.some(
      ({ name, online }) => name === "Cloud server" && online,
    ),
  );
  expect(
    "the den sees the machine through Komodo",
    isOnline,
    JSON.stringify((await denState(on, world)).machines, null, 2),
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
  const vm = vmScript;
  const name = "setup-test";
  const port = scenario === "machine" ? 443 : 24443;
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
