import { expect, test } from "bun:test";
import { catalog } from "./catalog.ts";
import { readOwnFile } from "./own-file.ts";
import { planInstall, siteOf, type Surroundings } from "./plan.ts";
import { folderFor, type InstallRequest } from "./shared.ts";

const key = `age1${"q".repeat(58)}`;
const wiki = {
  "home/wiki/compose.yaml": `services:
  web:
    image: wiki:1.0.0
    ports: ["8080:80"]
    networks: [proxy]
networks: { proxy: { external: true } }
`,
  "home/wiki/app.toml": 'ports = ["80/tcp"]\n',
  "home/wiki/traefik.yaml": `http:
  routers:
    wiki:
      rule: Host(\`wiki.example.com\`)
      entryPoints: [websecure]
      middlewares: [login]
      service: wiki
      tls: { certResolver: dns }
  services:
    wiki: { loadBalancer: { servers: [{ url: "http://web" }] } }
  middlewares:
    login: { basicAuth: { users: [a] } }
`,
};
const traefik = {
  "home/traefik/compose.yaml": `services:
  traefik:
    image: traefik:v3.8.3
    networks: [proxy]
networks: { proxy: { external: true } }
`,
  "home/traefik/traefik.yaml": `http:
  routers:
    dashboard:
      rule: Host(\`traefik.example.com\`)
      entryPoints: [websecure]
      middlewares: [login]
      service: api@internal
      tls: { certResolver: dns }
`,
};
const surroundings = (
  files: Record<string, string> = {},
  more: Partial<Surroundings> = {},
): Surroundings => ({
  machine: { id: "home", name: "Home server" },
  repo: new Map(
    Object.entries({
      ".sops.yaml": `creation_rules:\n  - path_regex: ^home/\n    age: ${key}\n`,
      "home/machine.toml": 'pools = ["tank"]\n',
      ...files,
    }),
  ),
  ...{ pools: ["tank"], others: [], isKeyMissing: false },
  dens: { role: "main" },
  ...more,
});

const request = (more: Partial<InstallRequest> = {}): InstallRequest => ({
  ...{ machine: "home", template: "navidrome", name: "Navidrome" },
  ...{ address: "music.example.com", answers: { music: "/mnt/tank/music" } },
  ...{ updatesItself: false, access: "everyone" },
  ...more,
});
const navidrome = catalog.find(({ id }) => id === "navidrome")!;

const plan = (more: Partial<InstallRequest>, around = surroundings()) =>
  planInstall(navidrome, request(more), around);
function accept(...options: Parameters<typeof plan>) {
  const planned = plan(...options);
  if ("mistakes" in planned) throw new Error(JSON.stringify(planned.mistakes));
  return planned;
}
function refuse(...options: Parameters<typeof plan>) {
  const planned = plan(...options);
  if (!("mistakes" in planned)) throw new Error("It was accepted.");
  return planned.mistakes.map(({ field, text }) => `${field}: ${text}`);
}

async function planOwn(
  compose: string,
  more: Partial<InstallRequest> = {},
  around = surroundings(wiki),
) {
  const read = await readOwnFile(compose, {
    ...{ env: more.env ?? "", pools: ["tank"] },
    describe: async (image) => ({ image, volumes: [], ports: [] }),
  });
  if ("mistakes" in read) throw new Error(JSON.stringify(read.mistakes));
  const { template: _, ...rest } = request({ name: "Own", ...more });
  return planInstall(read.template, rest, around, read);
}

test("a new app gets an address in the way of its neighbours", () => {
  const { plan, files } = accept({}, surroundings({ ...wiki, ...traefik }));
  expect(files.get("traefik.yaml")).toBe(`http:
  routers:
    navidrome:
      rule: Host(\`music.example.com\`)
      entryPoints:
        - websecure
      service: navidrome
      tls:
        certResolver: dns
  services:
    navidrome:
      loadBalancer:
        servers:
          - url: http://navidrome:4533
`);
  expect(files.get("app.toml")).toBe(
    'updates = "ask"\nneeds = ["/mnt/tank"]\n',
  );
  expect(plan).toMatchObject({
    ...{ appId: "home/navidrome", url: "https://music.example.com" },
    folders: ["/mnt/tank/music"],
  });
  // Everything else on the machine is behind a login, and this isn't.
  expect(plan.warnings).toEqual([expect.stringContaining("use login of")]);
});

