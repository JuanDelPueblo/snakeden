import { expect, test } from "bun:test";
import { checkApp, type Surroundings } from "./check-app.ts";
import { digest, encryptedFile, encryptedValues, keyOf } from "./test-repo.ts";

type Changes = Record<string, string>;

const compose = (service: string, rest = "") =>
  `services:\n  app:\n    image: example/app:1.2.3\n${indent(service, 4)}\n${rest}`;
const indent = (text: string, by: number) =>
  text.replace(/^(?=.)/gm, " ".repeat(by));

/** The problems of an app with these files, each as "file:line level: text". */
function problemsOf(files: Changes, surroundings?: Surroundings): string[] {
  return checkApp("home/app", new Map(Object.entries(files)), surroundings).map(
    ({ file, line, text, level }) =>
      `${file.replace("home/app/", "")}${line ? `:${line}` : ""} ${level === "warning" ? "(warning) " : ""}${text}`,
  );
}
const inCompose = (service: string, rest?: string, files: Changes = {}) =>
  problemsOf({ "compose.yaml": compose(service, rest), ...files });

test("a small app is fine", () => {
  expect(inCompose("")).toEqual([]);
});

test("an app needs a Compose file with services", () => {
  expect(problemsOf({})).toEqual([
    "compose.yaml This file is missing. Every app needs one.",
  ]);
  expect(problemsOf({ "compose.yaml": "services:\n" })).toEqual([
    'compose.yaml The file needs "services:" with at least one service.',
  ]);
  expect(problemsOf({ "compose.yaml": "services:\n  app:\n" })).toEqual([
    "compose.yaml:2 The service app is empty. Give it an image.",
  ]);
  const [broken] = problemsOf({ "compose.yaml": "a: b: c" });
  expect(broken).toStartWith("compose.yaml:1 The file isn't valid YAML.");
});

test("the project has the name of the folder", () => {
  const file = (name: string) => ({
    "compose.yaml": `name: ${name}\n${compose("")}`,
  });
  expect(problemsOf(file("app"))).toEqual([]);
  expect(problemsOf(file("other"))).toEqual([
    'compose.yaml:1 The name in this file is "other", but the app is called "app" like its folder. Remove the line.',
  ]);
});

test("the machine builds nothing", () => {
  const [problem] = inCompose("build: .");
  expect(problem).toContain("compose.yaml:4 The service app builds its image");
});

test("what the checks can't see is refused", () => {
  expect(inCompose("extends: { file: other.yaml, service: a }")[0]).toContain(
    '"extends"',
  );
  expect(inCompose("", "include: [other.yaml]")[0]).toContain('"include"');
});

test("Docker manages no volumes", () => {
  const named = inCompose("volumes: [data:/data]", "volumes:\n  data:\n");
  expect(named).toHaveLength(2);
  expect(named[0]).toStartWith("compose.yaml:5 Volumes that Docker manages");
  expect(named[1]).toStartWith(
    "compose.yaml:4 The folder /data would be in a volume that Docker manages",
  );
  expect(inCompose("volumes: [/data]")).toHaveLength(1);
  expect(
    inCompose("volumes:\n  - { type: volume, target: /data }"),
  ).toHaveLength(1);
  expect(inCompose("volumes:\n  - { type: tmpfs, target: /tmp }")).toEqual([]);
});

test.each([
  ["example/app", "has no version"],
  ["example/app:latest", 'The version "latest"'],
  ["example/app:release", 'The version "release"'],
  ["example/app:3", 'The version "3"'],
  ["example/app:17-alpine", 'The version "17-alpine"'],
  ["localhost:5000/app", "has no version"],
  ["example/app:${VERSION}", "has a variable in it"],
  ["example/app:1.2.3@sha256:abc", "isn't complete"],
])("the image %s isn't exact", (image, problem) => {
  const [found] = problemsOf({
    "compose.yaml": `services:\n  app:\n    image: ${image}\n`,
  });
  expect(found).toStartWith("compose.yaml:3 ");
  expect(found).toContain(problem);
});

test.each([
  "example/app:1.2",
  "example/app:v1.2.3-alpine",
  "example/app:2026.12.20-abc",
  "example/app:20261220",
  "ghcr.io/example/app:0123456789abcdef0123456789abcdef01234567",
  `example/app@${digest}`,
  `example/app:latest@${digest}`,
])("the image %s is exact", (image) => {
  expect(
    problemsOf({ "compose.yaml": `services:\n  app:\n    image: ${image}\n` }),
  ).toEqual([]);
});

