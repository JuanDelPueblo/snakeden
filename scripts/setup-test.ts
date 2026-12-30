// Runs `snakeden setup` as on a new machine, from nothing to a den that shows it. As root:
//
//   bun scripts/setup-test.ts
//
// The machine is a pair of namespaces on this computer, with a Docker, a btrfs disk and an /etc of its own.
// Small scripts stand in for systemd and Tailscale. The internet is setup-world.ts, so nothing reaches
// GitHub, Cloudflare or Let's Encrypt. Only Docker downloads the image of Traefik from the real one.
//
// HOST=debian makes it a machine with Debian and an ext4 disk, instead of SnakeDen's own system.
//
// It deletes containers and folders, but only inside of that machine. Even so, run it on a computer that is
// only for tests, such as a runner of GitHub Actions.
//
// It needs docker, sops, btrfs-progs, iproute2, git and python3. It works in a new folder below
// FOLDER. KEEP=1 leaves everything running. DEN_IMAGE is an image of the den that is there already.
import { $ } from "bun";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lostFile, world } from "./setup-world.ts";

const isDebian = process.env.HOST === "debian";
const domain = "example.org";
const address = `den.${domain}`;
const tailscaleAddress = "100.64.0.7";
const version = "0.1.1";
const image = `ghcr.io/juandelpueblo/snakeden:${version}`;
const password = `a long $password 'with' "quotes" \\n #1`;
const repoName = world.repo;

const root = join(import.meta.dir, "..");
/** Always a new one, so that nothing else can be in it. */
const folder = mkdtempSync(join(process.env.FOLDER ?? tmpdir(), "setup-test-"));
const place = (name: string) => join(folder, name);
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
async function waitFor(what: string, look: () => unknown, seconds = 60) {
  for (let i = 0; i < seconds * 10; i++) {
    if (await Promise.resolve(look()).catch(() => false)) return;
    await Bun.sleep(100);
  }
  throw new Error(`Not in time: ${what}`);
}

const madeFolders: string[] = [];
const children: Bun.Subprocess[] = [];
const background = (command: string[], log: string, env = process.env) => {
  const output = Bun.file(place(log));
  const child = Bun.spawn(command, {
    ...{ stdin: "ignore", stdout: output, stderr: output, env },
  });
  children.push(child);
  return child;
};

