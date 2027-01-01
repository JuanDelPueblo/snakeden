import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../run.ts";
import { createAppEngine } from "./engine.ts";
import { createForeignFirewall } from "./foreign-firewall.ts";
import { type AppFiles, TestRepo } from "./test-machine.ts";
import type { AppEngine } from "./types.ts";

// The firewall of the apps, with a Docker of its own and its rules, as root:
//
//   DOCKER_TEST=foreign-firewall bun test src/agent/apps/firewall.test.ts
//
// It plays a machine, a visitor from the internet and another machine in Tailscale, each in a network
// namespace. It needs ip, nft, iptables, dockerd and python3, and a Docker that has the image or can get it.
const { DOCKER_TEST = "" } = process.env;

const image = "busybox:1.37.0";
const [machine, visitor, home] = ["dent-m", "dent-v", "dent-h"];
const at = {
  ...{ machine: "203.0.113.10", other: "203.0.113.11" },
  ...{
    machine6: "2001:db8::10",
    home: "100.64.0.2",
    onTailscale: "100.64.0.1",
  },
};
/** Some computers have none at all. Where the tests run for a pull request, they must be there. */
const hasIPv6 = existsSync("/proc/sys/net/ipv6") || !!process.env.CI;

function must(command: string[], input?: string): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(command, {
    ...(input !== undefined && { stdin: Buffer.from(input) }),
  });
  if (exitCode !== 0) {
    throw new Error(`${command.join(" ")}: ${stderr.toString()}`);
  }
  return stdout.toString().trim();
}
/** Without a view of its own of /sys, unlike "ip netns exec", because Docker needs the one with cgroups. */
const enter = (place: string) => ["nsenter", `--net=/run/netns/${place}`];
const inside = (place: string, ...command: string[]) =>
  must([...enter(place), ...command]);