test("Docker's socket is only for apps that machine.toml lists", () => {
  for (const folder of [
    "/var/run/docker.sock",
    "/run/docker.sock",
    "/run/containerd/containerd.sock",
  ]) {
    const files = {
      "compose.yaml": compose(`volumes: ["${folder}:/x:ro"]`),
    };
    for (const rights of [{}, { mayUseSystem: true }]) {
      expect(problemsOf(files, rights)[0]).toContain(
        'add "app" to docker_socket in machine.toml',
      );
    }
    expect(problemsOf(files, { mayUseDocker: true })).toEqual([]);
  }
  expect(inCompose("use_api_socket: true")).toHaveLength(1);
});

test("folders of the system are only for apps that machine.toml lists", () => {
  const mount = (folder: string) => ({
    "compose.yaml": compose(`volumes: ["${folder}:/x:ro"]`),
  });
  for (const folder of [
    ...["/", "/etc", "/etc/shadow", "/root/.ssh", "/run", "/var/run/"],
    ...["/var", "/var/lib/", "/var/lib/docker/volumes", "/run/dbus"],
    ...["/proc/1/root/etc", "/sys/fs/cgroup", "/dev", "/dev/sda", "/boot"],
    ...["/sysroot/ostree", "/ostree/repo"],
  ]) {
    expect(problemsOf(mount(folder))[0], folder).toContain(
      'add "app" to system_access in machine.toml',
    );
    expect(problemsOf(mount(folder), { mayUseSystem: true })).toEqual([]);
  }
  for (const folder of ["/etc/localtime", "/etc/timezone", "/srv/x"]) {
    expect(problemsOf(mount(folder))).toEqual([]);
  }
  // What belongs to other apps is for nobody.
  const other = mount("/var/lib/snakeden/apps/other");
  expect(problemsOf(other, { mayUseSystem: true })).toHaveLength(1);
});

test("an app gets no folder of another app or of the agent", () => {
  for (const folder of [
    "/var/lib/snakeden",
    "/var/lib/snakeden/apps/other",
    "/run/snakeden/agent.sock",
    "/mnt/../var/lib/snakeden",
    "${APP_DATA}/../other",
    "${HOME}/x",
    "$MACHINE/x",
    "/mnt/${TZ}",
    "~/x",
    "../other/x",
  ]) {
    const problems = inCompose(`volumes: ["${folder}:/x:ro"]`);
    expect([folder, problems.length > 0]).toEqual([folder, true]);
  }
  expect(
    inCompose(
      'volumes: ["/var/lib/snakeden/traefik:/x:ro", "$APP_DATA/a:/a", "${APP_CACHE}:/b", "/dev/dri:/dev/dri"]',
    ),
  ).toEqual([]);
  expect(inCompose('volumes: ["/var/lib/snakeden/traefik:/x"]')[0]).toContain(
    ':ro"',
  );
});

test("files next to the Compose file must be in Git", () => {
  const service = "volumes: [./settings.yaml:/s:ro, ./more:/m:ro, ./:/all:ro]";
  expect(
    inCompose(service, "", { "settings.yaml": "", "more/a.txt": "" }),
  ).toEqual([]);
  expect(inCompose(service, "", { "settings.yaml": "" })).toEqual([
    "compose.yaml:4 The folder of the app has no more. Add it to Git, or write ${APP_DATA}/more if the app makes it.",
  ]);
  expect(
    inCompose("configs: [a]", "configs:\n  a:\n    file: ./missing.txt\n"),
  ).toHaveLength(1);
  expect(inCompose("env_file: missing.env")).toHaveLength(1);
});

test("an app can't read an encrypted file directly", () => {
  const files = { "secrets.env": encryptedValues([]) };
  const [first] = inCompose("env_file: secrets.env", "", files);
  expect(first).toContain("secrets.env is encrypted");
  const [second] = inCompose('volumes: ["./secrets/a.json:/a"]', "", {
    "secrets/a.json": encryptedFile(),
  });
  expect(second).toContain("Write ${APP_SECRETS}/a.json instead");
  expect(inCompose('volumes: ["${APP_SECRETS}/a.json:/a"]')).toHaveLength(1);
});

