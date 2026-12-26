import { expect, test } from "bun:test";
import { checkRepo, readRepo } from "./check-repo.ts";
import {
  cloudKey,
  encryptedValues,
  goodRepo,
  homeKey,
  repoWith,
} from "./test-repo.ts";

const problemsWith = (changes: Record<string, string | undefined>) =>
  checkRepo(repoWith(changes)).map(
    ({ file, line, text }) => `${file}${line ? `:${line}` : ""} ${text}`,
  );

const app = (service: string) => `services:
  web:
    image: example/web:1.0.0
    ${service}
networks:
  proxy:
    external: true
`;

test("a good repo has no problems", () => {
  expect(checkRepo(goodRepo())).toEqual([]);
});

test("the machines and apps are found by their files", () => {
  const { machines, problems } = readRepo(goodRepo());
  expect(problems).toEqual([]);
  expect(
    machines.map(({ id, apps }) => [id, apps.map((one) => one.id)]),
  ).toEqual([
    ["cloud", ["notes"]],
    ["home", ["photos", "traefik", "watcher"]],
  ]);
});

test("a repo without machines says what to do", () => {
  const [problem] = checkRepo(new Map([["README.md", ""]]));
  expect(problem?.text).toStartWith("No machine is here yet.");
});

test("folders that wouldn't count are reported", () => {
  expect(problemsWith({ "cloud/machine.toml": undefined })[0]).toStartWith(
    "cloud This folder has apps, but no machine.toml.",
  );
  expect(problemsWith({ "home/new/compose.yml": app("") })).toEqual([
    "home/new Rename compose.yml to compose.yaml. SnakeDen looks for that name only.",
  ]);
  expect(problemsWith({ "home/new/app.toml": "" })[0]).toContain(
    "home/new This folder has no compose.yaml",
  );
  expect(problemsWith({ "home/New_App/compose.yaml": app("") })[0]).toContain(
    '"New_App" can\'t be the name of an app',
  );
});

test("two apps can't have the same port of a machine", () => {
  const files = {
    "home/other/compose.yaml": app('ports: ["8443:443"]'),
    "home/other/app.toml": 'ports = ["443/tcp"]',
  };
  expect(problemsWith(files)).toEqual([]);
  files["home/other/compose.yaml"] = app('ports: ["192.0.2.1:443:443"]');
  expect(problemsWith(files)).toEqual([
    "home/traefik/compose.yaml:6 The app other already uses the port 443/tcp of the machine. Give one of them another.",
  ]);
  expect(
    problemsWith({
      "home/machine.toml":
        'ports = ["80/tcp"]\npools = ["tank"]\ndocker_socket = ["watcher"]',
    })[0],
  ).toContain("machine.toml lists the port 80/tcp for the machine itself");
});

test("two apps can't have the same name in the shared network", () => {
  const two = {
    "home/one/compose.yaml": app("networks: [proxy]"),
    "home/two/compose.yaml": app("networks: { proxy: { aliases: [two] } }"),
  };
  expect(problemsWith(two)).toHaveLength(1);
  expect(problemsWith(two)[0]).toContain(
    'home/two/compose.yaml:2 The app one also has "web" in the network proxy',
  );
  const apart = { ...two, "home/two/compose.yaml": app("") };
  expect(problemsWith(apart)).toEqual([]);
  const named = {
    "home/one/compose.yaml": app("container_name: x"),
    "home/two/compose.yaml": app("container_name: x"),
  };
  expect(problemsWith(named)[0]).toContain("Remove container_name");
});

