import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { type AddressInfo, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Files,
  machineId,
  versionOf,
  wholeSystem,
  type WholeSystem,
} from "./whole-system.ts";

// Installs the real program with the command that the den shows, on systems that aren't SnakeDen's. As
// root, after `bun scripts/build-agent.ts --only x64`:
//
//   HOSTS_TEST=debian bun test src/whole-system.hosts.test.ts
//   HOSTS_TEST=truenas AGENT_IMAGE=snakeden-agent bun test src/whole-system.hosts.test.ts
//
// "debian" is a container with systemd and a Docker of its own. "truenas" is the custom app of
// agent/truenas.yaml in the Docker of this computer, with a folder below /mnt and a pretend /etc. Run that
// only on a computer for tests. DEBIAN_IMAGE is an image that has everything of `debianImage` already, and
// RELAY a port of this computer that the pretend Debian needs too, for example of a proxy.
const kind = process.env.HOSTS_TEST;
const app = "linktest";
const appId = `${machineId}/${app}`;
const token = "a-token-that-can-read";
const image = (version: string) => `${app}/wiki:${version}`;
const [open, closed] = [18_080, 18_081];

const debianImage = `FROM debian:trixie-slim
RUN apt-get update && apt-get install --yes --no-install-recommends ca-certificates curl dbus iproute2 procps systemd systemd-sysv
RUN curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/docker.asc && echo "deb [signed-by=/etc/apt/docker.asc] https://download.docker.com/linux/debian trixie stable" > /etc/apt/sources.list.d/docker.list
RUN apt-get update && apt-get install --yes --no-install-recommends docker-ce docker-ce-cli containerd.io docker-compose-plugin docker-buildx-plugin
CMD ["/sbin/init"]
`;

/** Says its version, counts its starts, and serves a page at two ports. */
const program = `v=$(cat /version)
case $v in *9) exit 3 ;; esac
echo $v >> /data/versions
echo "$PASSWORD" > /data/password
mkdir -p /tmp/w && echo "wiki $v" > /tmp/w/index.html
httpd -p 80 -h /tmp/w
trap 'exit 0' TERM
while true; do sleep 1 & wait; done`;

const wiki = (version: string): Files => ({
  [`${appId}/compose.yaml`]: `services:
  web:
    image: ${image(version)}
    restart: unless-stopped
    environment:
      PASSWORD: \${PASSWORD}
      ZONE: \${TZ}
      GROUP: \${RENDER_GROUP}
    volumes: ["\${APP_DATA}/db:/data"]
    ports: ["${open}:80"]
    networks: [proxy]
    healthcheck: { test: "test -s /data/versions", interval: 1s, start_period: 5s }
networks:
  proxy: { external: true }
`,
});
/** Traefik mounts the folder with the addresses of all apps. This stands in for it, and shows the names. */
const proxy: Files = {
  [`${machineId}/proxy/compose.yaml`]: `services:
  proxy:
    image: ${image("1.0.0")}
    entrypoint: [sh, -c, "ls /etc/traefik/apps > /tmp/index.html; exec httpd -f -h /tmp"]
    init: true
    restart: unless-stopped
    ports: ["${closed}:80"]
    volumes: ["/var/lib/snakeden/traefik:/etc/traefik/apps:ro"]
`,
  [`${machineId}/proxy/app.toml`]: "ports = []\n",
};
/** Everything that only SnakeDen's own system does. It has to stay as it is, and nobody may miss it. */
const machineToml = `pools = ["tank", "safe"]
[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = ["192.0.2.1"]
bridge = "br0"
[ups]
shutdown_after = 300
[[group]]
name = "family"
gid = 1000
[[user]]
name = "sam"
uid = 1000
groups = ["family"]
[[snapshots]]
dataset = "tank/photos"
schedule = "* * * * *"
keep = 7
[[share]]
name = "Photos"
path = "/mnt/tank/photos"
users = []
[[vm]]
name = "dev"
cpus = 2
memory = "2GiB"
disk = "tank/vms/dev"
mac = "00:16:3e:00:00:01"
[[backup.vm]]
name = "dev"
to = "safe/copies"
schedule = "* * * * *"
keep = 2
`;