test("every variable has a value", () => {
  const service =
    'environment: { A: "${KEY}", B: "$KEY", C: "$$KEY", D: "${KEY:-x}", E: "${TZ}", F: "${RENDER_GROUP}" }';
  expect(inCompose(service)).toEqual([
    "compose.yaml:4 Nothing gives the app a value for ${KEY}. Add KEY to secrets.env, or write $$ if the text has a dollar sign in it.",
  ]);
  const files = { "secrets.env": encryptedValues(["KEY", "OLD"]) };
  const [unused, ...others] = inCompose(service, "", files);
  expect(others).toEqual([]);
  expect(unused).toStartWith("compose.yaml (warning) secrets.env has OLD");
});

test("a port of the machine is open on purpose", () => {
  const service = 'ports: ["8053:53/udp"]';
  expect(inCompose(service)).toEqual([
    'compose.yaml:4 The firewall keeps the port 53/udp closed. Add ports = ["53/udp"] to app.toml, or ports = [] if only devices in Tailscale may use it. Remove the port here if only Traefik uses it.',
  ]);
  for (const ports of ['["53/udp"]', "[]"]) {
    const files = { "app.toml": `ports = ${ports}` };
    expect(inCompose(service, "", files)).toEqual([]);
  }
  expect(inCompose('ports: ["127.0.0.1:8053:53/udp"]')).toEqual([]);
  expect(inCompose("", "", { "app.toml": 'ports = ["53/udp"]' })[0]).toContain(
    "open for nothing",
  );
  expect(
    inCompose("network_mode: host", "", {
      "app.toml": 'ports = ["53/udp"]\ntailscale = true',
    }),
  ).toEqual([]);
  // Whoever writes the number of the machine learns which one counts.
  const mixedUp = { "app.toml": 'ports = ["8053/udp"]' };
  expect(inCompose(service, "", mixedUp)[0]).toBe(
    'compose.yaml:4 ports in app.toml has the number that visitors use. Write the one in the container there, ports = ["53/udp"]. The firewall then opens 8053/udp of the machine, and nothing else.',
  );
});

test("ports are written in full", () => {
  const files = { "app.toml": 'ports = ["80/tcp"]' };
  expect(inCompose('ports: ["80"]', "", files)[0]).toContain(
    'Write both, such as "80:80"',
  );
  expect(inCompose('ports: ["${PORT:-8080}:80"]')[0]).toContain(
    "This port can't be read",
  );
  expect(
    inCompose(
      'ports: ["8080:80", { target: 80, published: "8080" }]',
      "",
      files,
    ),
  ).toEqual([
    "compose.yaml:4 Two services use the port 8080/tcp of the machine. Give one of them another.",
  ]);
  expect(
    inCompose('ports: ["8000-8002:80-82"]', "", {
      "app.toml": 'ports = ["80-82/tcp"]',
    }),
  ).toEqual([]);
});

test("only the shared network comes from outside", () => {
  const networks = (text: string) =>
    inCompose("networks: [proxy]", `networks:\n  proxy: ${text}\n`);
  expect(networks("{ external: true }")).toEqual([]);
  expect(networks("{ external: true, name: other }")[0]).toContain(
    "The network other comes from somewhere else",
  );
  expect(networks("{ name: proxy }")[0]).toContain('Add "external: true"');
  expect(inCompose("networks: [proxy]")).toEqual([
    'compose.yaml:4 The file doesn\'t list the network proxy. Add "networks:" at the end, with "proxy:" and "external: true" below it.',
  ]);
});

