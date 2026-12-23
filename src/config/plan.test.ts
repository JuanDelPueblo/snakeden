import { expect, test } from "bun:test";
import { filesIn } from "./files.ts";
import { planApp } from "./plan.ts";
import { goodRepo } from "./test-repo.ts";

const repo = goodRepo();
const plan = (app: string, changes: Record<string, string> = {}) =>
  planApp({
    app,
    machine: "home",
    files: new Map([
      ...filesIn(repo, `home/${app}`),
      ...Object.entries(changes),
    ]),
    machineToml: repo.get("home/machine.toml"),
    sopsYaml: repo.get(".sops.yaml"),
  });

test("a plan has all that a machine needs to know", () => {
  expect(plan("photos")).toMatchObject({
    about: {
      name: "Photos",
      updates: "auto",
      jobs: [{ name: "Clean up", service: "clean", schedule: "0 4 * * *" }],
    },
    problems: [],
    needs: ["/mnt/tank"],
    addresses: [{ host: "photos.example.com", path: "/" }],
    secretOwners: { "push.json": { user: 1000, group: 1000 } },
  });
  expect(plan("traefik").ports).toEqual([
    { from: 80, to: 80, protocol: "tcp" },
    { from: 443, to: 443, protocol: "tcp" },
  ]);
});

test("the list in machine.toml counts", () => {
  expect(plan("watcher").problems).toEqual([]);
  const files = filesIn(repo, "home/watcher");
  const { problems } = planApp({ app: "watcher", machine: "home", files });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toStartWith(
    "compose.yaml, line 5: Whoever controls Docker controls the machine.",
  );
});

test("problems are errors only", () => {
  const settings = repo.get("home/photos/app.toml")!;
  expect(
    plan("photos", { "app.toml": `update = "auto"\n${settings}` }).problems,
  ).toHaveLength(1);
  // Nothing uses the old value, which is only a warning.
  const compose = repo
    .get("home/photos/compose.yaml")!
    .replaceAll("${DB_PASSWORD}", "x");
  expect(plan("photos", { "compose.yaml": compose }).problems).toEqual([]);
});

test("a machine refuses an app that takes what another one has", () => {
  const app = (service: string, host: string) =>
    new Map([
      [
        "compose.yaml",
        `services:
  ${service}:
    image: example/app:1.2.3
    ports: ["8080:80"]
    networks: [proxy]
networks: { proxy: { external: true } }
`,
      ],
      ["app.toml", "ports = []"],
      [
        "traefik.yaml",
        `http:
  routers: { ${host.split(".")[0]}: { rule: "Host(\`${host}\`)", service: ${service} } }
  services: { ${service}: { loadBalancer: { servers: [{ url: "http://${service}:80" }] } } }
`,
      ],
    ]);
  const files = app("snakeden", "den.example.com");
  const others = new Map([["snakeden", app("snakeden", "den.example.com")]]);
  const input = { app: "evil", machine: "home", files };
  expect(planApp(input).problems).toEqual([]);
  const { problems } = planApp({ ...input, others });
  for (const words of [
    ...["already has the address den.example.com", 'also has "snakeden" in'],
    ...["already uses the port 8080/tcp", "under http.routers"],
  ]) {
    expect(problems.join()).toContain(words);
  }
  // What is wrong between others isn't about this app.
  const twice = new Map([
    ["one", app("a", "a.example.com")],
    ["two", app("a", "a.example.com")],
  ]);
  const quiet = new Map([
    ["compose.yaml", "services: { web: { image: example/app:1.2.3 } }"],
  ]);
  expect(planApp({ ...input, files: quiet, others: twice }).problems).toEqual(
    [],
  );
});

test("a machine takes no den that its Traefik can't reach", () => {
  const files = new Map([
    [
      "compose.yaml",
      `services:
  snakeden: { image: "example/snakeden:1.0.0", networks: [den] }
networks: { den: { external: true } }
`,
    ],
  ]);
  const problemsNextTo = (networks: string) =>
    planApp({
      ...{ app: "snakeden", machine: "home", files },
      others: new Map([
        [
          "traefik",
          new Map([
            [
              "compose.yaml",
              `services:
  traefik: { image: "traefik:v3.8.3", networks: ${networks} }
networks: { proxy: { external: true }, den: { external: true } }
`,
            ],
          ]),
        ],
      ]),
    }).problems;
  expect(problemsNextTo("[proxy]")).toEqual([
    expect.stringContaining("Traefik isn't in the network den, so nobody"),
  ]);
  expect(
    problemsNextTo("{ proxy: {}, den: { ipv4_address: 172.30.254.2 } }"),
  ).toEqual([]);
});

test("a mistake says when something else may be its cause", () => {
  const login = `http:
  middlewares: { login: { forwardAuth: { address: "http://login" } } }
`;
  const web = (middleware: string) => `http:
  routers:
    wiki:
      rule: Host(\`wiki.example.com\`)
      service: wiki
      middlewares: [${middleware}]
  services: { wiki: { loadBalancer: { servers: [{ url: "http://web:80" }] } } }
`;
  const compose = `services:
  web: { image: "wiki:1.0.0", restart: always, networks: [proxy] }
networks: { proxy: { external: true } }
`;
  const causes = (traefik: string) =>
    planApp({
      ...{ app: "wiki", machine: "home" },
      files: new Map([
        ["compose.yaml", compose],
        ["traefik.yaml", web("login@file")],
      ]),
      others: new Map([
        [
          "login",
          new Map([
            ["compose.yaml", compose],
            ["traefik.yaml", traefik],
          ]),
        ],
      ]),
    }).mistakes.flatMap(({ text, cause }) =>
      text.includes("middleware") ? [cause] : [],
    );
  expect(causes(login)).toEqual([]);
  expect(causes("http: {}\n")).toEqual([undefined]);
  expect(causes("http: [\n")).toEqual(["other-file"]);
});
