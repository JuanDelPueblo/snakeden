// Starts a real Komodo in Docker and fills it with a small homelab, so that the
// Komodo driver can be tested against the real thing.
//
//   bun scripts/test-komodo.ts up     starts it and prints how to connect
//   bun scripts/test-komodo.ts down   removes everything again
//
// Periphery controls the Docker of the computer it runs on. Everything made here
// is called "dentest-...", and "down" removes only that.
import { $ } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KomodoClient, Types } from "komodo_client";
import { noGitConfig } from "../src/drivers/github/fake-github.ts";
import { startPeriphery } from "../src/helper/periphery.ts";
import type { KomodoAccess } from "../src/helper/protocol.ts";

const version = process.env.KOMODO_VERSION || "2.4.0";
const image = "python:3-alpine";
const registry = "127.0.0.1:25055";
const clockImage = `${registry}/dentest-clock:latest`;
const project = "dentest-komodo";
const password = "only-for-tests";
/**
 * Where Komodo keeps its copies of the files from Git. As in Komodo's own setup, the machine has them at the
 * same path, so that a container can be given one of them.
 */
export const peripheryFiles = "/tmp/dentest-periphery";
/** Where machines reach Komodo, as its settings say. */
export const publicUrl = "http://192.0.2.7:9120";
/** The network of Komodo, where it is called "core". */
export const komodoNetwork = `${project}_default`;

const infrastructure = `
services:
  mongo:
    image: mongo:7
    command: --quiet --wiredTigerCacheSizeGB 0.25
    healthcheck:
      test: ["CMD", "mongosh", "--quiet", "--eval", "db.runCommand('ping').ok"]
      interval: 2s
      retries: 30
  core:
    image: ghcr.io/moghtech/komodo-core:${version}
    init: true
    depends_on:
      mongo: { condition: service_healthy }
    ports: ["127.0.0.1:29120:9120"]
    environment:
      KOMODO_DATABASE_ADDRESS: mongo:27017
      # Works without IPv6 too.
      KOMODO_BIND_IP: 0.0.0.0
      # Nothing answers there. Tests only look at what Komodo says about it.
      KOMODO_HOST: ${publicUrl}
      KOMODO_LOCAL_AUTH: "true"
      KOMODO_INIT_ADMIN_USERNAME: admin
      KOMODO_INIT_ADMIN_PASSWORD: ${password}
      KOMODO_FIRST_SERVER_NAME: home
      KOMODO_DISABLE_INIT_RESOURCES: "true"
      KOMODO_MONITORING_INTERVAL: 5-sec
      KOMODO_UNHEALTHY_ALERT_DWELL: 5-sec
      KOMODO_PERIPHERY_PUBLIC_KEYS: file:/config/keys/periphery.pub
      TZ: Etc/UTC
    volumes: ["keys:/config/keys"]
  periphery:
    image: ghcr.io/moghtech/komodo-periphery:${version}
    init: true
    depends_on: [core]
    # The registry shares this network, so that one address reaches it both
    # from Docker on the host and from Periphery.
    ports: ["${registry}:25055"]
    environment:
      PERIPHERY_CORE_ADDRESS: ws://core:9120
      PERIPHERY_CONNECT_AS: home
      PERIPHERY_CORE_PUBLIC_KEYS: file:/config/keys/core.pub
      PERIPHERY_INCLUDE_DISK_MOUNTS: /etc/hostname
      PERIPHERY_ROOT_DIRECTORY: ${peripheryFiles}
    volumes:
      - ${peripheryFiles}:${peripheryFiles}
      - keys:/config/keys
      - /var/run/docker.sock:/var/run/docker.sock
      - /proc:/proc
  registry:
    image: registry:3
    network_mode: service:periphery
    environment: { REGISTRY_HTTP_ADDR: "0.0.0.0:25055" }
  git:
    image: ${image}
    init: true
    command: python -m http.server 80 --directory /git
    volumes: ["git:/git"]
volumes: { keys: {}, git: {} }
`;

const compose = (name: string, services: string) =>
  `name: dentest-${name}\nservices:\n${services}`;

const web = "init: true\n    command: python -m http.server 80";