/** Lets Docker in the machine reach the real registries, over a socket, because it has no other way out. */
function serveWayOut(): void {
  const outer = process.env.HTTPS_PROXY && new URL(process.env.HTTPS_PROXY);
  type End = { write(data: Uint8Array): void; end(): void };
  const pipe = () => {
    let other: End | undefined;
    const early: Buffer[] = [];
    return {
      send(data: Buffer) {
        if (other) other.write(data);
        else early.push(Buffer.from(data));
      },
      to(end: End) {
        other = end;
        for (const data of early) end.write(data);
      },
      close: () => other?.end(),
    };
  };
  const { connect, createServer } =
    require("node:net") as typeof import("node:net");
  rmSync(place("way-out.sock"), { force: true });
  createServer((client) => {
    const toServer = pipe();
    let head: Buffer | undefined = Buffer.alloc(0);
    client.on("error", () => {});
    client.on("data", (data: Buffer) => {
      if (!head) return toServer.send(data);
      head = Buffer.concat([head, data]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      const [, host = "", port = "443"] =
        /^CONNECT ([^: ]+):(\d+)/.exec(head.toString()) ?? [];
      const first = head;
      head = undefined;
      const server = outer
        ? connect(Number(outer.port), outer.hostname)
        : connect(Number(port), host);
      server.on("error", () => client.destroy());
      server.on("connect", () => {
        if (outer) server.write(first);
        else client.write("HTTP/1.1 200 OK\r\n\r\n");
        toServer.to(server);
      });
      server.pipe(client);
      client.on("close", () => server.destroy());
    });
  }).listen(place("way-out.sock"));
}

/** Holds a network and mounts of its own. */
async function newSpace(...what: string[]): Promise<number> {
  const child = background(
    ["unshare", ...what, "sleep", "infinity"],
    "space.log",
  );
  await waitFor("a namespace", async () => {
    const command = await Bun.file(`/proc/${child.pid}/cmdline`).text();
    return command.startsWith("sleep");
  });
  return child.pid;
}

const scripts: Record<string, string> = {
  tailscale: `#!/bin/sh
case $1 in
  status)
    if [ -e @/signed-in ]; then
      echo '{"BackendState":"Running","Self":{"TailscaleIPs":["${tailscaleAddress}","fd7a:115c:a1e0::7"],"KeyExpiry":"2027-06-01T00:00:00Z"}}'
    else echo '{"BackendState":"NeedsLogin","Self":{}}'; fi ;;
  up)
    printf '\\nTo authenticate, visit:\\n\\n\\thttps://login.tailscale.com/a/pretend\\n\\n' >&2
    sleep 1; touch @/signed-in; echo Success. >&2 ;;
esac
`,
  timedatectl: `#!/bin/sh
[ "$1" = set-timezone ] && [ -e "/usr/share/zoneinfo/$2" ] || exit 1
ln -sfn "/usr/share/zoneinfo/$2" /etc/localtime
`,
  systemctl: `#!/bin/sh
pid=$(cat @/agent.pid 2>/dev/null)
is_up() { [ "$pid" ] && kill -0 "$pid" 2>/dev/null; }
stop() {
  is_up && kill "$pid"
  while is_up; do sleep 0.05; done
  rm -rf /run/snakeden @/agent.pid
}
case "$*" in
  "show --property=ActiveState --value snakeden-agent.service")
    if is_up; then echo active; else echo inactive; fi ;;
  "stop snakeden-agent.service") stop ;;
  "restart snakeden-agent.service")
    stop
    # As ConditionPathExists in the unit
    [ -e /var/lib/snakeden/state.json ] || exit 0
    setsid /var/lib/snakeden/bin/snakeden agent >>@/agent.log 2>&1 </dev/null &
    echo $! >@/agent.pid ;;
  "reload snakeden-firewall.service") ;;
  daemon-reload | "enable --quiet snakeden-agent.service snakeden-ports.service") ;;
  *) echo "Unknown: $*" >&2; exit 1 ;;
esac
`,
  // Every container trusts the certificates of the pretend internet.
  "runc-trusting": `#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
if "create" in args:
    bundle = next((args[i + 1] for i, a in enumerate(args) if a == "--bundle"), None)
    path = os.path.join(bundle, "config.json")
    with open(path) as file: config = json.load(file)
    for target in ("/etc/ssl/certs/ca-certificates.crt",):
        config["mounts"].append({"destination": target, "type": "bind", "source": "@/trust-all.pem", "options": ["rbind", "ro"]})
    config["process"]["env"].append("NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt")
    with open(path, "w") as file: json.dump(config, file)
os.execvp("runc", ["runc", *args])
`,
};

/** The environment of a login on the machine, and nothing of this computer. */
const environment = {
  PATH: `${place("bin")}:${process.env.TOOLS ? `${process.env.TOOLS}:` : ""}/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
  HOME: "/run/home",
  TERM: "xterm",
};

async function startEverything() {
  say("Building the program and the image of the den");
  const build = { SNAKEDEN_VERSION: version };
  await $`bun scripts/build-agent.ts --only x64`
    .cwd(root)
    .env({ ...process.env, ...build })
    .quiet();
  await $`gzip -dc dist/agent/snakeden-x64.gz > ${place("snakeden")}`.cwd(root);
  chmodSync(place("snakeden"), 0o755);
  if (process.env.DEN_IMAGE)
    await $`docker tag ${process.env.DEN_IMAGE} ${image}`;
  else {
    // Its program for machines isn't used here, and takes long.
    const file = readFileSync(join(root, "Dockerfile"), "utf8")
      .replace(/^COPY --from=agent.*$/m, "")
      .replace(/^# The program for the machines[\s\S]*?(?=^FROM)/m, "")
      .replace(/^FROM \S+ AS agent[\s\S]*?(?=^FROM)/m, "");
    writeFileSync(place("Dockerfile"), file);
    await $`docker build --quiet --file ${place("Dockerfile")} --tag ${image} .`
      .cwd(root)
      .quiet();
  }
  const pebble =
    "https://github.com/letsencrypt/pebble/releases/download/v2.10.3/pebble-linux-amd64.tar.gz";
  const checksum =
    "7e33cf3e426b67e9e647c44e8cc91683caa8ab331f7a99e5e27fcee291c4c7e2";
  await $`curl -fsSL --retry 5 -o ${place("pebble.tar.gz")} ${pebble}`;
  const packed = await Bun.file(place("pebble.tar.gz")).bytes();
  const found = new Bun.CryptoHasher("sha256").update(packed).digest("hex");
  if (found !== checksum) throw new Error("Pebble has another checksum.");
  await $`tar -xzf ${place("pebble.tar.gz")} -C ${folder} --strip-components 3 pebble-linux-amd64/linux/amd64/pebble`;
  chmodSync(place("pebble"), 0o755);

  say("Starting the pretend internet");
  serveWayOut();
  const outside = await newSpace("--net");
  const machine = await newSpace("--net", "--mount");
  const inside = (pid: number, script: string) =>
    $`nsenter --target ${pid} --net sh -euc ${script}`;
  await inside(
    outside,
    `ip link set lo up
    ${world.resolvers.map((one) => `ip addr add ${one}/32 dev lo`).join("\n")}
    ip link add outside type veth peer name inside netns ${machine}
    ip addr add ${world.address}/24 dev outside
    ip link set outside up`,
  );
  await inside(
    machine,
    `ip link set lo up
    ip addr add ${tailscaleAddress}/32 dev lo
    ip addr add ${world.machine}/24 dev inside
    ip link set inside up
    ip route add default via ${world.address}`,
  );
  background(
    [
      ...["nsenter", "--target", `${outside}`, "--net"],
      ...[process.execPath, join(import.meta.dir, "setup-world.ts")],
      ...[folder, domain],
    ],
    "world.log",
  );
  await waitFor("the pretend internet", () => existsSync(place("trust.pem")));

  say("Starting the machine");
  mkdirSync(place("bin"), { recursive: true });
  for (const [name, text] of Object.entries(scripts)) {
    writeFileSync(place(`bin/${name}`), text.replaceAll("@/", `${folder}/`));
    chmodSync(place(`bin/${name}`), 0o755);
  }
  const bundle = "/etc/ssl/certs/ca-certificates.crt";
  await $`cat ${bundle} ${place("trust.pem")} > ${place("trust-all.pem")}`;
  await $`truncate --size 4G ${place("disk")}`;
  const format = isDebian ? "mkfs.ext4" : "mkfs.btrfs";
  await $`${format} -q ${place("disk")}`.quiet();
  for (const name of ["etc", "etc-work", "local", "local-work", "docker"]) {
    mkdirSync(place(name), { recursive: true });
  }
  for (const path of ["/usr/share/snakeden", "/var/lib/snakeden"]) {
    if (existsSync(path)) continue;
    mkdirSync(path);
    madeFolders.push(path);
  }
  await $`nsenter --target ${machine} --net --mount sh -euc ${`
    mount -t overlay overlay -o lowerdir=/etc,upperdir=${place("etc")},workdir=${place("etc-work")} /etc
    # These can be links to places outside of /etc, where a change would reach this computer.
    rm -f /etc/resolv.conf ${bundle} /etc/localtime
    # Some runners of GitHub name their own name server there, which nothing in here can reach.
    rm -f /etc/docker/daemon.json
    cp ${place("trust-all.pem")} ${bundle}
    echo nameserver ${world.address} > /etc/resolv.conf
    ln -sfn /usr/share/zoneinfo/Etc/UTC /etc/localtime
    mkdir -p /etc/snakeden/firewall.d
    mount -t tmpfs tmpfs /run
    mount -t tmpfs tmpfs /usr/share/snakeden
    ${
      isDebian
        ? // The program makes a link there.
          `mkdir -p /run/systemd/system; echo 13 >/etc/debian_version
    mount -t overlay overlay -o lowerdir=/usr/local/bin,upperdir=${place("local")},workdir=${place("local-work")} /usr/local/bin`
        : "touch /run/ostree-booted /usr/share/snakeden/release"
    }
    mount -o loop ${place("disk")} /var/lib/snakeden
    rm -rf /var/lib/snakeden/lost+found
    mkdir -p /run/home
    mountpoint -q /run
    mountpoint -q /var/lib/snakeden
    touch ${mark}`}`;
  background(
    [
      ...["nsenter", "--target", `${machine}`, "--net", "--mount"],
      ...[process.execPath, import.meta.path, "way-out", place("way-out.sock")],
    ],
    "way-out.log",
  );
  const proxy = "http://127.0.0.1:3128";
  background(
    [
      ...["nsenter", "--target", `${machine}`, "--net", "--mount", "dockerd"],
      ...["--host", "unix:///var/run/docker.sock"],
      ...["--data-root", place("docker"), "--exec-root", "/run/docker"],
      ...["--add-runtime", `trusting=${place("bin/runc-trusting")}`],
      ...["--default-runtime", "trusting"],
      // The folder that shows a systemd is there on Debian, but nothing in here answers for it.
      ...["--exec-opt", "native.cgroupdriver=cgroupfs"],
      ...["--default-address-pool", "base=172.31.0.0/16,size=24"],
      ...(process.env.MIRROR ? ["--registry-mirror", process.env.MIRROR] : []),
    ],
    "dockerd.log",
    // Nothing else of this computer, such as its folders for temporary files.
    { PATH: environment.PATH, HOME: "/root", HTTPS_PROXY: proxy },
  );
  return { machine, outside };
}

/** Only the pretend machine has it, on a file system that is gone with it. */
const mark = "/run/pretend-machine";
let spaces = { machine: 0, outside: 0 };
const enter = () => [
  ...["nsenter", "--target", `${spaces.machine}`, "--net", "--mount"],
];
async function onMachine(script: string): Promise<string> {
  // The scripts delete containers and folders, so they must never run on this computer itself.
  const guarded = `[ -e ${mark} ] || exit 99\n${script}`;
  const child = Bun.spawn([...enter(), "sh", "-c", guarded], {
    ...{ env: environment, stdout: "pipe", stderr: "pipe" },
  });
  const [out, error] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if ((await child.exited) !== 0) throw new Error(`${script}\n${out}${error}`);
  return out;
}

const said: string[] = [];
/** Runs setup without a terminal, and kills it when `until` says so about what it has said. */
async function setup(
  options: string[],
  until: (out: string) => boolean = () => false,
  /** Kills it after this time, wherever it is then. */
  killAfterMs?: number,
): Promise<{ code: number; out: string }> {
  const child = Bun.spawn([...enter(), "snakeden", "setup", ...options], {
    ...{ env: environment, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  });
  const timer =
    killAfterMs && setTimeout(() => child.kill("SIGKILL"), killAfterMs);
  let out = "";
  const read = async (stream: ReadableStream<Uint8Array>) => {
    for await (const part of stream) {
      out += new TextDecoder().decode(part);
      if (until(out)) child.kill("SIGKILL");
    }
  };
  await Promise.all([read(child.stdout), read(child.stderr)]);
  const code = await child.exited;
  if (timer) clearTimeout(timer);
  said.push(out);
  return { code, out };
}

/** Answers like a person on a terminal, and stops after `last`. */
async function answerAll(
  options: string[],
  answers: [string, string | ((shown: string) => string)][],
): Promise<{ code: number; shown: string }> {
  let shown = "";
  let from = 0;
  const left = [...answers];
  const child = Bun.spawn([...enter(), "snakeden", "setup", ...options], {
    env: environment,
    terminal: {
      cols: 100,
      rows: 40,
      data(terminal, data) {
        shown += new TextDecoder().decode(data);
        const [next] = left;
        if (!next || !shown.slice(from).includes(next[0])) return;
        left.shift();
        from = shown.length;
        const [, answer] = next;
        const text = typeof answer === "string" ? answer : answer(shown);
        setTimeout(() => terminal.write(`${text}\r`), 30);
      },
    },
  });
  const timer = setTimeout(() => {
    console.log(`Nobody asked: ${left[0]?.[0]}\n${shown}`);
    child.kill("SIGKILL");
  }, 300_000);
  const code = await child.exited;
  clearTimeout(timer);
  child.terminal?.close();
  return { code, shown };
}

/** What a browser in Tailscale sees. */
async function openDen(): Promise<{
  machines: { id: string; connection?: string }[];
  apps: { id: string; state: string }[];
}> {
  writeFileSync(place("login.json"), JSON.stringify({ password }));
  const curl = `curl -sS --fail --max-time 5 --resolve ${address}:443:${tailscaleAddress}`;
  await onMachine(
    `${curl} -c /run/cookies -H 'Origin: https://${address}' --data @${place("login.json")} https://${address}/api/login`,
  );
  const events = await onMachine(
    `${curl} -N -b /run/cookies https://${address}/api/events 2>/dev/null | sed -n '/^data: /{s///;p;q}'`,
  );
  return JSON.parse(events);
}

