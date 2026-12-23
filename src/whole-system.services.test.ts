import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { withAccess } from "./config/access.ts";
import type { AppSettings } from "./features/apps/settings-api.ts";
import { machineId, wholeSystem, type WholeSystem } from "./whole-system.ts";

const app = (image: string, more = "") => `services:
  ${image.split(":")[0]}:
    image: ${image}
    networks: [proxy]
${more}networks: { proxy: { external: true } }
`;
const address = (name: string, more = "") => `http:
  routers:
    ${name}:
      rule: Host(\`${name}.example.com\`) # by hand
      service: ${name}
  services:
    ${name}: { loadBalancer: { servers: [{ url: "http://${name}" }] } }
${more}`;

let system: WholeSystem;
let hosts: string;
beforeAll(async () => {
  system = await wholeSystem({
    [`${machineId}/machine.toml`]: `[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = ["192.0.2.1"]
`,
    [`${machineId}/pihole/compose.yaml`]: app(
      "pihole:1.0.0",
      "    volumes:\n      - ${APP_DATA}:/etc/pihole\n",
    ),
    [`${machineId}/pihole/app.toml`]: 'name = "Pi-hole"\nprovides = "dns"\n',
    [`${machineId}/authelia/compose.yaml`]: app("authelia:1.0.0"),
    [`${machineId}/authelia/app.toml`]:
      'name = "Authelia"\nprovides = "login"\nmiddleware = "authelia"\n',
    [`${machineId}/authelia/traefik.yaml`]: address(
      "authelia",
      '  middlewares:\n    authelia: { forwardAuth: { address: "http://authelia/" } }\n',
    ),
    [`${machineId}/wiki/compose.yaml`]: app("wiki:1.0.0"),
    [`${machineId}/wiki/traefik.yaml`]: address("wiki"),
  });
  hosts = join(system.agentFolder, "apps/pihole/hosts");
  await system.join();
  system.startAgent();
  await system.until(
    // The change of the machine, and the three apps.
    ({ configSources: [one] }) => one?.changes.length === 4,
    "all changes in Git",
  );
  const done = await system.change(
    "/api/config/apply",
    await system.applyAll(),
  );
  expect(done).toMatchObject({ status: "succeeded" });
}, 30_000);
afterAll(() => system.stop());

const names = () => {
  const file = join(hosts, "snakeden.list");
  return existsSync(file)
    ? readFileSync(file, "utf8").split("\n").slice(1, -1)
    : [];
};
const settings = () =>
  system.get<AppSettings>(`/api/apps/settings?id=${machineId}/wiki`);

test("Pi-hole knows the apps at home, and the machine says so", async () => {
  // Pi-hole makes this folder when it starts for the first time.
  mkdirSync(hosts, { recursive: true });
  await system.until(
    ({ machines: [one] }) =>
      one?.dns?.names === 2 && one.dns.missing.length === 0,
    "the names at home",
  );
  expect(names()).toEqual([
    "192.0.2.10 authelia.example.com",
    "192.0.2.10 wiki.example.com",
  ]);
  const { machines, alerts } = await system.read();
  expect(machines[0]!.dns).toMatchObject({
    ...{ appId: `${machineId}/pihole`, name: "Pi-hole", answers: true },
  });
  expect(alerts.filter(({ title }) => title.includes("Pi-hole"))).toEqual([]);
}, 20_000);

test("who can open an app is one change in Git, and the machine uses it", async () => {
  const { files, access } = await settings();
  expect(access!.context.login).toMatchObject({
    ...{ name: "Authelia", domain: "example.com" },
  });
  const file = files.find(({ path }) => path.endsWith("traefik.yaml"))!;
  const commits = (await system.github.log()).length;
  const save = async (to: "login" | "tailscale") => {
    const now = (await settings()).files.find((one) => one.file === file.file)!;
    const text = withAccess(now.text, to, access!.context)!;
    const done = await system.change("/api/apps/settings", {
      id: `${machineId}/wiki`,
      files: [{ file: file.file, seen: now.version, text }],
    });
    expect(done).toMatchObject({ status: "succeeded" });
    return readFileSync(join(system.agentFolder, "traefik/wiki.yaml"), "utf8");
  };
  const written = await save("login");
  expect(written).toContain("middlewares: [authelia]");
  expect(written).toContain("# by hand");
  expect((await system.github.log()).length).toBe(commits + 1);
  expect(names()).toHaveLength(2);

  // From the network at home, nobody could open it, so its name doesn't lead there anymore.
  expect(await save("tailscale")).toContain("wiki-tailscale");
  await system.until(
    ({ machines: [one] }) => one?.dns?.names === 1,
    "the name that is gone",
  );
  expect(names()).toEqual(["192.0.2.10 authelia.example.com"]);
}, 40_000);

test("a DNS server that stays silent is an alert, and it goes away again", async () => {
  const silent = join(system.agentFolder, "dns-is-silent");
  writeFileSync(silent, "");
  const alert = await system.until(
    ({ alerts }) => alerts.find(({ title }) => title.includes("Pi-hole")),
    "the alert",
  );
  expect(alert).toMatchObject({
    ...{ level: "critical", appId: `${machineId}/pihole` },
    title: "DNS at home is down, because Pi-hole on Home server doesn't answer",
  });
  rmSync(silent);
  await system.until(
    ({ alerts, machines: [one] }) =>
      one?.dns?.answers &&
      !alerts.some(({ title }) => title.includes("Pi-hole")),
    "the end of the alert",
  );
}, 20_000);

test("a pause that doesn't reach Pi-hole says so", async () => {
  const answer = await system.post("/api/machines/dns/pause", {
    ...{ id: machineId, pause: true },
  });
  expect(await answer.text()).toContain(
    "Pi-hole doesn't answer. Check that it runs.",
  );
});