test("only Traefik and the den are in the network of the den", () => {
  const with_ = (image: string, networks: string) =>
    problemsOf({
      "compose.yaml": `services:
  web:
    image: ${image}
    networks: ${networks}
networks: { proxy: { external: true }, inner: { external: true, name: den } }
`,
    });
  const den = "ghcr.io/example/snakeden:1.0.0";
  expect(with_(den, "[inner]")).toEqual([]);
  expect(with_(den, "[proxy]")).toEqual([
    'compose.yaml:4 Somebody who breaks into an app in the network proxy could read your password on its way from Traefik to SnakeDen. Replace "proxy" with "den" in this file. Traefik has to be in the network den before that. The lines are in docs/config-repo.md of SnakeDen, under "The network den".',
  ]);
  expect(with_(den, "[proxy, inner]")).toHaveLength(1);
  expect(with_("wiki:1.0.0", "[proxy]")).toEqual([]);
  expect(with_("wiki:1.0.0", "[proxy, inner]")).toEqual([
    'compose.yaml:4 Only Traefik and SnakeDen may be in the network den, because passwords pass through it. Use "proxy".',
  ]);

  const traefik = (address: string) =>
    with_("traefik:v3.8.3", `{ proxy: {}, inner: ${address} }`);
  expect(traefik("{ ipv4_address: 172.30.254.2 }")).toEqual([]);
  for (const wrong of ["{}", "{ ipv4_address: 172.30.254.3 }"]) {
    expect(traefik(wrong)[0]).toContain('Write "ipv4_address: 172.30.254.2"');
  }
  expect(inCompose("networks: [den]", "networks:\n  den:\n")[0]).toContain(
    'The network den is there already. Add "external: true"',
  );
});

test("a job doesn't start with the app", () => {
  const job = (rest: string) => ({
    "compose.yaml": `${compose("")}  clean:\n    image: a/b:1.0\n${indent(rest, 4)}\n`,
  });
  const settings = {
    "app.toml": '[[job]]\nname = "Clean"\nservice = "clean"\n',
  };
  expect(problemsOf({ ...job('profiles: ["job"]'), ...settings })).toEqual([]);
  expect(problemsOf({ ...job(""), ...settings })[0]).toContain(
    'Add profiles: ["job"]',
  );
  expect(problemsOf(job('profiles: ["job"]'))[0]).toContain(
    "Nothing starts the service clean",
  );
  expect(problemsOf(job("profiles: [debug]"))[0]).toContain(
    "would never start",
  );
  expect(
    problemsOf({
      ...job('profiles: ["job"]\nrestart: always'),
      ...settings,
    })[0],
  ).toContain('Remove "restart"');
  expect(problemsOf({ "compose.yaml": compose(""), ...settings })[0]).toContain(
    "needs the service clean",
  );
});

test("an app waits for the pools that it uses", () => {
  const service = "volumes: [/mnt/tank/media/films:/films]";
  expect(inCompose(service)).toEqual([
    'app.toml The app uses files below /mnt/tank. Add needs = ["/mnt/tank"], so that it doesn\'t start without them.',
  ]);
  for (const need of ["/mnt/tank", "/mnt/tank/media"]) {
    const files = { "app.toml": `needs = ["${need}"]` };
    expect(inCompose(service, "", files)).toEqual([]);
  }
  expect(
    inCompose(service, "", { "app.toml": 'needs = ["/mnt/tan"]' }),
  ).toHaveLength(1);
});

test("app.toml has only settings that exist", () => {
  const settings = (text: string) => inCompose("", "", { "app.toml": text });
  expect(settings('update = "auto"')).toEqual([
    'app.toml:1 "update" isn\'t a setting here. Remove it, or check the spelling. The settings are updates, name, ports, tailscale, needs, backup, provides, owner, job, build, secret_files.',
  ]);
  expect(settings('updates = "never"')[0]).toContain('Write "ask" or "auto"');
  expect(settings("name = 5")[0]).toContain("has to be a text in quotes");
  expect(settings('ports = ["80"]')[0]).toContain('such as "53/udp"');
  expect(settings("a =")[0]).toStartWith(
    "app.toml:1 The file isn't valid TOML.",
  );
  expect(settings("[[job]]\nname = 'A'")).toEqual([
    'app.toml:1 [[job]] "A": "service" is missing.',
  ]);
});

test.each(["never", "0 4 * *", "61 4 * * *", "0 0 31 2 *", "@daily"])(
  "%s isn't a schedule",
  (schedule) => {
    const [problem] = problemsOf({
      "compose.yaml": `${compose("")}  clean:\n    image: a/b:1.0\n    profiles: [job]\n`,
      "app.toml": `[[job]]\nname = "Clean"\nservice = "clean"\nschedule = "${schedule}"\n`,
    });
    expect(problem).toContain("Write five fields");
  },
);

const traefik = (server: string, router = "service: app") => ({
  "traefik.yaml": `http:
  routers:
    app:
      rule: Host(\`app.example.com\`)
      ${router}
  services:
    app:
      loadBalancer:
        servers:
          - url: ${server}
`,
});
const shared = "networks:\n  proxy:\n    external: true\n";