async function expectDen(running: string[], waiting: string[] = []) {
  const wanted = [
    ...running.map((app) => `home-server/${app} running`),
    ...waiting.map((app) => `home-server/${app} stopped`),
  ]
    .sort()
    .join(", ");
  let machines = "";
  let list = "";
  await waitFor(
    "the den shows the machine",
    async () => {
      const seen = await openDen();
      machines = seen.machines.map(({ id }) => id).join(", ");
      const all = seen.apps.map(({ id, state }) => `${id} ${state}`);
      list = all.sort().join(", ");
      return machines === "home-server" && list === wanted;
    },
    40,
  ).catch(() => {});
  expect(
    `the den shows ${wanted}`,
    machines === "home-server" && list === wanted,
    `${machines}: ${list}`,
  );
}

const inRepo = (...command: string[]) =>
  $`git --git-dir=${place(`git/${repoName}.git`)} ${command}`.quiet().text();
/** Everything that a second run could change. */
const snapshot = async () =>
  [
    await inRepo("rev-parse", "main"),
    await onMachine("docker ps --all --quiet --no-trunc | sort"),
    await onMachine(
      [
        "cd /var/lib/snakeden",
        "cat state.json state.copy.json access.json repo-token age.key apps/snakeden/den-key.json",
        // The agent writes some files and folders in the background, so names,
        // owners and modes are what a second run may not change, not times.
        "find . apps/snakeden -mindepth 1 -maxdepth 1 ! -name '*.sqlite*' -printf '%p %M %u %g\\n' | sort",
        "cat /etc/snakeden/firewall.d/* 2>/dev/null",
        "readlink /etc/localtime",
      ].join("\n"),
    ),
  ].join("\n");