const files = {
  media: compose(
    "media",
    `  sonarr:
    image: ${image}
    ${web}
    labels:
      homepage.name: Sonarr
      homepage.group: Media
      homepage.icon: sonarr.png
      homepage.href: https://sonarr.example.com
      homepage.description: TV shows
  radarr:
    image: ${image}
    ${web}
    labels:
      homepage.name: Radarr
      homepage.group: Media
      homepage.icon: radarr
      homepage.href: https://radarr.example.com
  database:
    image: ${image}
    ${web}
`,
  ),
  jellyfin: compose(
    "jellyfin",
    `  jellyfin:
    image: ${image}
    ${web}
    healthcheck: { test: "true", interval: 2s }
    labels:
      homepage.name: Jellyfin
      homepage.group: Media
      homepage.icon: jellyfin.png
      homepage.description: Films and shows
      traefik.enable: "true"
      traefik.http.routers.jellyfin.rule: Host(\`films.example.com\`)
      traefik.http.routers.jellyfin.entrypoints: websecure
      traefik.http.routers.jellyfin-old.rule: Host(\`films.example.com\`)
      traefik.http.routers.jellyfin-old.entrypoints: web
`,
  ),
  photos: compose(
    "photos",
    `  server:
    image: ${image}
    ${web}
    healthcheck: { test: "false", interval: 1s, retries: 1 }
  database:
    image: ${image}
    ${web}
`,
  ),
  paperless: compose(
    "paperless",
    `  paperless:
    image: ${image}
    ${web}
    labels: { homepage.name: Paperless-ngx }
`,
  ),
  clock: compose(
    "clock",
    `  clock:
    image: ${clockImage}
    ${web}
`,
  ),
  crashing: compose(
    "crashing",
    `  crashing:
    image: ${image}
    restart: always
    command: python -c "import sys; sys.exit('The settings file is missing')"
`,
  ),
  missing: compose(
    "missing",
    `  missing:
    image: ${registry}/dentest-missing:latest
`,
  ),
  // Two services that write numbered lines to both outputs without a pause for
  // buffering, so that a lost or repeated line shows.
  talker: compose(
    "talker",
    ["first", "second"]
      .map(
        (service) => `  ${service}:
    image: ${image}
    init: true
    command:
      - python
      - -uc
      - |
        import itertools, sys, time
        for i in itertools.count():
            print(f"line {i}", file=sys.stderr if i % 3 == 0 else sys.stdout)
            time.sleep(0.02)
`,
      )
      .join(""),
  ),
  traefik: compose(
    "traefik",
    `  traefik:
    image: dentest/traefik:latest
    ${web}
`,
  ),
} as const;

export type TestKomodo = {
  url: string;
  key: string;
  secret: string;
  client: ReturnType<typeof KomodoClient>;
};

/** With "nothing", Komodo knows no app, and Core has the labels that the setup of SnakeDen gives it. */
export async function startKomodo(
  world: "homelab" | "nothing" = "homelab",
): Promise<TestKomodo> {
  await stopKomodo();
  await $`docker image inspect ${image} || docker pull ${image}`.quiet();
  const labels = routerLabels("komodo", 9120);
  await dockerCompose(
    world === "homelab"
      ? infrastructure
      : infrastructure.replace("  core:\n", `  core:\n${labels}`),
    "up",
    "-d",
    "--wait",
  );

  const url = "http://127.0.0.1:29120";
  // Core tells Docker by itself when it's ready, but only since 2.4.
  await until("Core to answer", () =>
    fetch(url).then(
      ({ ok }) => ok,
      () => false,
    ),
  );
  const { key, secret } = await createKey(url);
  const client = KomodoClient(url, {
    type: "api-key",
    params: { key, secret },
  });
  await until(
    "Periphery to connect",
    async () => {
      const [server] = await client.read("ListServers", {});
      return server?.info.state === Types.ServerState.Ok;
    },
    60,
  );
  if (world === "nothing") return { url, key, secret, client };

  await Promise.all([
    $`docker tag ${image} dentest/traefik:latest`.quiet(),
    pushClockImage(1),
    pushConfig(),
    startOutsideKomodo(),
  ]);
  await createResources(client);
  await pushClockImage(2);
  // Only now, because Komodo remembers for ten minutes what a registry said.
  await client.write("UpdateStack", {
    id: "clock",
    config: { poll_for_updates: true },
  });
  await client.write("CheckStackForUpdate", { stack: "clock" });
  await client.write("RefreshResourceSyncPending", { sync: "home-config" });
  return { url, key, secret, client };
}