test("the site says what is there already", () => {
  expect(
    siteOf(surroundings({ ...wiki, ...traefik }, { others: ["old"] })),
  ).toEqual({
    taken: ["old", "wiki", "traefik"],
    hosts: ["traefik.example.com", "wiki.example.com"],
    ...{ domain: "example.com", pools: ["tank"], reach: "unknown" },
  });
  expect(siteOf(surroundings()).warning).toContain("has no Traefik yet");
  const empty = surroundings();
  expect(siteOf({ ...empty, repo: new Map() }).problem).toContain(
    "Add an empty file home/machine.toml",
  );
  expect(
    siteOf({ ...empty, repo: new Map(), isKeyMissing: true }).problem,
  ).toContain("save its key in Git, which adds the folder too");
});

test("nothing that somebody types leads out of the folder of the app", () => {
  for (const name of ["../../etc", "a/b", ".sops.yaml", "home/wiki", "Ä b!"]) {
    const { files, plan } = accept({ name });
    expect(plan.appId).toMatch(/^home\/[a-z0-9]+(-[a-z0-9]+)*$/);
    for (const { path } of plan.files) {
      expect(path).toStartWith(`${plan.appId}/`);
    }
    expect([...files.keys()]).toEqual([
      "compose.yaml",
      "app.toml",
      "traefik.yaml",
    ]);
  }
  expect(refuse({ name: "…/.." })).toEqual([
    "name: Give the app a name with letters or digits.",
  ]);
  expect(folderFor("Über  Ålesund & Co.")).toBe("uber-alesund-co");
  expect(folderFor(`${"a".repeat(39)} b`)).toBe("a".repeat(39));
});

test("no app gets the login of SnakeDen through its address", () => {
  const home = {
    ...{ url: "https://home.den.example.com", appId: "home/home-den" },
    ...{ machineId: "home", connected: true, machines: [] },
  };
  const below = { address: "photos.den.example.com" };
  const dens = { role: "main" as const, home };
  expect(refuse(below, surroundings({}, { dens }))).toEqual([
    expect.stringContaining("address: photos.den.example.com is below den."),
  ]);
  accept(below, surroundings());
});

test("answers stay values, whatever is in them", () => {
  const { files } = accept({
    name: 'My "music"\\ ${X} {{ env "HOME" }}',
    answers: { music: "/mnt/tank/a, b & 'c' #d" },
  });
  expect(files.get("compose.yaml")).toContain(
    "/mnt/tank/a, b & 'c' #d:/music:ro",
  );
  expect(files.get("app.toml")).toContain(
    'name = "My \\"music\\"\\\\ ${X} {{ env \\"HOME\\" }}"',
  );
});

test("what doesn't fit is said at its field", () => {
  expect(refuse({ name: "Wiki" }, surroundings(wiki))).toEqual([
    "name: Home server already has an app with this name.",
  ]);
  expect(refuse({ address: "WIKI.example.com" }, surroundings(wiki))).toEqual([
    "address: Another app already has this address.",
  ]);
  for (const address of ["", "films", "a b.c", "x.com/`) || Host(`y.com"]) {
    expect(refuse({ address })[0]).toStartWith("address: Write an address");
  }
  for (const [music, reason] of [
    ["films", "Write a folder on a pool"],
    ["/etc", "Write a folder on a pool"],
    ["/mnt/tank", "Choose a folder in it"],
    ["/mnt/other/films", "This machine has no pool other"],
    ["/mnt/tank/../../etc", "without dots"],
    ["/mnt/tank/a:b", "without a colon"],
    ["/mnt/tank/$HOME", "without a colon"],
  ] as const) {
    expect(refuse({ answers: { music } })[0]).toContain(reason);
  }
});

test("a service gets another name when a neighbour has it already", async () => {
  const planned = await planOwn(
    `services:
  web:
    image: own:1.0.0
    restart: always
  worker:
    image: own:1.0.0
    restart: always
    depends_on: [web]
    links: [web, "web:page", worker]
`,
    { opens: { service: "web", port: 80 } },
  );
  if ("mistakes" in planned) throw new Error(JSON.stringify(planned));
  const text = planned.files.get("compose.yaml")!;
  expect(text).toContain(`  own:
    image: own:1.0.0`);
  // Its other services still find it by the old name.
  expect(text).toContain(`      default:
        aliases:
          - web`);
  expect(text).toContain("depends_on: [own]");
  expect(text).toContain(
    'links: ["own:web", "own:page", worker]'.replaceAll('"', ""),
  );
  expect(planned.files.get("traefik.yaml")).toContain("http://own:80");
  expect(planned.plan.changes.at(-1)!.what).toBe(
    "The service web is called own.",
  );
});

