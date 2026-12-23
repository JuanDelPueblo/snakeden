import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { TestMachine } from "./apps/test-machine.ts";
import type { Container } from "./docker/types.ts";
import { HomeDns, type HomeDnsOptions } from "./home-dns.ts";
import { homeNames } from "./home-names.ts";
import { run } from "./run.ts";

const machineToml = (address: string) => `[network]
address = "${address}/24"
gateway = "192.0.2.1"
dns = ["198.51.100.1"]
`;
const compose = (image: string, more = "") => `services:
  web:
    image: ${image}:1.0
${more}`;
const web = (host: string, middlewares = "") => `http:
  routers:
    ${host.split(".")[0]}: { rule: "Host(\`${host}\`)", service: web${middlewares} }
  services:
    web: { loadBalancer: { servers: [{ url: "http://192.0.2.99:80" }] } }
`;
const pihole = {
  "compose.yaml": compose(
    "pihole",
    `    volumes:
      - \${APP_DATA}/data:/etc/pihole
      - \${APP_DATA}/more:/etc/dnsmasq.d
`,
  ),
  "app.toml": 'name = "Pi-hole"\nprovides = "dns"\n',
};

let home: TestMachine;
let server: Bun.Server<undefined>;
/** What the API of Pi-hole was asked. */
let asked: string[];
let blocking: { blocking: string; timer: number | null };
let dns: HomeDns;
let changes: number;
/** What Pi-hole answers. Undefined when it's silent. */
let answers: Map<string, string[]> | undefined;
let data: string;

beforeEach(async () => {
  home = new TestMachine();
  asked = [];
  changes = 0;
  answers = new Map();
  blocking = { blocking: "enabled", timer: null };
  server = Bun.serve({
    ...{ port: 0, hostname: "127.0.0.1" },
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const body = await request.text();
      asked.push(`${request.method} ${pathname} ${body}`.trim());
      if (pathname === "/api/auth" && request.method === "POST") {
        const isRight = JSON.parse(body).password === "made-by-pihole";
        return isRight
          ? Response.json({ session: { sid: "abc" } })
          : new Response("", { status: 401 });
      }
      if (request.headers.get("sid") !== "abc") {
        return new Response("", { status: 401 });
      }
      if (request.method === "DELETE")
        return new Response(null, { status: 204 });
      if (pathname === "/api/dns/blocking" && request.method === "POST") {
        const { blocking: isOn, timer } = JSON.parse(body);
        blocking = { blocking: isOn ? "enabled" : "disabled", timer };
      }
      return Response.json(blocking);
    },
  });
  home.repo.write("home/machine.toml", machineToml("192.0.2.10"));
  await home.engine.deploy("pihole", home.repo.save("pihole", pihole));
  data = join(home.layout.app("pihole").data, "data");
  mkdirSync(join(data, "hosts"), { recursive: true });
  writeFileSync(join(data, "hosts", "custom.list"), "192.0.2.77 printer\n");
  writeFileSync(join(data, "cli_pw"), "made-by-pihole");
  dns = start();
});
afterEach(async () => {
  await server.stop(true);
  home.remove();
});

const start = (options: Partial<HomeDnsOptions> = {}) =>
  new HomeDns({
    ...{ run, root: home.root, machine: "home", patienceMs: 0, settleMs: 0 },
    docker: {
      containers: async () => [
        {
          ...{ state: "running", service: "web" },
          networks: [{ address: `127.0.0.1:${server.port}` }],
        } as unknown as Container,
      ],
    },
    changed: () => changes++,
    resolve: async (_, name) => answers && (answers.get(name) ?? []),
    nameServers: () => ["198.51.100.1"],
    ...options,
  });

const read = (path: string) =>
  readFileSync(join(home.layout.app("pihole").data, path), "utf8")
    .split("\n")
    .slice(1, -1);
async function save(app: string, files: Record<string, string | undefined>) {
  home.repo.save(app, files);
  await home.engine.check();
  await dns.look();
}

test("names of apps come and go, and the entries of a person stay", async () => {
  await save("films", {
    "compose.yaml": compose("films"),
    "traefik.yaml": web("films.example.com"),
  });
  expect(read("data/hosts/snakeden.list")).toEqual([
    "192.0.2.10 films.example.com",
  ]);
  expect(read("more/snakeden.conf")).toEqual([
    "local=/films.example.com/",
    "server=/*.films.example.com/#",
  ]);
  expect(asked).toContain("POST /api/action/restartdns");
  expect(dns.state()).toMatchObject({
    ...{ app: "pihole", name: "Pi-hole", answers: true, blocks: true },
    ...{ names: 1, missing: ["films.example.com"] },
  });

  answers!.set("films.example.com", ["192.0.2.10"]);
  asked = [];
  await dns.look();
  expect(dns.state()!.missing).toEqual([]);
  // Nothing has changed, so nothing starts anew.
  expect(asked).not.toContain("POST /api/action/restartdns");

  await save("films", { "compose.yaml": undefined, "traefik.yaml": undefined });
  expect(read("data/hosts/snakeden.list")).toEqual([]);
  expect(readFileSync(join(data, "hosts", "custom.list"), "utf8")).toBe(
    "192.0.2.77 printer\n",
  );
  expect(readdirSync(join(data, "hosts")).sort()).toEqual([
    ...["custom.list", "snakeden.list"],
  ]);
});