export async function stopKomodo(): Promise<void> {
  // Komodo first, so that it doesn't watch its apps disappear.
  await dockerCompose(infrastructure, "down", "--volumes", "--timeout", "2");
  // The second kind are the den's own helpers, which a test can leave when it fails.
  const containers = (
    await $`docker ps -aq --filter name=^dentest- --filter name=^snakeden-job-`.text()
  ).split("\n");
  for (const id of containers.filter(Boolean)) {
    await $`docker rm -f -v ${id}`.quiet().nothrow();
  }
  const networks = (
    await $`docker network ls -q --filter name=^dentest-`.text()
  ).split("\n");
  for (const id of networks.filter(Boolean)) {
    await $`docker network rm ${id}`.quiet().nothrow();
  }
  // They belong to root.
  await $`docker run --rm -v /tmp:/host ${image} rm -rf ${peripheryFiles.replace("/tmp", "/host")}`
    .quiet()
    .nothrow();
  const shelves = (
    await $`docker images --filter reference=${shelfImage} --format ${"{{.Repository}}:{{.Tag}}"}`.text()
  ).split("\n");
  await $`docker rmi ${clockImage} dentest/traefik:latest dentest/snakeden:latest ${shelves.filter(Boolean)} ${diaryImage}:1.0 ${diaryImage}:2.0`
    .quiet()
    .nothrow();
}