type Result = { code: number; out: string };
/** Never blocks, because the den and GitHub are in this process. */
async function start(
  command: string[],
  input?: Uint8Array | string,
): Promise<Result> {
  const child = Bun.spawn(command, {
    stdin: input === undefined ? "ignore" : Buffer.from(input),
    ...{ stdout: "pipe", stderr: "pipe" },
  });
  const [out, error] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, out: `${out}${error}`.trim() };
}
async function must(
  command: string[],
  input?: Uint8Array | string,
): Promise<string> {
  const { code, out } = await start(command, input);
  if (code !== 0) throw new Error(`${command.join(" ")}\n${out}`);
  return out;
}

/** A machine to install SnakeDen on. */
type Host = {
  /** In a shell of root on it. */
  run(script: string): Promise<string>;
  /** The page behind a port, as another computer at home sees it. */
  visit(port: number): Promise<string>;
  restart(): Promise<void>;
  /** What the agent has said. */
  log(): Promise<string>;
  data: string;
  remove(): Promise<unknown>;
};

/** A rented computer can have a program of its own there for a moment. */
async function portIsFree(port: number) {
  for (let i = 0; ; i++) {
    try {
      await Bun.serve({ port, fetch: () => new Response() }).stop(true);
      return;
    } catch (error) {
      if (i === 30) {
        const { out } = await start(["ss", "-ltnp", `sport = :${port}`]);
        throw new Error(`Port ${port} stays in use:\n${out}`, {
          cause: error,
        });
      }
      await Bun.sleep(1000);
    }
  }
}

/** GitHub with a certificate, as Git on the machine wants it. SOPS comes from the real one. */
async function serveGithub(folder: string, git: string) {
  const openssl = (...args: string[]) =>
    must(["openssl", ...args.map((one) => one.replace("@", folder))]);
  writeFileSync(join(folder, "names"), "subjectAltName=DNS:github.com\n");
  const key = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"];
  await openssl(
    ...["req", "-x509", "-nodes", ...key, "-days", "2", "-subj", "/CN=Test"],
    ...["-keyout", "@/ca.key", "-out", "@/ca.pem"],
  );
  await openssl(
    ...["req", "-nodes", ...key, "-subj", "/CN=github.com"],
    ...["-keyout", "@/github.key", "-out", "@/github.csr"],
  );
  await openssl(
    ...["x509", "-req", "-in", "@/github.csr", "-CA", "@/ca.pem"],
    ...["-CAkey", "@/ca.key", "-CAcreateserial", "-days", "2"],
    ...["-extfile", "@/names", "-out", "@/github.pem"],
  );
  await portIsFree(443);
  return Bun.serve({
    ...{ port: 443, idleTimeout: 120 },
    tls: {
      cert: Bun.file(join(folder, "github.pem")),
      key: Bun.file(join(folder, "github.key")),
    },
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const isReal = pathname.startsWith("/getsops/");
      const answer = await fetch(
        (isReal ? "https://github.com" : git) + pathname + search,
        {
          ...{ method: request.method, headers: request.headers },
          ...(request.method === "POST" && {
            body: await request.arrayBuffer(),
          }),
        },
      );
      const headers = new Headers(answer.headers);
      for (const name of ["content-encoding", "content-length"]) {
        headers.delete(name);
      }
      return new Response(await answer.arrayBuffer(), {
        ...{ status: answer.status, headers },
      });
    },
  });
}

/** Passes a port on to one that only this computer itself can reach. */
async function relay(to: number): Promise<{ port: number; stop(): void }> {
  const server = createServer((client) => {
    const other = connect(to, "127.0.0.1");
    client.pipe(other).pipe(client);
    client.on("error", () => other.destroy());
    other.on("error", () => client.destroy());
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "0.0.0.0", () => resolve()),
  );
  const { port } = server.address() as AddressInfo;
  return { port, stop: () => void server.close() };
}