const titles = [
  "Set the time zone",
  "Keep the key",
  "Write the files",
  `Let ${address}`,
  "Introduce this machine",
  "Let this machine read",
  "Start SnakeDen's program",
  "Start Traefik",
  "Get the certificate",
  "Start SnakeDen",
  "Connect this machine",
];

async function testAll() {
  await waitFor("Docker", () => onMachine("docker info"));
  await $`docker save ${image} | ${enter()} env -u DOCKER_HOST docker load`
    .env({ ...process.env, ...environment })
    .quiet();
  // tmpfiles.d does it on the real system.
  await onMachine(
    `mkdir -p /var/lib/snakeden/bin; chmod 700 /var/lib/snakeden /var/lib/snakeden/bin
    cp ${place("snakeden")} /var/lib/snakeden/bin/snakeden`,
  );
  await onMachine(
    `ln -s /var/lib/snakeden/bin/snakeden ${place("bin")}/snakeden`,
  );

  // Says more about a mistake in this test than setup would.
  await onMachine(
    "curl -sS --max-time 10 https://api.github.com/ https://ghcr.io/v2/",
  );

  say("A person answers the questions");
  const { write, read, images, cloudflare } = world.tokens;
  let key = "";
  const first = await answerAll(
    [],
    [
      ["before? [no]", ""],
      ["The config repo:", "someone/confgi"],
      ["The token that can write", write],
      ["The config repo [someone/confgi]", repoName],
      ["The token that can write", read],
      ["The token that can write", write],
      ["The token that can only read", write],
      ["The token that can only read", read],
      ["A token for private images", images],
      ["A name for this machine", "Home server"],
      ["Your time zone", "Europe/Berlin"],
      ["Your domain", domain],
      ["The Cloudflare token", "wrong-token"],
      ["The Cloudflare token", cloudflare],
      ["The address of SnakeDen", ""],
      ["A password", password],
      ["The same again", "something else"],
      ["A password", password],
      ["The same again", password],
      ["Press Enter to see it.", ""],
      [
        "Press Enter when you have saved it.",
        (shown) => {
          key = /AGE-SECRET-KEY-1[A-Z0-9]+/.exec(shown)![0];
          return "";
        },
      ],
      ["Type the last 6", "nothing"],
      ["Press Enter to see it.", ""],
      ["Press Enter when you have saved it.", ""],
      ["Type the last 6", () => key.slice(-6)],
      ["Begin? [yes]", "no"],
    ],
  );
  writeFileSync(place("shown.txt"), first.shown);
  expect("it stops when the person says no", first.code === 1, first.shown);
  expect(
    "it showed the link of Tailscale",
    first.shown.includes("https://login.tailscale.com/a/pretend"),
    first.shown,
  );
  for (const secret of [write, read, images, cloudflare, password]) {
    expect("it doesn't show what was typed", !first.shown.includes(secret));
  }
  const untouched = await onMachine(
    "ls /var/lib/snakeden; docker ps --all --quiet; stat -c '%a %U' /var/lib/snakeden/setup.env",
  );
  expect(
    "nothing has changed, and only root can read the answers",
    untouched === "bin\nsetup.env\n600 root\n",
    untouched,
  );

  say("Interrupted at each step");
  let last: Awaited<ReturnType<typeof setup>> | undefined;
  for (const [i, title] of titles.entries()) {
    const begun = performance.now();
    const isFirstTry = title === "Get the certificate";
    const { out, code } = await setup(["--yes"], (out) => {
      // Traefik asks as soon as it runs.
      if (isFirstTry && out.includes("\nStart Traefik")) {
        writeFileSync(place(lostFile), "");
      }
      return out.includes(`\n${title}`);
    });
    if (code === 0 && title === "Connect this machine") {
      say("The machine has connected by itself before that step");
      last = { code, out };
      break;
    }
    expect(`killed at "${title}"`, code !== 0 && out.includes(title), out);
    if (isFirstTry) {
      await waitFor("the first try of Traefik", async () =>
        (await onMachine("snakeden logs traefik")).includes("Unable to obtain"),
      );
      rmSync(place(lostFile));
    }
    if (title === "Start SnakeDen") {
      expect(
        "it says why Traefik had no certificate, and asks again at once",
        out.includes("Traefik can't look up names") &&
          performance.now() - begun < 60_000,
        out,
      );
    }
    // Some steps go on in the service, and come to an end or don't.
    await Bun.sleep(i % 2 ? 0 : 700);
  }
  last ??= await setup(["--yes"]);
  expect("the next run finishes", last.code === 0, last.out);
  expect("it says where to go on", last.out.includes(`https://${address}`));
  const isOver = await onMachine("ls /var/lib/snakeden");
  expect("the answers are gone", !isOver.includes("setup.env"), isOver);
  const log = await inRepo("log", "--format=%an: %s", "main");
  expect(
    "the repo has one commit",
    log.trim() === "SnakeDen setup: Add home-server, the first machine",
    log,
  );
  await expectDen(["snakeden", "traefik"]);

  say("Who gets in");
  const status = (from: string, place: string) =>
    $`${from.split(" ")} curl -s --max-time 3 -o /dev/null -w %{http_code} --cacert ${"trust-all.pem"} --resolve ${`${address}:443:${place}`} https://${address}/`
      .cwd(folder)
      .env({ PATH: process.env.PATH })
      .nothrow()
      .text();
  const other = `nsenter --target ${spaces.outside} --net`;
  // Without the firewall of SnakeDen's own system in this test, Traefik answers there. On Debian, the
  // agent has closed its port.
  expect(
    "a device outside of Tailscale is refused",
    (await status(other, world.machine)) === (isDebian ? "000" : "403"),
  );

  say("A second run");
  const before = await snapshot();
  const second = await setup(["--yes"]);
  expect(
    "it finds nothing to do",
    second.code === 0 && second.out.includes("set up and connected already"),
    second.out,
  );
  expect("it changes nothing", (await snapshot()) === before);
  const all = `${said.join("\n")}\n${await onMachine(`cat ${place("agent.log")}`)}`;
  for (const secret of [...Object.values(world.tokens), password, key]) {
    expect("no secret is in the output or the log", !all.includes(secret));
  }
  const files = await inRepo("grep", "-h", "", "main");
  for (const secret of [...Object.values(world.tokens), password, key]) {
    expect("no secret is in the repo", !files.includes(secret));
  }

  say(
    "Another app, and then the system disk is new, but the data is still there",
  );
  await addNotes();
  await onMachine("snakeden update notes");
  await onMachine("echo mine >/var/lib/snakeden/apps/notes/page");
  await reinstall(`mv /var/lib/snakeden/apps ${place("kept-apps")}`);
  const answers = place("again.env");
  writeFileSync(
    answers,
    `SNAKEDEN_REPO=${repoName}\nSNAKEDEN_READ_TOKEN=${read}\nSNAKEDEN_KEY=${key}\n`,
  );
  const again = ["--again", "--yes", "--answers", answers];
  for (const title of ["Introduce this machine", "Start SnakeDen\n"]) {
    const { code } = await setup(again, (out) => out.includes(`\n${title}`));
    expect(`killed at "${title.trim()}"`, code !== 0);
  }
  const back = await setup(again);
  expect("the machine comes back", back.code === 0, back.out);
  await expectDen(["notes", "snakeden", "traefik"]);
  const page = await onMachine("cat /var/lib/snakeden/apps/notes/page");
  expect("the app has its data", page === "mine\n", page);

  say("Nothing is left but the key");
  rmSync(place("kept-apps"), { recursive: true });
  await reinstall("");
  const refused = await setup(again);
  expect(
    "a new den needs an explicit choice",
    refused.code !== 0 && refused.out.includes("SNAKEDEN_RESTORE=no"),
    refused.out,
  );
  writeFileSync(answers, "SNAKEDEN_RESTORE=no\n", { flag: "a" });
  let empty: Awaited<ReturnType<typeof setup>> | undefined;
  for (const ms of [1500, 2200, 3000, 4000, 6000]) {
    const { code, out } = await setup(again, undefined, ms);
    // On a fast computer, it can be done before that.
    if (code === 0) {
      empty = { code, out };
      break;
    }
    const last = out.trimEnd().split("\n").at(-1)?.trim();
    say(`killed after ${ms} ms at "${last}"`);
  }
  empty ??= await setup(again);
  expect("the machine comes back without data", empty.code === 0, empty.out);
  expect(
    "it says which app waits for its data",
    empty.out.includes("wait for their data: notes"),
    empty.out,
  );
  await expectDen(["snakeden", "traefik"], ["notes"]);
}