test("a machine has its names only when it's in the same network", () => {
  const app = (machine: string, host: string, middlewares?: string) =>
    Object.entries({
      [`${machine}/${host.split(".")[0]}/compose.yaml`]: compose("web"),
      [`${machine}/${host.split(".")[0]}/traefik.yaml`]: web(host, middlewares),
    });
  const files = new Map([
    ["home/machine.toml", ""],
    ...app("home", "films.example.com"),
    ...app("home", "*.example.com"),
    ["attic/machine.toml", machineToml("192.0.2.20")],
    ...app("attic", "photos.example.com"),
    ["cloud/machine.toml", machineToml("203.0.113.5")],
    ...app("cloud", "den.example.com"),
    ["cellar/machine.toml", ""],
    ...app("cellar", "wine.example.com"),
  ]);
  const own = { machine: "home", address: "192.0.2.10/24" };
  const expected: [string, string][] = [
    ["photos.example.com", "192.0.2.20"],
    ["films.example.com", "192.0.2.10"],
  ];
  expect([...homeNames(files, own).names].sort()).toEqual(expected.sort());

  // From the network at home, nobody gets into one that is only for Tailscale.
  const only = `  middlewares:
    films-tailscale: { ipAllowList: { sourceRange: [100.64.0.0/10] } }
`;
  files.set(
    "home/films/traefik.yaml",
    web("films.example.com", ", middlewares: [films-tailscale]") + only,
  );
  expect([...homeNames(files, own).names.keys()]).toEqual([
    "photos.example.com",
  ]);

  // The same goes for a whole machine whose firewall keeps Traefik closed.
  files.set(
    "attic/traefik/compose.yaml",
    'services: { traefik: { image: "traefik:v3.8.3", ports: ["443:443"] } }\n',
  );
  files.set("attic/traefik/app.toml", "ports = []\n");
  expect(homeNames(files, own)).toEqual({
    names: new Map(),
    closed: ["attic"],
  });
  files.set("attic/traefik/app.toml", 'ports = ["443/tcp"]\n');
  expect(homeNames(files, own).names.size).toBe(1);
});

test("blocking can be paused for five minutes", async () => {
  await dns.pause(true);
  expect(asked).toContain(
    'POST /api/dns/blocking {"blocking":false,"timer":300}',
  );
  const { blocks, pausedUntil } = dns.state()!;
  expect(blocks).toBe(false);
  const left = Date.parse(pausedUntil!) - Date.now();
  expect(left).toBeGreaterThan(290_000);
  expect(left).toBeLessThanOrEqual(310_000);
  await dns.pause(false);
  expect(dns.state()).toMatchObject({ blocks: true });
  expect(dns.state()!.pausedUntil).toBeUndefined();
  // Each session is given back.
  const count = (text: string) => asked.filter((one) => one.startsWith(text));
  expect(count("DELETE /api/auth")).toHaveLength(
    count("POST /api/auth").length,
  );
});

test("new names arrive before a pause, because they would end it", async () => {
  await dns.look();
  home.repo.save("films", {
    "compose.yaml": compose("films"),
    "traefik.yaml": web("films.example.com"),
  });
  await home.engine.check();
  asked = [];
  await dns.pause(true);
  const restart = asked.indexOf("POST /api/action/restartdns");
  const pause = asked.findIndex((one) => one.includes('"timer":300'));
  expect(restart).toBeGreaterThanOrEqual(0);
  expect(pause).toBeGreaterThan(restart);
  expect(asked.lastIndexOf("POST /api/action/restartdns")).toBe(restart);
});

test("a short silence is no alarm, and a longer one is", async () => {
  dns = start({ patienceMs: 100 });
  await dns.look();
  answers = undefined;
  await dns.look();
  expect(dns.state()!.answers).toBe(true);
  await Bun.sleep(120);
  await dns.look();
  expect(dns.state()!.answers).toBe(false);
  expect(changes).toBeGreaterThan(1);
  answers = new Map();
  await dns.look();
  expect(dns.state()!.answers).toBe(true);
});

test("a machine that asks its own Pi-hole says so", async () => {
  dns = start({ nameServers: () => ["192.0.2.10"] });
  await dns.look();
  expect(dns.state()!.asksItself).toBe(true);
});

test("Pi-hole can't lead the agent to other files", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const outside = join(home.folder, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "secret"), "made-by-pihole");
  rmSync(join(data, "hosts"), { recursive: true });
  symlinkSync(outside, join(data, "hosts"));
  rmSync(join(data, "cli_pw"));
  symlinkSync(join(outside, "secret"), join(data, "cli_pw"));
  await dns.look();
  expect(readdirSync(outside)).toEqual(["secret"]);
  expect(dns.state()!.blocks).toBeUndefined();

  rmSync(join(data, "hosts"));
  mkdirSync(join(data, "hosts"));
  symlinkSync(join(outside, "secret"), join(data, "hosts", "snakeden.list"));
  await dns.look();
  expect(readFileSync(join(outside, "secret"), "utf8")).toBe("made-by-pihole");
  expect(existsSync(join(data, "hosts", "snakeden.list"))).toBe(true);
  errors.mockRestore();
});

test("without Pi-hole there is nothing to say", async () => {
  await home.engine.remove("pihole", { keepData: false });
  await dns.look();
  expect(dns.state()).toBeUndefined();
  await expect(dns.pause(true)).rejects.toThrow("has no Pi-hole");
});

test("names stay while there's no copy of the config repo", async () => {
  await save("films", {
    "compose.yaml": compose("films"),
    "traefik.yaml": web("films.example.com"),
  });
  rmSync(home.layout.repo, { recursive: true });
  dns = start();
  await dns.look();
  expect(read("data/hosts/snakeden.list")).toEqual([
    "192.0.2.10 films.example.com",
  ]);
});