describe.skipIf(DOCKER_TEST !== "foreign-firewall")("the firewall", () => {
  const programs: Bun.Subprocess[] = [];
  let folder: string;
  let socket: string;
  let engine: AppEngine;
  let repo: TestRepo;

  const docker = (...command: string[]) =>
    must(["docker", "--host", `unix://${socket}`, ...command]);
  const start = (place: string, ...command: string[]) => {
    const log = Bun.file(join(folder, `${programs.length}.log`));
    programs.push(
      Bun.spawn([...enter(place), ...command], {
        ...{ stdout: log, stderr: log },
      }),
    );
  };

  /** The page behind an address, or "closed". */
  const visit = (from: string, address: string, port: number) => {
    const host = address.includes(":") ? `[${address}]` : address;
    const script = `import sys,urllib.request as u
o=u.build_opener(u.ProxyHandler({}))
try: print(o.open(sys.argv[1],timeout=2).read().decode().strip())
except Exception: print("closed")`;
    const url = `http://${host}:${port}/`;
    return inside(from, "python3", "-c", script, url);
  };
  const web = (name: string, ports: string, more = ""): AppFiles => ({
    "compose.yaml": `services:
  web:
    image: ${image}
    init: true
    restart: unless-stopped
    command: sh -c "mkdir /w && echo ${name} > /w/index.html && exec httpd -f -h /w -p ${name === "hosted" ? 8090 : 80}"
    ${ports}
`,
    "app.toml": more,
  });
  const deploy = async (app: string, files: AppFiles) =>
    await engine.deploy(app, repo.save(app, files));

  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), "fw-"));
    socket = join(folder, "docker.sock");
    for (const place of [machine, visitor, home]) {
      must(["ip", "netns", "add", place]);
      inside(place, "ip", "link", "set", "lo", "up");
    }
    const connect = (
      name: string,
      other: string,
      [mine, theirs]: [string[], string[]],
    ) => {
      must([
        ...["ip", "link", "add", name, "netns", machine, "type", "veth"],
        ...["peer", "name", name, "netns", other],
      ]);
      for (const [place, addresses] of [
        [machine, mine],
        [other, theirs],
      ] as const) {
        for (const one of addresses) {
          if (one.includes(":") && !hasIPv6) continue;
          const flags = one.includes(":") ? ["nodad"] : [];
          inside(place, "ip", "address", "add", one, "dev", name, ...flags);
        }
        inside(place, "ip", "link", "set", name, "up");
      }
    };
    connect("eth0", visitor, [
      [`${at.machine}/24`, `${at.other}/24`, `${at.machine6}/64`],
      ["203.0.113.99/24", "2001:db8::99/64"],
    ]);
    connect("tailscale0", home, [[`${at.onTailscale}/10`], [`${at.home}/10`]]);
    // Whoever is in a container leaves through the machine.
    inside(machine, "ip", "route", "add", "default", "via", "203.0.113.99");

    // Docker would take the containerd of the computer when it has one. What uses the network of the machine
    // would then be outside of the one here.
    const containerd = join(folder, "c.sock");
    start(
      machine,
      ...["containerd", "--address", containerd],
      ...["--root", join(folder, "c-root"), "--state", join(folder, "c-state")],
    );
    start(
      machine,
      ...["dockerd", "--host", `unix://${socket}`],
      ...[
        "--data-root",
        join(folder, "data"),
        "--pidfile",
        join(folder, "pid"),
      ],
      ...["--exec-root", join(folder, "exec"), "--containerd", containerd],
    );
    for (let i = 0; ; i++) {
      try {
        docker("version");
        break;
      } catch (error) {
        if (i > 100) throw error;
        await Bun.sleep(200);
      }
    }
    const saved = join(folder, "image.tar");
    must(["sh", "-c", `docker image inspect ${image} || docker pull ${image}`]);
    must(["docker", "save", "--output", saved, image]);
    docker("load", "--input", saved);

    const pages = join(folder, "home");
    mkdirSync(pages);
    writeFileSync(join(pages, "index.html"), "only for Tailscale\n");
    start(home, "python3", "-m", "http.server", "8443", "--directory", pages);

    repo = new TestRepo(join(folder, "config"));
    const firewall = createForeignFirewall(
      (command, options) => run([...enter(machine), ...command], options),
      join(folder, "snakeden"),
    );
    // As the agent does it when it starts.
    await firewall.load?.();
    engine = createAppEngine({
      ...{ machine: "home", repo: { url: repo.folder }, socket },
      ...{ keyFile: join(folder, "key"), root: join(folder, "snakeden") },
      ...{ home: join(folder, "root"), leastFreeBytes: 0 },
      firewall,
      traefik: { host: "127.0.0.1", port: 9 },
      timing: { limitMs: 20_000, steadyMs: 500, everyMs: 100 },
    });
  }, 120_000);

  afterAll(async () => {
    try {
      const ids = docker("ps", "--all", "--quiet");
      if (ids) docker("rm", "--force", ...ids.split("\n"));
    } catch {
      // It has never started.
    }
    for (const one of programs) one.kill();
    await Promise.all(programs.map(({ exited }) => exited));
    for (const place of [machine, visitor, home]) {
      Bun.spawnSync(["ip", "netns", "delete", place]);
    }
    const places = must([
      "findmnt",
      "--raw",
      "--noheadings",
      "--output",
      "TARGET",
    ]);
    for (const one of places.split("\n")) {
      if (one.startsWith(`${folder}/`)) Bun.spawnSync(["umount", one]);
    }
    rmSync(folder, { recursive: true, force: true });
  });

  test("an open port opens nothing of another app", async () => {
    // Traefik and an app that is only for Tailscale listen on the same port in their containers.
    await deploy(
      "front",
      web("front", 'ports: ["80:80"]', 'ports = ["80/tcp"]'),
    );
    await deploy("admin", web("admin", 'ports: ["8081:80"]', "ports = []"));
    const internet = (port: number, address = at.machine) =>
      visit(visitor, address, port);
    expect(internet(80)).toBe("front");
    expect(internet(8081)).toBe("closed");
    if (hasIPv6) expect(internet(80, at.machine6)).toBe("front");
    expect(internet(8081, at.machine6)).toBe("closed");
    expect(visit(home, at.onTailscale, 8081)).toBe("admin");

    // The other way round, and an old app.toml with the number of the container.
    await deploy("front", web("front", 'ports: ["80:80"]', "ports = []"));
    await deploy(
      "site",
      web("site", 'ports: ["8082:80"]', 'ports = ["80/tcp"]'),
    );
    expect(internet(80)).toBe("closed");
    expect(internet(80, at.machine6)).toBe("closed");
    expect(internet(8081)).toBe("closed");
    expect(internet(8082)).toBe("site");
    if (hasIPv6) expect(internet(8082, at.machine6)).toBe("site");
  }, 120_000);

  test("an app sees who visits it over Tailscale, and not this machine", async () => {
    // What Tailscale adds to a machine, for the way into other networks.
    const mark = "0x40000/0xff0000";
    inside(
      machine,
      ...["iptables", "-I", "FORWARD", "-i", "tailscale0"],
      ...["-j", "MARK", "--set-mark", mark],
    );
    inside(
      machine,
      ...["iptables", "-t", "nat", "-A", "POSTROUTING"],
      ...["-m", "mark", "--mark", mark, "-j", "MASQUERADE"],
    );
    const files = web("who", 'ports: ["8085:80"]', 'ports = ["80/tcp"]');
    // It writes down the address of each visitor.
    files["compose.yaml"] = files["compose.yaml"]!.replace(
      "httpd -f",
      "httpd -f -vv",
    );
    await deploy("who", files);
    const isSeen = async (address: string) => {
      for (let i = 0; i < 20; i++) {
        const log = Bun.spawnSync([
          ...["docker", "--host", `unix://${socket}`, "logs", "who-web-1"],
        ]);
        if (`${log.stdout}${log.stderr}`.includes(address)) return true;
        await Bun.sleep(100);
      }
      return false;
    };
    expect(visit(home, at.onTailscale, 8085)).toBe("who");
    expect(await isSeen(at.home)).toBeTrue();
    expect(visit(visitor, at.machine, 8085)).toBe("who");
    expect(await isSeen("203.0.113.99")).toBeTrue();
  }, 120_000);

  test("closes nothing of others, and brings its rules back", async () => {
    docker(
      ...["run", "--detach", "--init", "--publish", "8086:80", image],
      ...["sh", "-c", "echo other > /tmp/index.html; httpd -f -h /tmp"],
    );
    await Bun.sleep(500);
    expect(visit(visitor, at.machine, 8086)).toBe("other");
    expect(visit(visitor, at.machine, 8081)).toBe("closed");
    inside(machine, "nft", "delete", "table", "inet", "snakeden_apps");
    expect(visit(visitor, at.machine, 8081)).toBe("admin");
    inside(machine, "nft", "--file", join(folder, "snakeden/firewall.nft"));
    expect(visit(visitor, at.machine, 8081)).toBe("closed");
  }, 120_000);

  test("one address, a range, and the network of the machine", async () => {
    await deploy(
      "bound",
      web("bound", `ports: ["${at.other}:8083:80"]`, 'ports = ["80/tcp"]'),
    );
    // Somebody else has the same port at another address, only for Tailscale.
    await deploy(
      "beside",
      web("beside", `ports: ["${at.machine}:8083:80"]`, "ports = []"),
    );
    expect(visit(visitor, at.other, 8083)).toBe("bound");
    expect(visit(visitor, at.machine, 8083)).toBe("closed");

    await deploy(
      "hosted",
      web("hosted", "network_mode: host", 'ports = ["8090/tcp"]'),
    );
    expect(visit(visitor, at.machine, 8090)).toBe("hosted");
    const { deployed } = (await engine.list()).find(
      ({ id }) => id === "hosted",
    )!;
    expect(deployed).toBeDefined();

    await engine.remove("bound", { keepData: false });
  }, 120_000);
});