async function startDebian(folder: string, ports: number[]): Promise<Host> {
  const name = "hosts-test-debian";
  const { DEBIAN_IMAGE = "hosts-test-debian" } = process.env;
  if (!process.env.DEBIAN_IMAGE) {
    await must(["docker", "build", "--quiet", "--tag", name, "-"], debianImage);
  }
  await start(["docker", "rm", "--force", "--volumes", name]);
  const gateway = await must([
    ...["docker", "network", "inspect", "bridge"],
    ...["--format", "{{(index .IPAM.Config 0).Gateway}}"],
  ]);
  await must([
    ...["docker", "run", "--detach", "--name", name, "--privileged"],
    ...["--cgroupns", "private", "--tmpfs", "/run", "--tmpfs", "/tmp"],
    // An overlay can't be on top of another one.
    ...["/docker", "/containerd", "/snakeden"].flatMap((path) => [
      ...["--volume", `/var/lib${path}`],
    ]),
    ...["--add-host", `github.com:${gateway}`, DEBIAN_IMAGE],
  ]);
  const run = (script: string, input?: Uint8Array) =>
    must(
      ["docker", "exec", ...(input ? ["-i"] : []), name, "sh", "-c", script],
      input,
    );
  const untilUp = async () => {
    for (
      let i = 0;
      (await start(["docker", "exec", name, "docker", "info"])).code;
    ) {
      if (i++ > 100)
        throw new Error(await run("journalctl --no-pager | tail -50"));
      await Bun.sleep(300);
    }
  };
  await untilUp();
  // The den and the proxy are at the same addresses as on this computer.
  for (const port of ports) {
    const way = await relay(port);
    relays.push(way);
    await run(`cat > /etc/systemd/system/way-${port}.socket <<END
[Socket]
ListenStream=127.0.0.1:${port}
[Install]
WantedBy=sockets.target
END
cat > /etc/systemd/system/way-${port}.service <<END
[Service]
ExecStart=/usr/lib/systemd/systemd-socket-proxyd ${gateway}:${way.port}
END
systemctl enable --quiet --now way-${port}.socket`);
  }
  await run(
    "cat > /usr/local/share/ca-certificates/test.crt && update-ca-certificates >/dev/null 2>&1",
    readFileSync(join(folder, "ca.pem")),
  );
  // Somebody else's service, which must go on as before.
  await run("mkdir -p /srv/other && echo other > /srv/other/index.html");
  const ip = () =>
    must([
      ...["docker", "inspect", name, "--format"],
      "{{.NetworkSettings.Networks.bridge.IPAddress}}",
    ]);
  return {
    run,
    visit: async (port) => fetchPage([], await ip(), port),
    async restart() {
      await must(["docker", "restart", "--time", "30", name]);
      await untilUp();
    },
    log: () => run("journalctl --no-pager -u snakeden-agent"),
    data: "/var/lib/snakeden",
    remove: () => start(["docker", "rm", "--force", "--volumes", name]),
  };
}