/** Somebody adds an app that keeps something. */
async function addNotes() {
  const copy = place("copy");
  await $`git clone -q ${place(`git/${repoName}.git`)} ${copy}`.quiet();
  mkdirSync(join(copy, "home-server/notes"));
  writeFileSync(
    join(copy, "home-server/notes/compose.yaml"),
    `services:
  notes:
    image: busybox:1.37.0
    command: ["sleep", "infinity"]
    init: true
    restart: unless-stopped
    volumes: ["\${APP_DATA}:/data"]
`,
  );
  await $`git add . && git -c user.name=Test -c user.email=test@example.com commit -qm "Add notes" && git push -q origin main`
    .cwd(copy)
    .quiet();
}

/** What a new installation leaves of the machine. `keep` runs before the disk is empty. */
async function reinstall(keep: string) {
  await onMachine(`systemctl stop snakeden-agent.service
    docker rm --force $(docker ps --all --quiet); docker network prune --force
    ${keep}
    cd /var/lib/snakeden
    ${isDebian ? "" : `btrfs subvolume list . | awk '{print $NF}' | sort -r | while read -r one; do btrfs subvolume delete "$one"; done`}
    find . -mindepth 1 -maxdepth 1 ! -name bin -exec rm -rf {} +
    rm -rf /etc/snakeden/firewall.d/*
    [ ! -e ${place("kept-apps")} ] || cp -a ${place("kept-apps")} apps`);
}