test("a router leads to a service that Traefik can reach", () => {
  const inNetwork = "networks: { proxy: { aliases: [web] } }";
  for (const host of ["app", "web", "192.0.2.10", "vm.example.com"]) {
    const files = traefik(`http://${host}:8080`);
    expect(inCompose(inNetwork, shared, files)).toEqual([]);
  }
  expect(inCompose(inNetwork, shared, traefik("http://other:8080"))).toEqual([
    'traefik.yaml:10 Traefik can\'t find "other". Write the name of a service in compose.yaml.',
  ]);
  expect(inCompose("", "", traefik("http://app:8080"))).toEqual([
    "traefik.yaml:10 Traefik can't reach the service app, because it isn't in the network proxy. Add it to \"networks:\" of the service, and at the end of the file.",
  ]);
  expect(
    inCompose("network_mode: host", "", traefik("http://app:8080"))[0],
  ).toContain("uses the network of the machine");
});

test("a router needs a service and a host", () => {
  const inNetwork = "networks: [proxy]";
  const url = "http://app:8080";
  expect(
    inCompose(inNetwork, shared, traefik(url, "service: other"))[0],
  ).toContain("leads to the service other, which isn't in this file");
  expect(
    inCompose(inNetwork, shared, traefik(url, "priority: 5"))[0],
  ).toContain("The router app leads nowhere");
  expect(
    inCompose(inNetwork, shared, traefik(url, "service: api@internal")),
  ).toEqual([]);
  const withRule = (rule: string) => ({
    "traefik.yaml": traefik(url)["traefik.yaml"].replace(
      "Host(`app.example.com`)",
      rule,
    ),
  });
  expect(inCompose(inNetwork, shared, withRule("HostRegexp(`^a.+`)"))).toEqual(
    [],
  );
  expect(
    inCompose(inNetwork, shared, withRule("PathPrefix(`/`)"))[0],
  ).toContain("has no host");
});

test("Traefik's templates are refused, also in comments", () => {
  const [problem] = inCompose("", "", {
    "traefik.yaml": '# a\n# {{ env "A" }}\nhttp: {}\n',
  });
  expect(problem).toStartWith("traefik.yaml:2 Traefik would run");
});

test("labels for Traefik do nothing", () => {
  expect(inCompose('labels: ["traefik.enable=true"]')).toEqual([
    "compose.yaml:4 (warning) Traefik doesn't read labels here. Move the ones of app to traefik.yaml.",
  ]);
});

test("secrets are encrypted", () => {
  const service = 'environment: { A: "${KEY}" }';
  const [plain] = inCompose(service, "", { "secrets.env": "KEY=hello" });
  expect(plain).toStartWith("secrets.env This file isn't encrypted.");
  expect(plain).toEndWith("sops encrypt --in-place home/app/secrets.env");
  expect(plain).not.toContain("hello");

  const added = `NEW=hello\n${encryptedValues(["KEY"])}`;
  const [one] = inCompose(service, "", { "secrets.env": added });
  expect(one).toStartWith("secrets.env The value of NEW isn't encrypted.");
  expect(one).not.toContain("hello");

  const empty = encryptedValues(["KEY"]).replace(/^KEY=.*$/m, "KEY=");
  expect(inCompose(service, "", { "secrets.env": empty })).toEqual([
    "secrets.env KEY has no value. Fill it in with: sops home/app/secrets.env",
  ]);

  // The last line of a key looks like a name with a value.
  const tail = "VJTUt9Us8cKjMzEfYyjiWA4R4SECRETbQ";
  const spread = `KEY=-----BEGIN KEY-----\n${tail}==\n${encryptedValues(["KEY"])}`;
  const problems = inCompose(service, "", { "secrets.env": spread }).join();
  expect(problems).toContain("The value of KEY, line 2 isn't encrypted.");
  expect(problems).not.toContain(tail);

  const [file] = inCompose("", "", { "secrets/a.json": '{"key":"hello"}' });
  expect(file).toStartWith("secrets/a.json This file isn't encrypted.");
  const structured = '{"key":"ENC[abc]","sops":{"mac":"ENC[abc]"}}';
  expect(inCompose("", "", { "secrets/a.json": structured })[0]).toContain(
    "--input-type binary --output-type binary --in-place home/app/secrets/a.json",
  );
  expect(inCompose("", "", { ".env": "KEY=hello" })[0]).toStartWith(
    ".env Remove this file.",
  );
});