async function startTrueNas(folder: string): Promise<Host> {
  const { AGENT_IMAGE = "snakeden-agent" } = process.env;
  const project = "ix-snakeden-test";
  const data = `/mnt/hosts-test-${process.pid}/apps/snakeden`;
  mkdirSync(data, { recursive: true });
  const etc = join(folder, "etc");
  mkdirSync(etc);
  writeFileSync(join(etc, "version"), "25.10.8");
  writeFileSync(
    join(etc, "os-release"),
    'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\n',
  );
  writeFileSync(join(etc, "group"), "root:x:0:\nrender:x:107:\n");
  await must([
    "ln",
    "-s",
    "/usr/share/zoneinfo/America/Puerto_Rico",
    join(etc, "localtime"),
  ]);
  const bundle = "/etc/ssl/certs/ca-certificates.crt";
  writeFileSync(
    join(folder, "trusted.pem"),
    `${readFileSync(bundle, "utf8")}\n${readFileSync(join(folder, "ca.pem"), "utf8")}`,
  );
  const file = join(folder, "truenas.yaml");
  const text = readFileSync(
    join(import.meta.dir, "../agent/truenas.yaml"),
    "utf8",
  );
  writeFileSync(
    file,
    `${text
      .replace(/^( *image:).*$/m, `$1 ${AGENT_IMAGE}`)
      .replaceAll("/mnt/tank/apps/snakeden", data)
      .replace("- /etc:/host/etc:ro", `- ${etc}:/host/etc:ro`)
      .replace(
        /^( *)volumes:$/m,
        `$1extra_hosts: ["github.com:127.0.0.1"]\n$1volumes:\n$1  - ${folder}/trusted.pem:${bundle}:ro`,
      )}`,
  );
  const compose = (...command: string[]) =>
    must([
      ...["docker", "compose", "--project-name", project, "--file", file],
      ...command,
    ]);
  await compose("up", "--detach");
  // What the pasted command knows TrueNAS by.
  const tools = join(folder, "tools");
  mkdirSync(tools);
  writeFileSync(join(tools, "midclt"), "#!/bin/sh\n");
  chmodSync(join(tools, "midclt"), 0o755);
  const inPath = (script: string) =>
    `PATH=${tools}:$PATH; snakeden() { docker exec ${project}-agent-1 snakeden "$@"; }; ${script}`;
  await must(["ip", "netns", "add", "hosts-test"]);
  await must([
    "sh",
    "-ec",
    `ip link add hoststest type veth peer name eth0 netns hosts-test
    ip address add 10.98.0.1/24 dev hoststest
    ip link set hoststest up
    ip netns exec hosts-test ip address add 10.98.0.2/24 dev eth0
    ip netns exec hosts-test ip link set eth0 up`,
  ]);
  return {
    run: (script) => must(["sh", "-c", inPath(script)]),
    visit: (port) =>
      fetchPage(["ip", "netns", "exec", "hosts-test"], "10.98.0.1", port),
    // An update of TrueNAS or a new version of the app makes a new container.
    restart: async () => {
      await compose("down");
      await compose("up", "--detach");
    },
    log: () => compose("logs", "--no-log-prefix", "--timestamps"),
    data,
    async remove() {
      await start(["ip", "netns", "delete", "hosts-test"]);
      await start([
        ...["docker", "compose", "--project-name", project, "down"],
        "--volumes",
      ]);
      await start(["nft", "delete", "table", "inet", "snakeden_apps"]);
      rmSync(join(data, "../.."), { recursive: true, force: true });
    },
  };
}

async function fetchPage(
  enter: string[],
  address: string,
  port: number,
): Promise<string> {
  const { code, out } = await start([
    ...[...enter, "curl", "--silent", "--noproxy", "*", "--max-time", "2"],
    `http://${address}:${port}/`,
  ]);
  return code === 0 ? out : "closed";
}

const relays: { stop(): void }[] = [];