if (process.argv[2] === "way-out") {
  // Inside of the machine: a proxy that leads to the socket.
  const { connect, createServer } = await import("node:net");
  createServer((client) => {
    const out = connect(process.argv[3]!);
    client.pipe(out).pipe(client);
    for (const end of [client, out]) end.on("error", () => client.destroy());
  }).listen(3128, "127.0.0.1");
} else {
  try {
    spaces = await startEverything();
    await testAll();
  } catch (error) {
    failures++;
    console.error(error);
  }
  if (process.env.KEEP) {
    say(`Everything stays. nsenter --target ${spaces.machine} --net --mount`);
    await new Promise(() => {});
  }
  if (failures > 0) {
    for (const name of ["agent.log", "dockerd.log", "world.log"]) {
      const text = await Bun.file(place(name))
        .text()
        .catch(() => "");
      const lines = text.split("\n").filter((line) => !/level=info/.test(line));
      console.log(`--- ${name}\n${lines.slice(-60).join("\n")}`);
    }
  }
  await onMachine(
    "systemctl stop snakeden-agent.service; docker rm --force $(docker ps --all --quiet)",
  ).catch(() => {});
  for (const child of children.reverse()) {
    child.kill();
    await child.exited;
  }
  // Empty folders that were only there to mount something on them.
  for (const path of madeFolders) rmdirSync(path);
  rmSync(folder, { recursive: true, force: true });
  say(failures === 0 ? "Everything works." : `${failures} checks failed.`);
  process.exit(failures === 0 ? 0 : 1);
}