test("secrets are encrypted for the keys of this machine", () => {
  const files = {
    "compose.yaml": compose('environment: { A: "${KEY}" }'),
    "secrets.env": encryptedValues(["KEY"], keyOf("a")),
    "secrets/b": encryptedFile(keyOf("a")),
  };
  expect(problemsOf(files, { recipients: [keyOf("a")] })).toEqual([]);
  expect(problemsOf(files)).toEqual([]);
  for (const recipients of [[keyOf("b")], [keyOf("a"), keyOf("b")], []]) {
    const problems = problemsOf(files, { recipients });
    expect(problems).toHaveLength(2);
    expect(problems[0]).toEndWith("sops updatekeys home/app/secrets.env");
  }
});

test("secrets that are still missing can wait when somebody says so", () => {
  const files = {
    "compose.yaml": compose(
      'environment: { A: "${KEY}" }\nvolumes: ["${APP_SECRETS}/a.json:/a"]',
    ),
    "app.toml": '[secret_files]\n"a.json" = "1000:1000"',
    "secrets.env.example": "KEY=\n",
  };
  const early = problemsOf(files, { secretsCanWait: true });
  expect(early).toHaveLength(3);
  expect(early.every((one) => one.includes("(warning)"))).toBe(true);
  expect(problemsOf(files).some((one) => one.includes("(warning)"))).toBe(
    false,
  );
  expect(
    inCompose("", "", { "secrets.env.example": "KEY=hello" }).join(),
  ).toContain("Remove the value of KEY.");
});

test("every job has a service of its own", () => {
  const job = (name: string) =>
    `[[job]]\nname = "${name}"\nservice = "clean"\n`;
  const [problem] = problemsOf({
    "compose.yaml": `${compose("")}  clean:\n    image: a/b:1.0\n    profiles: [job]\n`,
    "app.toml": job("Clean") + job("Clean more"),
  });
  expect(problem).toContain("Two jobs start the service clean");
});

test("the owner of a secret file is a number", () => {
  const files = (owner: string) => ({
    "app.toml": `[secret_files]\n"a.json" = "${owner}"`,
    "secrets/a.json": encryptedFile(),
  });
  expect(inCompose("", "", files("1000:1000"))).toEqual([]);
  expect(inCompose("", "", files("tony"))[0]).toContain('such as "1000:1000"');
});

test("a service that could leave its container needs a line in machine.toml", () => {
  for (const service of [
    ...["privileged: true", "privileged: ${X:-true}", "pid: host"],
    ...["ipc: host", "uts: host", "userns_mode: host", "cgroup: host"],
    ...["cap_add: [SYS_ADMIN]", "cap_add: [cap_dac_read_search]"],
    ...["cap_add: [ALL]", "network_mode: host\ncap_add: [NET_ADMIN]"],
    ...["devices: [/dev/sda]", "devices: [/dev/zfs:/dev/zfs]"],
    ...['devices: [{ source: "/dev/nvme0n1", target: /disk }]'],
    ...['device_cgroup_rules: ["b *:* rwm"]'],
    ...["security_opt: [systempaths=unconfined]"],
    ...["post_start: [{ command: id, privileged: true }]"],
  ]) {
    const files = {
      "compose.yaml": compose(service),
      ...(service.includes("network_mode") && {
        "app.toml": "tailscale = true",
      }),
    };
    const problems = problemsOf(files);
    expect(problems, service).toHaveLength(1);
    expect(problems[0]).toContain('add "app" to system_access');
    expect(problemsOf(files, { mayUseSystem: true })).toEqual([]);
  }
  for (const service of [
    ...["devices: [/dev/dri:/dev/dri, /dev/ttyUSB0, nvidia.com/gpu=all]"],
    ...["cap_add: [NET_ADMIN, SYS_NICE]", "privileged: false"],
    ...["security_opt: [no-new-privileges:true, seccomp=unconfined]"],
    ...["network_mode: host", "pre_stop: [{ command: save }]", "x-mine: 1"],
  ]) {
    const files = { "app.toml": "tailscale = true" };
    expect(inCompose(service, "", files), service).toEqual([]);
  }
});