test("the checks of the config repo have the last word", async () => {
  const opens = { service: "web", port: 80 };
  const file = (lines: string) =>
    `services:\n  web:\n    image: own:1.0.0\n    ${lines}\n`;
  for (const [text, reason] of [
    ['ports: ["8080:81"]', "wiki already uses the port 8080/tcp"],
    ["privileged: true", 'add "own" to system_access'],
    [
      'volumes: ["/var/run/docker.sock:/var/run/docker.sock"]',
      'add "own" to docker_socket',
    ],
    ['volumes: ["/var/lib/snakeden:/x"]', "belongs to SnakeDen"],
    ["profiles: [debug]", "would never start"],
  ] as const) {
    const planned = await planOwn(file(text), { opens });
    if (!("mistakes" in planned)) throw new Error(`${text} was accepted.`);
    const all = planned.mistakes.map((one) => one.text).join(" ");
    expect(all).toContain(reason);
    expect(planned.mistakes.every(({ field }) => field === "app")).toBeTrue();
  }
});

test("ports that stay open are in app.toml, by the port in the container", async () => {
  const planned = await planOwn(
    `services:
  web:
    image: own:1.0.0
    ports: ["8443:80", "5353:53/udp", "127.0.0.1:9000:9000"]
`,
    { opens: { service: "web", port: 80 } },
  );
  if ("mistakes" in planned) throw new Error(JSON.stringify(planned));
  expect(planned.files.get("app.toml")).toContain('ports = ["53/udp"]');
  expect(planned.plan.ports).toEqual(["5353/udp"]);
});

test("the name that somebody gives counts more than a label", async () => {
  const planned = await planOwn(
    `services:
  bot:
    image: own:1.0.0
    labels: { homepage.name: Another }
`,
    { name: "My bot", address: undefined },
  );
  if ("mistakes" in planned) throw new Error(JSON.stringify(planned));
  expect(planned.files.get("app.toml")).toContain('name = "My bot"');
});

test("without anything to open there is no address", async () => {
  const planned = await planOwn("services:\n  bot:\n    image: own:1.0.0\n", {
    address: undefined,
  });
  if ("mistakes" in planned) throw new Error(JSON.stringify(planned));
  expect(planned.plan.url).toBeUndefined();
  expect([...planned.files.keys()]).toEqual(["compose.yaml", "app.toml"]);
});

test("the same answers make the same plan, and others another", () => {
  const { id } = accept({}).plan;
  expect(accept({}).plan.id).toBe(id);
  expect(accept({ updatesItself: true }).plan.id).not.toBe(id);
  expect(accept({}, surroundings(wiki)).plan.id).not.toBe(id);
});

test("no password gets into Git, wherever it is", async () => {
  const more = {
    ...{ address: undefined, env: "DB_PASSWORD=hunter2/xyz" },
    answers: { file_1: "a: 1" },
  };
  const file = (lines: string) => `services:
  bot:
    image: own:1.0.0
    volumes: ["./app.yml:/app.yml"]
    environment: { A: "\${DB_PASSWORD}" }
    ${lines}
`;
  const fine = await planOwn(file("command: run hunter2/xyz"), more);
  if ("mistakes" in fine) throw new Error(JSON.stringify(fine));
  const texts = JSON.stringify([...fine.files, fine.plan]);
  expect(texts).not.toContain("hunter2");

  // What nobody can replace is refused, with its place.
  const refused = async (lines: string, answers = more.answers) => {
    const planned = await planOwn(file(lines), { ...more, answers });
    if (!("mistakes" in planned)) throw new Error(`${lines} was accepted.`);
    return planned.mistakes[0]!.text;
  };
  expect(await refused("# It was hunter2/xyz once")).toContain(
    "The value of DB_PASSWORD is also in line",
  );
  expect(await refused("# hunter2%2Fxyz")).toContain("DB_PASSWORD is also");
  expect(await refused("container_name: hunter2/xyz")).toContain(
    "DB_PASSWORD is also",
  );
  expect(await refused("", { file_1: "a: 1\nb: hunter2/xyz" })).toContain(
    "line 2 of app.yml",
  );
});

test("a password that somebody types isn't in another answer", async () => {
  const text = `services:
  bot:
    image: own:1.0.0
    environment: { API_TOKEN: "\${API_TOKEN}", NOTE: "\${NOTE}" }
`;
  const answers = { API_TOKEN: "correct horse", NOTE: "it's correct horse" };
  const more = { address: undefined, answers };
  const planned = await planOwn(text, more);
  if (!("mistakes" in planned)) throw new Error("It was accepted.");
  expect(planned.mistakes[0]!.text).toContain("API_TOKEN is also in line");

  // Without a password, there is nothing to keep.
  const empty = await planOwn(text, { ...more, answers: { NOTE: "x" } });
  if ("mistakes" in empty) throw new Error(JSON.stringify(empty));
  expect(empty.secrets).toEqual([]);
  expect(empty.files.get("compose.yaml")).toContain('API_TOKEN: ""');
});