test("Traefik is with the den, and knows only one app by its name", () => {
  const both =
    "networks: { proxy: { external: true }, den: { external: true } }\n";
  const den = `services:
  snakeden: { image: "ghcr.io/example/snakeden:1.0.0", networks: [den] }
${both}`;
  const files = { "home/snakeden/compose.yaml": den };
  expect(problemsWith(files)).toEqual([
    expect.stringContaining("Traefik isn't in the network den, so nobody"),
  ]);
  const traefik = goodRepo()
    .get("home/traefik/compose.yaml")!
    .replace("172.30.255.2\n", "$&      den: { ipv4_address: 172.30.254.2 }\n")
    .replace(/$/, "  den: { external: true }\n");
  const right = { ...files, "home/traefik/compose.yaml": traefik };
  expect(problemsWith(right)).toEqual([]);
  // Traefik would send some of the passwords there.
  expect(
    problemsWith({
      ...right,
      "home/wiki/compose.yaml": app(
        "networks: { proxy: { aliases: [snakeden] } }",
      ),
    }),
  ).toEqual([
    expect.stringContaining('The app snakeden also has "snakeden" in the net'),
  ]);
});

const route = (name: string, host: string, more = "") => `http:
  routers:
    ${name}:
      rule: Host(\`${host}\`)
      service: ${name}
      ${more}
  services:
    ${name}:
      loadBalancer: { servers: [{ url: "http://192.0.2.1" }] }
`;

test("Traefik reads the files of all apps as one", () => {
  const withRoute = (text: string) =>
    problemsWith({
      "home/other/compose.yaml": app(""),
      "home/other/traefik.yaml": text,
    });
  expect(withRoute(route("other", "other.example.com"))).toEqual([]);
  expect(withRoute(route("other", "Photos.example.com"))).toEqual([
    "home/photos/traefik.yaml:4 The app other already has the address photos.example.com. Give one of them another.",
  ]);
  const sameName = withRoute(route("photos", "other.example.com"));
  expect(sameName).toHaveLength(2);
  expect(sameName[0]).toContain('also has "photos" under http.routers');
  expect(
    withRoute(route("other", "o.example.com", "middlewares: [login]"))[0],
  ).toContain("uses the middleware login, which no app on this machine has");
  expect(
    withRoute(
      route("other", "o.example.com", "middlewares: [safe-headers@file]"),
    ),
  ).toEqual([]);
});

test("the same address on another machine is fine", () => {
  expect(
    problemsWith({
      "cloud/photos/compose.yaml": app(""),
      "cloud/photos/traefik.yaml": route("photos", "photos.example.com"),
    }),
  ).toEqual([]);
});

test("secrets for the wrong machine are found", () => {
  expect(
    problemsWith({
      "cloud/notes/secrets.env": encryptedValues(["KEY"], homeKey),
    }),
  ).toEqual([
    "cloud/notes/secrets.env This file is encrypted for other keys than .sops.yaml names for this machine. On a computer that can open it, run: sops updatekeys cloud/notes/secrets.env",
  ]);
});

test(".sops.yaml has a key for every machine", () => {
  const rules = (home: string, cloud: string) => ({
    ".sops.yaml": `creation_rules:
  - path_regex: ^home/
    age: ${home}
  - path_regex: ^cloud/
    age: ${cloud}
`,
  });
  expect(problemsWith(rules(homeKey, homeKey)).join()).toContain(
    "cloud and home have the same key",
  );
  expect(problemsWith(rules(homeKey, "age1todo")).join()).toContain(
    ".sops.yaml:5 The key here isn't a public key of age",
  );
  expect(
    problemsWith({
      ".sops.yaml": `creation_rules:\n  - path_regex: ^home/\n    age: ${homeKey}\n`,
    }).join(),
  ).toContain("No rule here is for the secrets of cloud");
  expect(problemsWith({ ".sops.yaml": undefined })).toEqual([
    ".sops.yaml This file is missing. SOPS needs it to know which key encrypts which secrets.",
  ]);
  const hybrid = `age1pq${"k".repeat(1953)}`;
  const unsupported = problemsWith(rules(homeKey, hybrid)).join();
  expect(unsupported).toContain("cloud needs a 62-character age public key");
  expect(unsupported).not.toContain(hybrid);
  expect(
    problemsWith(rules(homeKey, `${cloudKey},${hybrid}`)).join(),
  ).not.toContain("cloud needs a 62-character age public key");
  expect(cloudKey).not.toBe(homeKey);
});

