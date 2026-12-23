import { expect, test } from "bun:test";
import { readRepo } from "./check-repo.ts";
import { accessContext, appsBehind, namesAtHome, reachOf } from "./services.ts";

const compose = (name: string, more = "") => `services:
  ${name}:
    image: ${name}:1.0.0
${more}`;
const web = (name: string, routers: string, more = "") => `http:
  routers:
${routers}
  services:
    ${name}: { loadBalancer: { servers: [{ url: "http://${name}" }] } }
${more}`;
const router = (name: string, host: string, middlewares = "") =>
  `    ${name}: { rule: "Host(\`${host}\`)", service: ${name}, middlewares: [${middlewares}] }`;

function home(files: Record<string, string>) {
  const all = Object.entries({
    "machine.toml": "",
    "authelia/compose.yaml": compose("authelia"),
    "authelia/app.toml": 'provides = "login"\nmiddleware = "door"\n',
    "authelia/traefik.yaml": web(
      "authelia",
      router("authelia", "auth.example.com"),
      '  middlewares: { door: { forwardAuth: { address: "http://authelia/" } } }\n',
    ),
    "traefik/compose.yaml": compose("traefik"),
    "traefik/app.toml": 'ports = ["443/tcp"]\n',
    "traefik/traefik.yaml": `http:
  middlewares:
    tailnet-only: { ipAllowList: { sourceRange: [100.64.0.0/10] } }
`,
    ...files,
  }).map(([path, text]) => [`home/${path}`, text] as const);
  return readRepo(new Map(all)).machines[0]!;
}

test("each address that is only for Tailscale has no name at home", () => {
  const folder = home({
    "both/compose.yaml": compose("both"),
    "both/traefik.yaml": web(
      "both",
      router("both", "both.example.com", "tailnet-only, door"),
    ),
    "mixed/compose.yaml": compose("mixed"),
    "mixed/traefik.yaml": web(
      "mixed",
      `${router("mixed", "open.example.com")}
    inside: { rule: "Host(\`inside.example.com\`)", service: mixed, middlewares: [tailnet-only] }`,
    ),
  });
  expect(namesAtHome(folder)).toEqual(["auth.example.com", "open.example.com"]);
});

test("the apps behind a login are known by their names", () => {
  const { apps } = home({
    "wiki/compose.yaml": compose("wiki"),
    "wiki/app.toml": 'name = "Our wiki"\n',
    "wiki/traefik.yaml": web(
      "wiki",
      router("wiki", "wiki.example.com", "door@file"),
    ),
    "notes/compose.yaml": compose("notes"),
    "notes/traefik.yaml": web("notes", router("notes", "notes.example.com")),
  });
  expect(appsBehind(apps, "authelia")).toEqual(["Our wiki"]);
  expect(appsBehind(apps, "wiki")).toEqual([]);
});

test("a machine says how far it is open", () => {
  const at = (address: string) => `[network]
address = "${address}/24"
gateway = "192.0.2.1"
dns = []
`;
  expect(reachOf(home({}))).toBe("unknown");
  expect(reachOf(home({ "machine.toml": at("10.20.30.40") }))).toBe("unknown");
  expect(reachOf(home({ "machine.toml": at("203.0.113.5") }))).toBe("internet");
  expect(reachOf(home({ "traefik/app.toml": "ports = []\n" }))).toBe(
    "tailscale",
  );
});

test("another app that names the middleware for Tailscale borrows it", () => {
  const folder = home({
    "wiki/compose.yaml": compose("wiki"),
    "wiki/traefik.yaml": web(
      "wiki",
      router("wiki", "wiki.example.com", "notes-tailscale"),
    ),
    "notes/compose.yaml": compose("notes"),
  });
  expect(accessContext(folder, "notes").isLent).toBe(true);
  expect(accessContext(folder, "wiki").isLent).toBeUndefined();
});