async function dockerCompose(file: string, ...args: string[]) {
  const result =
    await $`docker compose -p ${project} -f - ${args} < ${Buffer.from(file)}`
      .quiet()
      .nothrow();
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

export async function createKey(url: string) {
  const guest = KomodoClient(url, { type: "jwt", params: { jwt: "" } });
  const login = await guest.auth.login("LoginLocalUser", {
    username: "admin",
    password,
  });
  if (login.type !== "Jwt") throw new Error("Komodo asked for a second step.");
  const admin = KomodoClient(url, {
    type: "jwt",
    params: { jwt: login.data.jwt },
  });
  return admin.auth.manage("CreateApiKey", { name: "den" });
}

/** A key with the rights that docs/architecture.md asks for, and no more. */
export async function limitedKey(
  client: TestKomodo["client"],
  username = "snakeden",
) {
  const user = await client.write("CreateServiceUser", {
    username,
    description: "",
  });
  const user_id = user._id!.$oid;
  const { Inspect, Logs, Processes } = Types.SpecificPermission;
  const specific: Record<string, Types.SpecificPermission[]> = {
    Server: [Inspect, Logs, Processes],
    Stack: [Inspect, Logs],
    Deployment: [Inspect, Logs],
  };
  for (const resource_type of [
    "Server",
    "Stack",
    "Deployment",
    "Swarm",
    "Procedure",
    "Action",
    "Repo",
    "ResourceSync",
  ] as const) {
    await client.write("UpdatePermissionOnResourceType", {
      user_target: { type: "User", id: user_id },
      resource_type,
      permission: {
        level: Types.PermissionLevel.Execute,
        specific: specific[resource_type] ?? [],
      },
    });
  }
  const { key, secret } = await client.write("CreateApiKeyForServiceUser", {
    user_id,
    name: "den",
  });
  return { key, secret, user_id };
}

/**
 * Publishes a version of the clock. Docker forgets the image that a tag had
 * before, and a real update doesn't touch the local images either. So this
 * pushes under another name of the same registry.
 */
export const pushClockImage = (version: number) =>
  pushImage(clockImage, `LABEL version=${version}`);

async function pushImage(address: string, instruction: string) {
  const name = address.replace("127.0.0.1", "localhost");
  const dockerfile = Buffer.from(`FROM ${image}\n${instruction}\n`);
  await $`docker build -q -t ${name} - < ${dockerfile}`.quiet();
  await until("the registry", async () => {
    const push = await $`docker push -q ${name}`.quiet().nothrow();
    return push.exitCode === 0;
  });
  await $`docker rmi ${name}`.quiet();
}

const shelfImage = `${registry}/dentest-shelf`;

/** The shelf is an app whose Compose file is in Git and names an exact version. */
export const shelfFile = (version: string) =>
  compose(
    "shelf",
    `  shelf:
    image: ${shelfImage}:${version}
    ${web}
    healthcheck: { test: "test ! -e /broken", interval: 1s, retries: 2 }
`,
  );

export const pushShelfImage = (version: string, instruction = "") =>
  pushImage(`${shelfImage}:${version}`, instruction);

/** The network that Traefik would share with the apps in the repositories of `houseFiles`. */
const sharedNetwork = "dentest-shared";

/** Tests put the data of apps there. Docker makes it, so it belongs to root. */
export const testData = "/tmp/dentest-data";

/**
 * A repository with one folder for each machine and app, as people lay it out for Komodo. The reader is
 * the only app in it. Its declaration is in its own folder, or in one file for all apps.
 */
export function houseFiles(
  name: string,
  declares: "each app" | "all apps",
): Record<string, string> {
  const reader = `dentest-${name}-reader`;
  const declaration = `[[stack]]
name = "${reader}"
tags = ["${name}"]
[stack.config]
server = "home"
linked_repo = "${name}"
run_directory = "home/${reader}"
auto_pull = false
`;
  const router = `traefik.http.routers.${reader}`;
  return {
    [`home/${reader}/compose.yaml`]: `services:
  reader:
    image: ${image}
    ${web}
    volumes: ["${testData}/apps/${reader}/pages:/pages"]
    networks: [${sharedNetwork}]
    labels:
      traefik.enable: "true"
      ${router}.rule: Host(\`${name}.example.com\`)
      ${router}.entrypoints: websecure
      ${router}.tls.certresolver: letsencrypt
      ${router}.middlewares: login@docker
networks: { ${sharedNetwork}: { external: true } }
`,
    ...(declares === "each app"
      ? { [`home/${reader}/stack.toml`]: declaration }
      : {
          "komodo/apps.toml": `# Every app of this house\n\n${declaration}\n# The end\n`,
        }),
  };
}

/** Lets Komodo read such a repository, which is served as "home/<name>" already, and starts the reader. */
export async function addHouse(
  { client }: TestKomodo,
  name: string,
  declares: "each app" | "all apps",
): Promise<void> {
  await $`docker network create ${sharedNetwork}`.quiet().nothrow();
  await $`docker network connect ${sharedNetwork} dentest-traefik-traefik-1`
    .quiet()
    .nothrow();
  await client.write("CreateTag", { name });
  await client.write("CreateRepo", {
    name,
    config: {
      git_provider: "git",
      git_https: false,
      repo: `home/${name}`,
      branch: "main",
    },
  });
  await client.write("CreateResourceSync", {
    name,
    config: {
      linked_repo: name,
      resource_path: [declares === "each app" ? "home" : "komodo/apps.toml"],
      match_tags: [name],
      // The strictest way to use it: whatever isn't in Git goes away.
      delete: true,
    },
  });
  for (const update of [
    await client.execute_and_poll("RunSync", { sync: name }),
    await client.execute_and_poll("DeployStack", {
      stack: `dentest-${name}-reader`,
    }),
  ] as Types.Update[]) {
    if (!update.success) {
      throw new Error(update.logs.map((log) => log.stderr).join("\n"));
    }
  }
}

/** The networks of a new installation: one for apps, and one for the den and Komodo's Core alone. */
export const setupNetworks = { apps: "dentest-proxy", den: "dentest-den" };

const routerLabels = (name: string, port: number) => `    labels:
      traefik.enable: "true"
      traefik.docker.network: ${setupNetworks.den}
      traefik.http.routers.${name}.rule: Host(\`${name}.example.com\`)
      traefik.http.routers.${name}.entrypoints: websecure
      traefik.http.services.${name}.loadbalancer.server.port: "${port}"
`;

const setupTraefik = `name: dentest-traefik
services:
  traefik:
    image: dentest/traefik:latest
    ${web}
    networks: [apps, den]
networks:
  apps: { name: ${setupNetworks.apps} }
  den: { name: ${setupNetworks.den} }
`;

/** What the setup of SnakeDen puts into a new repository. Only the den itself is an app in Komodo. */
export const setupFiles: Record<string, string> = {
  "README.md": "# Homelab\n",
  "cloud-server/traefik/compose.yaml": setupTraefik,
  "cloud-server/komodo/compose.yaml": "name: komodo\nservices: {}\n",
  "cloud-server/snakeden/compose.yaml": `services:
  snakeden:
    image: dentest/snakeden:latest
    ${web}
    networks: [${setupNetworks.den}]
${routerLabels("den", 4400)}networks: { ${setupNetworks.den}: { external: true } }
`,
  "cloud-server/snakeden/machines.toml": `# The machines that SnakeDen manages.

[[machine]]
name = "Cloud server"
system = "debian"
# The name of this server in Komodo.
komodo_server = "home"

[github]
repo = "me/homelab"
`,
};

/** Does what setup does with a repository that is served as "home/<name>" already. */
export async function addSetup(
  { client }: TestKomodo,
  name: string,
): Promise<void> {
  await $`docker tag ${image} dentest/traefik:latest`.quiet();
  await $`docker tag ${image} dentest/snakeden:latest`.quiet();
  const file = Buffer.from(setupTraefik);
  await $`docker compose -f - up -d < ${file}`.quiet();
  await $`docker network connect ${setupNetworks.den} ${project}-core-1`.quiet();
  await client.write("CreateRepo", {
    name: "config",
    config: {
      git_provider: "git",
      git_https: false,
      repo: `home/${name}`,
      branch: "main",
    },
  });
  await client.write("CreateStack", {
    name: "snakeden",
    config: {
      server_id: "home",
      linked_repo: "config",
      run_directory: "cloud-server/snakeden",
      project_name: "dentest-snakeden",
      auto_pull: false,
    },
  });
  const update = (await client.execute_and_poll("DeployStack", {
    stack: "snakeden",
  })) as Types.Update;
  if (!update.success) {
    throw new Error(update.logs.map((log) => log.stderr).join("\n"));
  }
}

export const diaryImage = `${registry}/dentest-diary`;

/**
 * An app that keeps something. It writes its version into its data, refuses data from a newer version,
 * and prints its password, as some programs do at their first start.
 */
export const diaryFile = (version: string) => `services:
  diary:
    image: ${diaryImage}:${version}
    init: true
    environment:
      PASSWORD: \${PASSWORD}
    volumes: ["pages:/data"]
    healthcheck: { test: "test ! -e /broken", interval: 1s, retries: 2 }
volumes: { pages: }
`;

export const pushDiaryImage = (version: string, instruction = "") =>
  pushImage(
    `${diaryImage}:${version}`,
    `ENV VERSION=${version}
${instruction}
COPY <<"END" /diary.py
import os, sys, time
version, pages = os.environ["VERSION"], "/data/pages"
text = open(pages).read() if os.path.exists(pages) else ""
print("The password is", os.environ["PASSWORD"], flush=True)
if any(float(line) > float(version) for line in text.split()):
    sys.exit("These pages are from a newer version")
with open(pages, "a") as file:
    file.write(version + "\\n")
time.sleep(1e6)
END
CMD ["python", "-u", "/diary.py"]`,
  );

/** Commits what Git says the homelab should be, and serves it over plain HTTP. */
export async function pushConfig(extra = "") {
  const folder = await mkdtemp(join(tmpdir(), "dentest-"));
  const git = (...args: string[]) =>
    $`git -c user.name=Test -c user.email=test@example.com -c init.defaultBranch=main ${args}`
      .cwd(folder)
      .env({ ...process.env, ...noGitConfig })
      .quiet();
  try {
    await git("init");
    await Bun.write(
      join(folder, "komodo", "stacks.toml"),
      `[[stack]]
name = "paperless"
description = "Scanned letters"
[stack.config]
server = "home"
project_name = "dentest-paperless"
file_contents = """
${files.paperless.replace("Paperless-ngx", "Paperless")}"""

[[stack]]
name = "bookmarks"
[stack.config]
server = "home"
file_contents = """
${compose("bookmarks", `  bookmarks:\n    image: ${image}\n    ${web}\n`)}"""
${extra}`,
    );
    await git("add", ".");
    await git("commit", "-m", "Rename Paperless and add bookmarks");
    await serveRepo(folder, "config");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Puts a repository where Komodo finds it as "home/<name>" on the Git provider "git". */
export async function serveRepo(folder: string, name: string) {
  const parent = await mkdtemp(join(tmpdir(), "dentest-"));
  const bare = join(parent, name);
  const container = `${project}-git-1`;
  try {
    // Git can serve a bare repo as ordinary files once this index exists.
    await $`git clone --bare ${folder} ${bare}`.quiet();
    await $`git -C ${bare} update-server-info`.quiet();
    await $`docker exec ${container} rm -rf /git/home/${name}`.quiet();
    await $`docker exec ${container} mkdir -p /git/home`.quiet();
    await $`docker cp ${bare} ${container}:/git/home/${name}`.quiet();
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}

/**
 * A second machine with a Docker of its own, on which Periphery starts as on one that joins. Its Docker
 * knows nothing of the one that has Komodo. `images` are taken from there.
 */
export async function startMachine(name: string, images: string[]) {
  const container = `dentest-${name}`;
  // Docker in Docker puts an empty /tmp of its own over that of the computer.
  const folder = await mkdtemp("/var/tmp/dentest-");
  const root = join(folder, "komodo");
  const certificates = join(folder, "certificates");
  const run = join(folder, "run");
  await $`mkdir -p ${root} ${certificates} ${run}`;
  await $`docker run -d --privileged --name ${container} --network ${komodoNetwork} -v ${folder}:${folder} -v ${run}:/var/run -v /etc/ssl/certs:/etc/ssl/certs:ro docker:dind dockerd --host=unix:///var/run/docker.sock`.quiet();
  const socket = `unix://${run}/docker.sock`;
  const own = { ...process.env, DOCKER_HOST: socket };
  await until(
    "the second Docker",
    async () =>
      (await $`docker info`.env(own).quiet().nothrow()).exitCode === 0,
    60,
  );
  for (const one of [image, ...images]) {
    await $`docker image inspect ${one} || docker pull ${one}`.quiet();
    await $`docker save -o ${folder}/image.tar ${one}`.quiet();
    await $`docker load -i ${folder}/image.tar`.env(own).quiet();
  }
  const addressOf = async (one: string) =>
    (
      await $`docker inspect ${project}-${one}-1 --format ${"{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}"}`.text()
    ).split(" ")[0]!;
  const place = {
    root,
    container: "snakeden-periphery",
    certificates,
    patienceMs: 90_000,
  };
  return {
    place,
    /** Runs a command in its Docker. */
    docker: async (...args: string[]) =>
      (await $`docker ${args}`.env(own).quiet()).stdout.toString().trim(),
    /** Does what the helper does there, for a server that Komodo has already. */
    async connect(access: KomodoAccess) {
      const coreUrl = `http://${await addressOf("core")}:9120`;
      const before = process.env.DOCKER_HOST;
      process.env.DOCKER_HOST = socket;
      try {
        await startPeriphery({ ...access, coreUrl }, place);
      } finally {
        if (before === undefined) delete process.env.DOCKER_HOST;
        else process.env.DOCKER_HOST = before;
      }
      const hosts = `echo ${await addressOf("git")} git >> /etc/hosts`;
      await $`docker exec ${place.container} sh -c ${hosts}`.env(own).quiet();
    },
    async stop() {
      await $`docker rm -f -v ${container}`.quiet().nothrow();
      // Much of it belongs to root.
      await $`docker run --rm -v /var/tmp:/host ${image} rm -rf /host/${folder.split("/").at(-1)!}`
        .quiet()
        .nothrow();
    },
  };
}

/** An app that somebody started by hand, which Komodo only sees running. */
async function startOutsideKomodo() {
  const file = Buffer.from(
    compose("by-hand", `  whoami:\n    image: ${image}\n    ${web}\n`),
  );
  await $`docker compose -f - up -d < ${file}`.quiet();
}

async function createResources(client: TestKomodo["client"]) {
  const run = async (update: Promise<unknown>) => {
    const done = (await update) as Types.Update;
    if (!done.success) {
      throw new Error(done.logs.map((log) => log.stderr).join("\n"));
    }
  };

  // Nothing listens there, so Komodo reports this server as unreachable.
  await client.write("CreateServer", {
    name: "cloud",
    config: { address: "http://127.0.0.1:9", enabled: true },
  });

  for (const [name, file_contents] of Object.entries(files)) {
    await client.write("CreateStack", {
      name,
      config: {
        server_id: "home",
        project_name: `dentest-${name}`,
        file_contents,
        auto_pull: false,
      },
    });
  }
  // Komodo looks after itself here, like many people set it up.
  await client.write("CreateStack", {
    name: "komodo",
    config: {
      server_id: "home",
      project_name: project,
      file_contents: infrastructure,
    },
  });
  const deployed = Object.keys(files).filter((name) => name !== "missing");
  await Promise.all(
    deployed.map((stack) =>
      run(client.execute_and_poll("DeployStack", { stack })),
    ),
  );
  await run(client.execute_and_poll("StopStack", { stack: "paperless" }));

  await client.write("CreateDeployment", {
    name: "notes",
    config: {
      server_id: "home",
      custom_name: "dentest-notes",
      image: { type: "Image", params: { image } },
      network: "bridge",
      command: "python -m http.server 80",
      extra_args: ["--init"],
      labels: "homepage.name=Notes\nhomepage.icon=mdi-note",
    },
  });
  await run(client.execute_and_poll("Deploy", { deployment: "notes" }));

  await client.write("CreateProcedure", {
    name: "nightly-restart",
    config: {
      schedule_format: Types.ScheduleFormat.Cron,
      schedule: "0 0 4 * * *",
      stages: [
        {
          name: "Wait a moment",
          enabled: true,
          executions: [
            {
              enabled: true,
              execution: { type: "Sleep", params: { duration_ms: 1500 } },
            },
          ],
        },
        {
          name: "Restart clock",
          enabled: true,
          executions: [
            {
              enabled: true,
              execution: { type: "RestartStack", params: { stack: "clock" } },
            },
          ],
        },
      ],
    },
  });
  await client.write("CreateAction", {
    name: "tidy-up",
    config: {
      schedule: "every day at 3am",
      schedule_enabled: false,
      file_contents: `console.log("Nothing to tidy");`,
    },
  });
  await client.write("CreateAction", {
    name: "check-certificates",
    config: {
      file_contents: `throw new Error("The certificate ends in 3 days");`,
    },
  });
  await client.execute_and_poll("RunAction", { action: "check-certificates" });
  await client.write("CreateProcedure", {
    name: "weekly-check",
    config: {
      stages: [
        {
          name: "Certificates",
          enabled: true,
          executions: [
            {
              enabled: true,
              execution: {
                type: "RunAction",
                params: { action: "check-certificates", args: {} },
              },
            },
          ],
        },
      ],
    },
  });

  await client.write("CreateRepo", {
    name: "config",
    config: {
      git_provider: `git`,
      git_https: false,
      repo: "home/config",
      branch: "main",
    },
  });
  await client.write("CreateResourceSync", {
    name: "home-config",
    config: { linked_repo: "config", resource_path: ["komodo"] },
  });
}

export async function until(
  what: string,
  check: () => Promise<boolean>,
  seconds = 20,
): Promise<void> {
  const end = Date.now() + seconds * 1000;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Waited too long for ${what}.`);
    await Bun.sleep(300);
  }
}

if (import.meta.main) {
  if (process.argv[2] === "down") {
    await stopKomodo();
  } else if (process.argv[2] === "up") {
    const { url, key, secret } = await startKomodo();
    console.log(
      `KOMODO_URL=${url}\nKOMODO_KEY=${key}\nKOMODO_SECRET=${secret}`,
    );
  } else {
    console.error("Use: bun scripts/test-komodo.ts up|down");
    process.exit(1);
  }
}