test("the machine has its own secrets", () => {
  const machine = `docker_socket = ["watcher"]
pools = ["tank"]
[[group]]
name = "family"
gid = 1000
[[user]]
name = "sam"
uid = 1000
groups = ["family"]
[[registry]]
host = "ghcr.io"
user = "octocat"
[[share]]
name = "Photos"
path = "/mnt/tank/photos"
users = ["sam"]
`;
  expect(problemsWith({ "home/machine.toml": machine })[0]).toStartWith(
    "home/secrets.env This file is missing. machine.toml needs these in it: REGISTRY_PASSWORD_GHCR_IO (the password or token of octocat for ghcr.io), SHARE_PASSWORD_SAM (the password that sam opens shares with).",
  );
  const secrets = (names: string[]) =>
    problemsWith({
      "home/machine.toml": machine,
      "home/secrets.env": encryptedValues(names),
    });
  expect(secrets(["SHARE_PASSWORD_SAM", "REGISTRY_PASSWORD_GHCR_IO"])).toEqual(
    [],
  );
  expect(secrets(["REGISTRY_PASSWORD_GHCR_IO"])).toEqual([
    "home/secrets.env SHARE_PASSWORD_SAM is missing, the password that sam opens shares with. Add it with: sops home/secrets.env",
  ]);
});

test("the example of a machine has no values", () => {
  expect(problemsWith({ "home/secrets.env.example": "KEY=hello" })).toEqual([
    "home/secrets.env.example This file isn't encrypted and only lists names. Remove the value of KEY.",
  ]);
});

test("an app on the allow list has to exist", () => {
  expect(
    problemsWith({
      "home/machine.toml": 'docker_socket = ["watcher", "gone"]\npools = []',
    }),
  ).toEqual([
    "home/machine.toml docker_socket names gone, but there is no such app yet. Remove it if none is coming.",
  ]);
});

test("only one app provides the login and the names", () => {
  const login = {
    "app.toml": 'provides = "login"\nmiddleware = "door"\n',
    "traefik.yaml": `http:
  middlewares:
    door: { forwardAuth: { address: "http://photos:3000/" } }
`,
  };
  const of = (app: string) =>
    Object.fromEntries(
      Object.entries(login).map(([name, text]) => [
        `home/${app}/${name}`,
        text,
      ]),
    );
  const others = (all: string[]) =>
    all.filter((text) => /middleware|provides|dns/.test(text));
  expect(others(problemsWith(of("watcher")))).toEqual([]);
  expect(
    others(
      problemsWith({
        ...of("watcher"),
        "home/watcher/traefik.yaml": undefined,
      }),
    ),
  ).toEqual([
    "home/watcher/app.toml middleware names door, but traefik.yaml of this app has none with that name. Add it under http.middlewares.",
  ]);

  const machine = (dns: string) => `
docker_socket = ["watcher"]
pools = ["tank"]
[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = ["${dns}"]
`;
  const dns = 'provides = "dns"\n';
  const withDns = (server: string) => ({
    "home/machine.toml": machine(server),
    "home/watcher/app.toml": dns,
  });
  expect(problemsWith(withDns("192.0.2.1"))).toEqual([]);
  expect(problemsWith(withDns("192.0.2.10"))[0]).toStartWith(
    "home/machine.toml This machine would ask its own watcher for names",
  );
  const twice = {
    ...withDns("192.0.2.1"),
    "home/traefik/app.toml": `ports = ["80/tcp", "443/tcp"]\n${dns}`,
  };
  expect(problemsWith(twice)).toEqual([
    'home/watcher/app.toml traefik provides "dns" on this machine already. Only one app can.',
  ]);
});