test("an example fits the question", () => {
  expect(refuse({ answers: { music: "x" } })[0]).toEndWith(
    "such as /mnt/tank/music.",
  );
});

const authelia = {
  "home/authelia/compose.yaml": `services:
  authelia:
    image: authelia/authelia:4.39.28
    networks: [proxy]
    labels: { homepage.name: Authelia }
networks: { proxy: { external: true } }
`,
  "home/authelia/app.toml": 'provides = "login"\nmiddleware = "authelia"\n',
  "home/authelia/traefik.yaml": `http:
  routers:
    authelia:
      rule: Host(\`auth.example.com\`)
      service: authelia
  services:
    authelia: { loadBalancer: { servers: [{ url: "http://authelia:9091" }] } }
  middlewares:
    authelia: { forwardAuth: { address: "http://authelia:9091/" } }
`,
};

test("a person chooses who can open the new app", () => {
  const around = surroundings(authelia);
  expect(siteOf(around).login).toEqual({
    ...{ name: "Authelia", domain: "example.com" },
  });
  const traefikOf = (access: InstallRequest["access"]) => {
    const { plan, files } = accept({ access }, around);
    expect(plan.access).toBe(access);
    return files.get("traefik.yaml");
  };
  expect(traefikOf("login")).toContain("middlewares: [authelia]");
  expect(traefikOf("tailscale")).toContain("- 100.64.0.0/10");
  expect(traefikOf("everyone")).not.toContain("middlewares");

  // Nobody opens an app to the internet without having said so.
  const chooses = ["access: Choose who can open it."];
  expect(refuse({ access: undefined }, around)).toEqual(chooses);
  const closed = surroundings({
    ...traefik,
    "home/traefik/app.toml": "ports = []\n",
  });
  expect(siteOf(closed).reach).toBe("tailscale");
  expect(accept({ access: undefined }, closed).plan.access).toBe("everyone");

  expect(
    refuse({ access: "login", address: "music.example.org" }, around),
  ).toEqual([
    "access: Authelia can only ask for a login at addresses that end with example.com.",
  ]);
  expect(refuse({ access: "login" })).toEqual([
    "access: No app on Home server can ask for a login. Install Authelia first.",
  ]);
});

test("Authelia needs a name in front of the domain", () => {
  const template = catalog.find(({ id }) => id === "authelia")!;
  const answers = { user: "sam", email: "a@example.com", password: "long one" };
  const planned = planInstall(
    template,
    request({
      ...{ template: "authelia", name: "Authelia", address: "example.com" },
      answers,
    }),
    surroundings(),
  );
  expect(planned).toEqual({
    mistakes: [
      {
        field: "address",
        text: "Authelia needs a name in front of your domain, such as authelia.example.com.",
      },
    ],
  });
});

test("a machine says how far it is open, and only an address at home is proposed", () => {
  const siteAt = (address: string) =>
    siteOf(
      surroundings({
        "home/machine.toml": `[network]
address = "${address}/24"
gateway = "${address.replace(/\d+$/, "1")}"
dns = []
`,
      }),
    );
  expect(siteAt("10.20.30.40")).toMatchObject({
    ...{ lan: "10.20.30.40", reach: "unknown" },
  });
  const rented = siteAt("203.0.113.5");
  expect(rented.reach).toBe("internet");
  expect(rented.lan).toBeUndefined();
});

test("a login can't count for a domain where everybody gets a name", () => {
  const template = catalog.find(({ id }) => id === "authelia")!;
  const planAt = (address: string) =>
    planInstall(
      template,
      request({
        ...{ template: "authelia", name: "Authelia", address },
        answers: { user: "sam", email: "a@example.com", password: "long one" },
      }),
      surroundings(),
    );
  for (const address of ["films.duckdns.org", "films.co.uk", "example.com"]) {
    expect(planAt(address)).toEqual({
      mistakes: [
        {
          field: "address",
          text: `Authelia needs a name in front of your domain, such as authelia.${address}.`,
        },
      ],
    });
  }
  for (const address of ["auth.films.duckdns.org", "auth.home.example"]) {
    expect(planAt(address)).toHaveProperty("plan");
  }
});
