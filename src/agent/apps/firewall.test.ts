import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, type Run } from "../run.ts";
import { homeFiles } from "../../features/home-den/files.ts";
import { createAppEngine } from "./engine.ts";
import { createFirewall } from "./firewall.ts";
import { createForeignFirewall } from "./foreign-firewall.ts";
import { type AppFiles, TestRepo } from "./test-machine.ts";
import type { AppEngine } from "./types.ts";

// The firewall of the system image, with a Docker of its own and its rules, as root:
//
//   DOCKER_TEST=firewall bun test src/agent/apps/firewall.test.ts
//
// With "foreign-firewall", it's the one for a machine with another system, such as Debian.
//
// It plays a machine, a visitor from the internet and another machine in Tailscale, each in a network
// namespace. It needs ip, nft, iptables, dockerd and python3, and a Docker that has the image or can get it.
const { DOCKER_TEST = "" } = process.env;
const isForeign = DOCKER_TEST === "foreign-firewall";
const isWanted = isForeign || ["1", "firewall"].includes(DOCKER_TEST);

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
const nft = join(
  import.meta.dir,
  "../../../image/root/usr/lib/snakeden/firewall.nft",
);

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

const title = `with the firewall ${isForeign ? "for another system" : "of the system image"}`;
describe.skipIf(!isWanted)(title, () => {
  const programs: Bun.Subprocess[] = [];
  let folder: string;
  let socket: string;
  let engine: AppEngine;
  let repo: TestRepo;
  const rules = () => join(folder, "firewall.d");

  const docker = (...command: string[]) =>
    must(["docker", "--host", `unix://${socket}`, ...command]);
  /** What systemd does to read the rules again. */
  const reload = () => {
    if (isForeign) return;
    inside(machine, "nft", "--file", nft);
    for (const file of readdirSync(rules()).filter((one) =>
      one.endsWith(".nft"),
    )) {
      inside(machine, "nft", "--file", join(rules(), file));
    }
  };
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
  /** The same from inside of an app. */
  const visitFrom = (app: string, address: string, service = "web") => {
    const { exitCode, stdout } = Bun.spawnSync([
      ...[
        "docker",
        "--host",
        `unix://${socket}`,
        "exec",
        `${app}-${service}-1`,
      ],
      ...["wget", "-T", "2", "-q", "-O", "-", `http://${address}:8443/`],
    ]);
    return exitCode === 0 ? stdout.toString().trim() : "closed";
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
    mkdirSync(rules());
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
    const reloading: Run = async (command, options) => {
      if (command[0] !== "systemctl") return await run(command, options);
      reload();
      return { code: 0, out: "", error: "" };
    };
    const firewall = isForeign
      ? createForeignFirewall(
          (command, options) => run([...enter(machine), ...command], options),
          join(folder, "snakeden"),
        )
      : createFirewall(reloading, rules());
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
    reload();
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

  test.skipIf(!isForeign)(
    "closes nothing of others, and brings its rules back",
    async () => {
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
    },
    120_000,
  );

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

    // A port of the machine itself opens no container that listens on the same.
    const own = join(rules(), "_machine.nft");
    writeFileSync(own, "add rule inet snakeden allowed tcp dport 80 accept\n");
    reload();
    expect(visit(visitor, at.machine, 8081)).toBe("closed");
    rmSync(own);

    await engine.remove("bound", { keepData: false });
    if (isForeign) return;
    expect(readdirSync(rules()).sort()).toEqual([
      ...["hosted.nft", "site.nft", "who.nft"],
    ]);
  }, 120_000);

  // On another system, containers of others need that way too.
  test.skipIf(isForeign)(
    "containers reach other devices in Tailscale only with a word in app.toml",
    async () => {
      expect(
        inside(machine, "ping", "-c", "1", "-W", "2", at.home),
      ).toBeTruthy();
      expect(visitFrom("admin", at.home)).toBe("closed");

      const files = web(
        "inner",
        "networks: { default: { gw_priority: 1 }, proxy: {} }",
      );
      const compose = `${files["compose.yaml"]}networks: { proxy: { external: true } }\n`;
      await deploy("inner", {
        ...{ "compose.yaml": compose, "app.toml": "tailscale = true\n" },
      });
      expect(visitFrom("inner", at.home)).toBe("only for Tailscale");
      expect(visitFrom("admin", at.home)).toBe("closed");
      // Its networks are others after a restart.
      await engine.restart("inner");
      expect(visitFrom("inner", at.home)).toBe("only for Tailscale");
      expect(readFileSync(join(rules(), "inner.nft"), "utf8")).toContain(
        "tailnet iifname",
      );
      // It still gets everywhere else, and answers whoever comes over Tailscale.
      expect(visit(home, at.onTailscale, 8081)).toBe("admin");
      await deploy("inner", { "compose.yaml": compose, "app.toml": "" });
      expect(visitFrom("inner", at.home)).toBe("closed");
    },
    120_000,
  );

  test.skipIf(isForeign)(
    "a home den gets to Tailscale, and only Traefik gets to it",
    async () => {
      const [den, traefik] = [
        "example/snakeden:1.0.0",
        "example/traefik:1.0.0",
      ];
      for (const name of [den, traefik]) docker("tag", image, name);
      const url = "https://home.den.example.com";
      const files = homeFiles({
        image: den,
        mainUrl: "https://den.example",
        url,
      });
      const homeDen = {
        // A page in place of the program.
        "compose.yaml": files["compose.yaml"]!.replace(
          /^ +HOME_DEN_KEY:.*\n/m,
          "",
        ).replace(
          "    restart:",
          `    init: true
    command: sh -c "mkdir /tmp/w && echo den > /tmp/w/index.html && exec httpd -f -h /tmp/w -p 8443"
    restart:`,
        ),
        "app.toml": files["app.toml"]!,
      };
      const front = (networks: string): AppFiles => ({
        "compose.yaml": `services:
  door:
    image: ${traefik}
    init: true
    command: sleep 100000
    networks: ${networks}
networks: { proxy: { external: true }, den: { external: true } }
`,
        "app.toml": "",
      });
      await deploy("door", front("[proxy]"));
      await expect(deploy("home-den", homeDen)).rejects.toThrow(
        "Traefik isn't in the network den, so nobody could open SnakeDen.",
      );
      await deploy(
        "door",
        front("{ proxy: {}, den: { ipv4_address: 172.30.254.2 } }"),
      );
      await deploy("home-den", homeDen);

      expect(visitFrom("home-den", at.home, "home-den")).toBe(
        "only for Tailscale",
      );
      // The network of all dens and Traefik gives no right to anybody.
      expect(visitFrom("door", at.home, "door")).toBe("closed");
      const { proxy, ...networks } = JSON.parse(
        docker(
          ...["inspect", "--format", "{{json .NetworkSettings.Networks}}"],
          "home-den-home-den-1",
        ),
      ) as Record<string, { IPAddress: string }>;
      expect(proxy).toBeUndefined();
      expect(Object.keys(networks).sort()).toEqual(["den", "home-den_default"]);
      const neighbour = web(
        "neighbour",
        "networks: [proxy]\nnetworks: { proxy: { external: true } }",
      );
      neighbour["compose.yaml"] = neighbour["compose.yaml"]!.replace(
        "  web:",
        "  neighbour:",
      );
      await deploy("neighbour", neighbour);
      for (const { IPAddress } of Object.values(networks)) {
        expect(visitFrom("neighbour", IPAddress, "neighbour")).toBe("closed");
      }
      expect(visitFrom("door", networks.den!.IPAddress, "door")).toBe("den");
      expect(
        visitFrom("door", networks["home-den_default"]!.IPAddress, "door"),
      ).toBe("closed");
      // Whoever is in the same network could pose as Traefik or the den. In its own one, there is nobody.
      const inside = (network: string) =>
        Object.values(
          JSON.parse(
            docker(
              "network",
              "inspect",
              "--format",
              "{{json .Containers}}",
              network,
            ),
          ) as Record<string, { Name: string }>,
        )
          .map(({ Name }) => Name)
          .sort();
      expect(inside("home-den_default")).toEqual(["home-den-home-den-1"]);
      expect(inside("den")).toEqual(["door-door-1", "home-den-home-den-1"]);
    },
    120_000,
  );
});