describe.skipIf(!kind)(`on ${kind}`, () => {
  let system: WholeSystem;
  let host: Host;
  let folder: string;
  let github: Awaited<ReturnType<typeof serveGithub>>;

  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), "hosts-"));
    system = await wholeSystem(
      {
        [`${machineId}/machine.toml`]: machineToml,
        ...proxy,
        ...wiki("1.0.0"),
        [`${appId}/app.toml`]: `ports = ["80/tcp"]\n`,
        [`${appId}/traefik.yaml`]:
          "http:\n  routers:\n    wiki:\n      rule: Host(`wiki.example.com`)\n      service: wiki\n  services:\n    wiki:\n      loadBalancer:\n        servers:\n          - url: http://web:80\n",
      },
      { machinesToken: token, patienceMs: 60_000 },
    );
    system.github.allow(token, "read");
    cpSync(
      join(import.meta.dir, "../dist/agent"),
      join(system.folder, "programs"),
      { recursive: true },
    );
    github = await serveGithub(folder, system.github.git);
    const den = Number(new URL(system.origin).port);
    const { RELAY } = process.env;
    host =
      kind === "debian"
        ? await startDebian(folder, [den, ...(RELAY ? [Number(RELAY)] : [])])
        : await startTrueNas(folder);
    for (const version of ["1.0.0", "1.1.0", "1.1.9"]) {
      await must(
        ["docker", "build", "--quiet", "--tag", image(version), "-"],
        `FROM busybox:1.37.0\nRUN echo ${version} > /version\nENTRYPOINT ["sh", "-c", ${JSON.stringify(program)}]\n`,
      );
      if (kind !== "debian") continue;
      const file = join(folder, "image.tar");
      await must(["docker", "save", "--output", file, image(version)]);
      await must(["docker", "cp", file, "hosts-test-debian:/root/image.tar"]);
      await host.run("docker load --input /root/image.tar");
    }
  }, 280_000);

  afterAll(async () => {
    if (process.env.KEEP) return;
    if (kind === "truenas") {
      const { out: ids } = await start([
        ...["docker", "ps", "--all", "--quiet", "--filter"],
        "name=^(linktest|proxy)-",
      ]);
      if (ids) await start(["docker", "rm", "--force", ...ids.split("\n")]);
    }
    await host?.remove();
    for (const one of relays) one.stop();
    await github?.stop(true);
    await system?.stop();
    rmSync(folder, { recursive: true, force: true });
  }, 60_000);

  /** The key for secrets that the machine has shown when it joined. */
  let savedKey = "";
  const read = (name: string) =>
    host.run(`cat ${host.data}/apps/${app}/db/${name}`);
  const isRunning = (name: string) =>
    system.until(
      (state) => system.app(name)(state)?.state === "running",
      `${name} running`,
    );

  test.skipIf(kind !== "debian")(
    "gets everything for a first machine without a den",
    async () => {
      const image = "hosts-test-den";
      await must(
        [
          ...["docker", "build", "--quiet", "--tag", image, "--file", "-"],
          join(import.meta.dir, "../dist/agent"),
        ],
        "FROM busybox:1.37.0\nCOPY snakeden-x64.gz /app/dist/agent/\n",
      );
      const file = join(folder, "den.tar");
      await must(["docker", "save", "--output", file, image]);
      const name = "hosts-test-debian";
      await must(["docker", "cp", file, `${name}:/root/den.tar`]);
      const script = join(import.meta.dir, "agent/install.sh");
      await must(["docker", "cp", script, `${name}:/root/install.sh`]);
      const said = await host.run(
        `docker load --input /root/den.tar && SNAKEDEN_IMAGE=${image} sh -s -- --setup < /root/install.sh`,
      );
      expect(said).toContain("Installing SOPS");
      expect(said).toEndWith("Go on with: sudo snakeden setup");
      // It only gets as far as the check of the machine, because Tailscale isn't there.
      const setup = await host.run("snakeden setup 2>&1 || true");
      expect(setup).toContain("Checking this machine");
      expect(setup).not.toContain("btrfs");
    },
    200_000,
  );

  test("joins with the pasted command", async () => {
    const invited = await system.post("/api/machines/invite", {
      name: "Home server",
    });
    const { command } = (await invited.json()) as { command: string };
    const said = await host.run(command);
    savedKey = /AGE-SECRET-KEY-1[A-Z0-9]+/.exec(said)![0];
    expect(said).toEndWith("Joined. This machine is connected.");
    const { machines } = await system.until(
      (state) => state.machines[0]!.system && state,
      "the first report",
    );
    expect(machines[0]!.system!.name).toStartWith(
      kind === "debian" ? "Debian GNU/Linux 13" : "TrueNAS 25.10.8",
    );
    expect(machines[0]!.canChange).toBeUndefined();
  }, 200_000);

  test("gets a secret, and runs the apps of the config repo", async () => {
    const before = await system.until(system.app(app), "the app in Git");
    const { publicKey } = await system.until(
      ({ machines }) => machines[0]!.missingKey,
      "the key that Git doesn't have",
    );
    await system.post("/api/machines/save-key", { id: machineId, publicKey });
    await system.until(
      ({ machines }) => !machines[0]!.missingKey,
      "the key in Git",
    );
    const value = "it's a $HOME";
    const saved = await system.change("/api/apps/settings", {
      ...{ id: appId, files: [], secrets: [{ name: "PASSWORD", value }] },
      otherChanges: before.settingsInGit?.otherChanges?.id,
    });
    expect(saved).toMatchObject({ status: "succeeded" });
    await isRunning(app);
    expect(await read("password")).toBe(value);
    await host.run("snakeden update proxy");
    await isRunning("proxy");
    expect(
      await host.run("docker exec proxy-proxy-1 ls /etc/traefik/apps"),
    ).toContain(`${app}.yaml`);
    const environment = await host.run(`docker exec ${app}-web-1 env`);
    if (kind === "truenas") {
      expect(environment).toContain("ZONE=America/Puerto_Rico");
      expect(environment).toContain("GROUP=107");
    }
  }, 200_000);

  test("keeps a port closed that is only for Tailscale", async () => {
    expect(await host.visit(open)).toBe("wiki 1.0.0");
    expect(await host.visit(closed)).toBe("closed");
    expect(
      await host.run(`curl -s --noproxy '*' http://127.0.0.1:${closed}/`),
    ).toBe(`${app}.yaml`);
  });

  test("leaves everything alone that isn't an app", async () => {
    const { alerts } = await system.read();
    expect(
      alerts.filter(({ level }) => level !== "info").map(({ title }) => title),
    ).toEqual([]);
    expect(await host.run("snakeden machine")).not.toContain("Photos");
    expect(await host.run("snakeden apply 2>&1 || true")).not.toContain("tank");
  });

  test("the command that updates the program works", async () => {
    const { origin } = system;
    const said = await host.run(
      `curl -fsSL ${origin}/agent/install.sh | sh -s -- ${origin} --update 2>&1 || true`,
    );
    expect(said).toContain(
      kind === "debian" ? "Updated." : "change the version of the image",
    );
    // The service has started a moment ago, and first looks after what runs already.
    await host.run(
      "for i in $(seq 30); do snakeden apps >/dev/null 2>&1 && exit; sleep 1; done; exit 1",
    );
  }, 100_000);

  test("updates, and takes a version back that doesn't work", async () => {
    await system.github.push("main", wiki("1.1.0"));
    await host.run(`snakeden update ${app}`);
    expect(await read("versions")).toBe("1.0.0\n1.1.0");
    await system.github.push("main", wiki("1.1.9"));
    expect(await host.run(`snakeden update ${app} 2>&1 || true`)).toContain(
      "exit code 3",
    );
    await isRunning(app);
    expect(await read("versions")).toBe("1.0.0\n1.1.0\n1.1.0");
    await system.until(
      (state) => versionOf(system.app(app)(state)) === "1.1.0",
      "the version before",
    );
  }, 200_000);

  test("comes back after a restart, with the port still closed", async () => {
    await host.restart();
    await isRunning(app);
    expect(await host.visit(open)).toBe("wiki 1.1.0");
    expect(await host.visit(closed)).toBe("closed");
    expect(await host.run("snakeden status")).toContain("Connected to");
  }, 200_000);

  test("goes back to the first version with its data", async () => {
    const now = system.app(app)(await system.read())!;
    const { id } = now.earlier!.at(-1)!;
    expect(
      await system.change("/api/apps/undo", {
        ...{ id: appId, earlier: id, installed: now.installed },
      }),
    ).toMatchObject({ status: "succeeded" });
    expect(await read("versions")).toBe("1.0.0\n1.0.0");
  }, 200_000);

  test("leaves the den, and the apps go on", async () => {
    await host.run("snakeden leave");
    expect(await host.visit(open)).toBe("wiki 1.0.0");
    expect(await host.visit(closed)).toBe("closed");
    expect(await host.run(`ls ${host.data}`)).not.toContain("state.json");
    if (kind === "debian") {
      expect(
        await host.run("ls /etc/systemd/system /usr/local/bin"),
      ).not.toContain("snakeden-agent");
    }
  }, 100_000);

  test("joins again with the key that somebody has saved", async () => {
    const publicKey = async () =>
      (await system.read()).machines[0]!.missingKey?.publicKey;
    await system.until(
      ({ machines }) => machines[0]!.canSetUpAgain,
      "the den to miss the machine",
    );
    const invited = await system.post("/api/machines/invite", {
      id: machineId,
    });
    const { command } = (await invited.json()) as { command: string };
    // The key is typed, so this needs a terminal.
    const said = await host.run(
      `(sleep 5; echo ${savedKey}; sleep 20) | script --quiet --return --command '${command} --key' /dev/null`,
    );
    expect(said).toContain("Joined. This machine is connected.");
    expect(said).not.toContain(savedKey);
    await isRunning(app);
    // Git still knows this key.
    expect(await publicKey()).toBeUndefined();
    await host.run(`snakeden restart ${app}`);
    expect(await host.visit(open)).toBe("wiki 1.0.0");
  }, 200_000);
});