test("what the checks don't know is refused for everybody", () => {
  const rights = { mayUseDocker: true, mayUseSystem: true };
  for (const [service, why] of [
    ["provider: { type: /bin/sh }", `don't know "provider"`],
    ["label_file: [/x]", `don't know "label_file"`],
    ['volumes_from: ["container:other"]', '"volumes:"'],
    ["network_mode: container:other", "a container that this file doesn't"],
    ["pid: container:other", "a container that this file doesn't"],
    ["ipc: ${OTHER:-container:x}", "a container that this file doesn't"],
  ] as const) {
    const files = { "compose.yaml": compose(service) };
    expect(problemsOf(files, rights)[0], service).toContain(why);
  }
  expect(inCompose("", "models: { a: { model: b } }\n")[0]).toContain(
    `don't know "models"`,
  );
});

test("an app can't change what Compose reads as root, or its files from Git", () => {
  const files = { "settings.yaml": "", "secrets/a.txt": encryptedFile() };
  expect(inCompose("volumes: [./settings.yaml:/s]", "", files)[0]).toContain(
    'Add ":ro"',
  );
  const secret = "volumes: ['${APP_SECRETS}/a.txt:/s']";
  expect(inCompose(secret, "", files)[0]).toContain('Add ":ro"');
  expect(inCompose('env_file: "${APP_DATA}/x.env"')[0]).toContain(
    "Put the file into Git",
  );
  const top = 'configs:\n  a:\n    file: "${APP_CACHE}/x"\n';
  expect(inCompose("configs: [a]", top)[0]).toContain("Put the file into Git");
  expect(
    inCompose('volumes: ["${APP_DATA}:/a", "${APP_DATA}/b:/b:ro"]')[0],
  ).toContain("Mount two folders next to each other");
  expect(
    inCompose('volumes: ["${APP_DATA}/a:/a", "${APP_DATA}/b:/b"]'),
  ).toEqual([]);
});

const building = (more = "", image = "local/app:v1.2.0") => ({
  "compose.yaml": `services:\n  app:\n    image: ${image}\n`,
  "app.toml": `[[build]]
name = "Build it"
image = "local/app"
repo = "https://github.com/example/app"
ref = "newest tag"
${more}`,
});

test("an image can come from the machine itself, when app.toml says how", () => {
  expect(problemsOf(building())).toEqual([]);
  expect(problemsOf(building("", "local/app:0a1b2c3"))).toEqual([]);
  expect(problemsOf(building("", "local/app"))[0]).toContain(
    "needs the version to build",
  );
  const { "compose.yaml": compose } = building();
  expect(problemsOf({ "compose.yaml": compose })).toEqual([
    "compose.yaml:3 The image of app is built on the machine, but app.toml has no [[build]] for local/app.",
  ]);
  expect(problemsOf(building("", "example/app:1.2.3"))).toEqual([
    'app.toml No service uses the image local/app of the build "Build it". Write it into compose.yaml, with the version to begin with.',
  ]);
});

test("a build names only registries that the machine has", () => {
  const files = new Map(Object.entries(building('registries = ["ghcr.io"]')));
  const [known, unknown] = [["ghcr.io"], []].map((registries) =>
    checkApp("home/app", files, { registries }).map(({ text }) => text),
  );
  expect(known).toEqual([]);
  expect(unknown![0]).toContain("no [[registry]] for it");
});

test("a build only has its own image, a repo on the internet and paths in it", () => {
  const change = (from: string, to: string) => {
    const files = building();
    return problemsOf({
      ...files,
      "app.toml": files["app.toml"].replace(from, to),
    }).join("\n");
  };
  expect(change('"local/app"', '"local/other"')).toContain(
    "has to begin with local/app",
  );
  expect(change('"local/app"', '"example/app"')).toContain('Write "local/"');
  expect(change("https://", "http://")).toContain('"repo" isn\'t right');
  expect(change('ref = "newest tag"', "")).toContain('"ref" is missing');
  for (const more of ['context = "../x"', 'dockerfile = "/etc/passwd"']) {
    expect(problemsOf(building(more))[0]).toContain("inside of the repo");
  }
  expect(problemsOf(building('token = "CODE"'))).toEqual([
    'app.toml The build "Build it" needs CODE, which isn\'t in secrets.env. Add it there, encrypted.',
  ]);
});

const recipe = (more = "", tag = "0", files: Record<string, string> = {}) => ({
  "compose.yaml": `services:\n  app:\n    image: local/app:${tag}\n`,
  "app.toml": `[[build]]
name = "Build it"
image = "local/app"
folder = "image"
${more}`,
  "image/Containerfile": "FROM debian\n",
  ...files,
});

test("a build can use a folder of the app in place of a repo", () => {
  for (const tag of ["0", "20261224.1", "20261224.12"]) {
    expect(problemsOf(recipe("", tag))).toEqual([]);
  }
  const more = 'memory = "3GiB"\nschedule = "0 5 * * 1"\n';
  expect(problemsOf(recipe(more))).toEqual([]);
  expect(problemsOf(recipe("", "v1.0.0"))).toEqual([
    'compose.yaml:3 The version "v1.0.0" of local/app isn\'t one that SnakeDen gives an image from a folder. Write local/app:0, and SnakeDen puts the version there as soon as the image is built.',
  ]);
  for (const [line, text] of [
    ['repo = "https://github.com/example/app"', 'Keep either "folder"'],
    ['ref = "main"', 'Keep either "folder"'],
    ['context = "sub"', 'Remove "context"'],
    ['token = "CODE"', 'Remove "token"'],
    ['memory = "3GB"', '"memory" isn\'t right'],
    [
      'dockerfile = "Other"',
      'The folder image of the build "Build it" has no Other.',
    ],
  ] as const) {
    expect(problemsOf(recipe(line)).join("\n")).toContain(text);
  }
  const { "image/Containerfile": _, ...rest } = recipe();
  expect(problemsOf(rest)[0]).toContain("needs the folder image, which isn't");
  expect(problemsOf({ ...rest, "image/start": "" })[0]).toContain(
    "has no Dockerfile and no Containerfile",
  );
  const secret = { "image/sub/secrets.env": "KEY=1\n" };
  expect(problemsOf(recipe("", "0", secret)).join("\n")).toContain(
    "image/sub/secrets.env would end up in the image",
  );
});

test("a build can't begin with an image of the machine", () => {
  const files = { "image/Containerfile": "FROM local/base:20261224.1\n" };
  expect(problemsOf(recipe("", "0", files))).toEqual([
    "app.toml image/Containerfile: The Dockerfile uses local/base:20261224.1, but a build can't use images that the machine has built. Copy the steps of that image into this Dockerfile.",
  ]);
});

test("the folder of a build is one inside of the app, and not the one with its secrets", () => {
  for (const folder of [
    ...[".", "../other", "/etc", "a/../b"],
    ...["secrets", "secrets/x", ".git"],
  ]) {
    const { "app.toml": toml, ...rest } = recipe();
    const settings = toml.replace('"image"', JSON.stringify(folder));
    expect(problemsOf({ ...rest, "app.toml": settings })[0]).toContain(
      '"folder" isn\'t right',
    );
  }
  const none = recipe()["app.toml"].replace('folder = "image"\n', "");
  expect(problemsOf({ ...recipe(), "app.toml": none })[0]).toContain(
    'Add "folder" for a Dockerfile of this app, or "repo" and "ref"',
  );
});

test("a secret that a build misses can wait like any other", () => {
  const files = new Map(Object.entries(building('token = "CODE"')));
  const levelsOf = (secretsCanWait: boolean) =>
    checkApp("home/app", files, { secretsCanWait }).map(({ level }) => level);
  expect(levelsOf(false)).toEqual(["error"]);
  expect(levelsOf(true)).toEqual(["warning"]);
});

test("the way to other devices in Tailscale needs a word, and a network of its own", () => {
  const right = { "app.toml": "tailscale = true" };
  expect(inCompose("network_mode: host")[0]).toContain("tailscale = true");
  const networks = "networks: { proxy: { external: true } }\n";
  const both = "networks: [default, proxy]";
  expect(inCompose(both, networks)).toEqual([]);
  expect(inCompose(both, networks, right)[0]).toContain("gw_priority: 1");
  expect(inCompose("networks: [proxy]", networks, right)).toHaveLength(1);
  const first = "networks: { default: { gw_priority: 1 }, proxy: {} }";
  expect(inCompose(first, networks, right)).toEqual([]);
  expect(inCompose("", "", right)).toEqual([]);
});
