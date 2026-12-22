// Takes over a real Komodo and updates it, in Docker. It needs a few minutes, so it runs only with
// SETUP_TEST=1. Everything made here is called "updatetest-...".
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { $ } from "bun";
import {
  exists,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { containersOf, markApplied, up, upToDate } from "./compose.ts";
import { findExisting, komodoOf, proxyOf } from "./existing.ts";
import { host as realHost } from "./host.ts";
import { startPart } from "./install.ts";
import { komodoFile, peripheryFile, secretFiles, versions } from "./layout.ts";
import { newSecret, readSecrets, writeSecrets } from "./secrets.ts";
import {
  backupBeforeTakeover,
  checkTakeover,
  takeOverStep,
} from "./takeover.ts";
import type { Host, JoinAnswers, NewAnswers, Part, Setup } from "./types.ts";
import { updatePart } from "./update.ts";

const project = "updatetest-komodo";
const joinedProject = "updatetest-joined";
const network = "updatetest-proxy";
const core = `${project}-core-1`;
const [oldVersion, newVersion] = ["2.3.4", "2.4.0"];

/** Other Komodos and Traefiks can run on this computer, for example those of other tests. */
const only = (name: string): Host => ({
  run: (command, options) =>
    realHost.run(
      command[1] === "ps" && !command.some((word) => word.includes(name))
        ? [...command, "--filter", `label=com.docker.compose.project=${name}`]
        : command,
      options,
    ),
});
const host = only(project);

let folder: string;
/** Where the person had their Compose file before. */
let old: string;
let path: string;
const update = (patience?: number) =>
  updatePart("komodo", {
    folder,
    host,
    refresh: async () => {},
    patience,
  });

function compose(version: string): string {
  const setup = {
    answers: {
      machine: "Cloud server",
      domain: "example.com",
      certificates: {},
      versions: { komodo: version },
    } as unknown as NewAnswers,
    folder,
    timezone: "Etc/UTC",
  } as Setup;
  return komodoFile(setup, { entrypoint: "websecure", network })
    .replace("name: komodo\n", `name: ${project}\n`)
    .replace(/mongo:8\.\d.*/, "mongo:8.0")
    .replace("- /etc/komodo:", `- ${folder}/etc-komodo:`);
}

async function ask<T>(
  kind: "read" | "write",
  type: string,
  params = {},
): Promise<T> {
  const { KOMODO_KEY = "", KOMODO_SECRET = "" } = await readSecrets(
    folder,
    secretFiles.den,
  );
  const address =
    await $`docker inspect -f ${`{{(index .NetworkSettings.Networks "${network}").IPAddress}}`} ${core}`.text();
  const response = await fetch(
    `http://${address.trim()}:9120/${kind}/${type}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Api-Key": KOMODO_KEY,
        "X-Api-Secret": KOMODO_SECRET,
      },
      body: JSON.stringify(params),
    },
  );
  if (!response.ok) throw new Error(await response.text());
  return response.json() as Promise<T>;
}

const version = async () =>
  (await $`docker exec ${core} curl -s localhost:9120/version`.text()).trim();
const variable = async () =>
  (await ask<{ value: string }>("read", "GetVariable", { name: "KEPT" })).value;
const servers = async () =>
  (
    await ask<{ name: string; info: { state: string } }[]>(
      "read",
      "ListServers",
    )
  ).map(({ name, info }) => `${name}: ${info.state}`);
/** Changes when a container is made again or starts again. */
const lives = async () =>
  (await containersOf(realHost, project))
    .map(({ Id, State }) => `${Id} ${State.StartedAt}`)
    .sort();

async function expectOldKomodo() {
  expect(await version()).toBe(oldVersion);
  expect(await variable()).toBe("still here");
  expect(await servers()).toEqual(["Cloud server: Ok"]);
  expect(await exists(join(folder, "applied/komodo.update.json"))).toBe(false);
}

/** Pulls the plug when the update says this line. */
async function interrupt(part: Part, line: string) {
  const script = join(folder, "update.ts");
  await Bun.write(
    script,
    `import { updatePart } from ${JSON.stringify(join(import.meta.dir, "update.ts"))};
await updatePart("${part}", { folder: ${JSON.stringify(folder)}, say: console.log, refresh: async () => {} });`,
  );
  const child = Bun.spawn([process.execPath, script], { stdout: "pipe" });
  let output = "";
  for await (const chunk of child.stdout) {
    output += Buffer.from(chunk).toString();
    if (output.includes(line)) child.kill("SIGKILL");
  }
  await child.exited;
  expect(output).toContain(line);
}

async function lockIsOld() {
  const longAgo = new Date(Date.now() - 120_000);
  await utimes(join(folder, "update.lock"), longAgo, longAgo);
}

async function until(what: string, check: () => Promise<boolean>) {
  const end = Date.now() + 120_000;
  while (!(await check().catch(() => false))) {
    if (Date.now() > end) throw new Error(`Waited too long for ${what}`);
    await Bun.sleep(1000);
  }
}

async function cleanUp() {
  const ids = [
    ...(await containersOf(realHost, project)),
    ...(await containersOf(realHost, joinedProject)),
  ].map(({ Id }) => Id);
  if (ids.length > 0) await $`docker rm -fv ${ids}`.quiet();
  for (const name of ["keys", "mongo-data", "mongo-config"]) {
    await $`docker volume rm -f ${project}_${name}`.quiet().nothrow();
  }
  await $`docker volume rm -f ${joinedProject}_keys`.quiet().nothrow();
  await $`docker network rm ${project}_default ${network}`.quiet().nothrow();
}

/** A machine that has only Periphery, which connects to the Komodo of this test. */
const joined = {
  folder: "",
  path: "",
  file: (version: string, komodo = core) =>
    `${peripheryFile(
      {
        answers: { machine: "Attic", komodoUrl: `ws://${komodo}:9120` },
        folder: joined.folder,
        timezone: "Etc/UTC",
      } as Setup<JoinAnswers>,
      version,
    )
      .replace("name: komodo\n", `name: ${joinedProject}\n`)
      .replace("- /etc/komodo:", `- ${joined.folder}/etc-komodo:`)}
networks:
  default: { name: ${network}, external: true }
`,
  update: (patience: number) =>
    updatePart("komodo", {
      folder: joined.folder,
      host: only(joinedProject),
      refresh: async () => {},
      patience,
    }),
  works: () =>
    until("Attic", async () => (await servers()).includes("Attic: Ok")),
  image: async () =>
    (await containersOf(realHost, joinedProject))[0]?.Config.Image,
};

describe.skipIf(!process.env.SETUP_TEST)("a real Komodo", () => {
  beforeAll(async () => {
    await cleanUp();
    await $`docker network create ${network}`.quiet();
    folder = await mkdtemp(join(tmpdir(), "updatetest-"));
    old = join(folder, "stacks/komodo");
    path = join(folder, "repo/cloud-server/komodo/compose.yaml");
    await Promise.all(
      [old, dirname(path), join(folder, "secrets/apps")].map((path) =>
        mkdir(path, { recursive: true }),
      ),
    );
    await writeSecrets(folder, "answers.env", {
      SNAKEDEN_MACHINE: "Cloud server",
    });
    const password = newSecret();
    await writeSecrets(folder, secretFiles.database, {
      MONGO_INITDB_ROOT_USERNAME: "komodo",
      MONGO_INITDB_ROOT_PASSWORD: password,
    });
    // The way a person writes it: relative paths, a .env, and no name.
    await Bun.write(
      join(old, "core.env"),
      `KOMODO_DATABASE_USERNAME=komodo\nKOMODO_DATABASE_PASSWORD=${password}\nKOMODO_INIT_ADMIN_PASSWORD=a$b"c\n`,
    );
    await Bun.write(join(old, ".env"), "ZONE=Etc/UTC\n");
    await Bun.write(
      join(old, "compose.yaml"),
      compose(oldVersion)
        .replace(/^name: .*\n/m, "")
        .replaceAll("TZ: Etc/UTC", "TZ: ${ZONE}")
        .replace(`${folder}/${secretFiles.komodo}`, "./core.env")
        .replace(`${folder}/etc-komodo:`, "./work:"),
    );
    await $`docker compose -p ${project} up -d --wait`.cwd(old).quiet();
    await until("Komodo", async () => (await version()) === oldVersion);
    const made =
      await $`docker exec ${core} km create api-key --for admin den`.text();
    await writeSecrets(folder, secretFiles.den, {
      KOMODO_KEY: /\bK[-_]\w+/.exec(made)![0],
      KOMODO_SECRET: /\bS[-_]\w+/.exec(made)![0],
    });
    await ask("write", "CreateVariable", { name: "KEPT", value: "still here" });
    await until(
      "Periphery",
      async () => (await servers())[0] === "Cloud server: Ok",
    );
  }, 240_000);

  afterAll(async () => {
    await cleanUp();
    for (const made of [folder, joined.folder]) {
      if (made) await rm(made, { recursive: true, force: true });
    }
  }, 120_000);

  test("moves into the config repo without a container noticing", async () => {
    const before = await lives();
    const { komodo } = await findExisting(host, folder);
    expect(komodo).toMatchObject({ part: "komodo", project, ours: false });
    expect(await komodoOf(komodo!, host)).toEqual({
      core,
      url: `http://${core}:9120`,
      network,
    });

    const takeover = await checkTakeover(komodo!, { host, folder, path });
    if ("why" in takeover) throw new Error(takeover.why);
    expect(takeover.content).toContain(`${old}/core.env`);
    expect(takeover.content).toContain("# Works without IPv6 too.");
    expect(takeover.values).toBe("ZONE=Etc/UTC\n");

    const backup = await backupBeforeTakeover(komodo!, { host, folder });
    expect(await exists(join(backup, "keys/core.key"))).toBe(true);

    await Bun.write(path, takeover.content);
    await Bun.write(
      join(folder, "secrets/komodo.compose.env"),
      takeover.values!,
    );
    await markApplied(folder, "komodo", path);
    expect((await findExisting(host, folder)).komodo?.ours).toBe(true);
    expect(await upToDate(host, path)).toBe(true);
    expect(await update()).toEqual({ outcome: "nothing" });
    expect(await lives()).toEqual(before);
  }, 120_000);

  test("goes back with all its data when the new version fails", async () => {
    // Komodo 2.4 starts and rewrites the database and the keys, but its server never comes back.
    const content = await Bun.file(path).text();
    await Bun.write(
      path,
      content
        .replaceAll(oldVersion, newVersion)
        .replace(
          'PERIPHERY_CONNECT_AS: "Cloud server"',
          'PERIPHERY_CONNECT_AS: "Someone else"',
        ),
    );
    expect(await update(45)).toEqual({
      outcome: "undone",
      from: oldVersion,
      to: newVersion,
      reason: "Komodo can't reach its server Cloud server any more.",
    });
    await expectOldKomodo();
    await Bun.write(path, content);
    expect(await upToDate(host, path)).toBe(true);
  }, 400_000);

  test("goes back after an interruption", async () => {
    const content = await Bun.file(path).text();
    await Bun.write(path, content.replaceAll(oldVersion, newVersion));
    await interrupt("komodo", "Start Komodo 2.4.0");
    await expect(update()).rejects.toThrow("Another update is running");
    await lockIsOld();
    expect(await update()).toEqual({
      outcome: "undone",
      from: oldVersion,
      to: newVersion,
      reason: "The update was interrupted.",
    });
    await expectOldKomodo();
  }, 400_000);

  test("a normal setup run repairs an interrupted update and keeps the version", async () => {
    // The config repo has the new version, and now a new setting too.
    const content = await Bun.file(path).text();
    await Bun.write(
      path,
      content.replace(
        'KOMODO_LOCAL_AUTH: "true"',
        'KOMODO_LOCAL_AUTH: "true"\n      KOMODO_TITLE: New',
      ),
    );
    await interrupt("komodo", "Stop Komodo");
    await lockIsOld();
    const step = startPart(
      { answers: {}, folder, host, say: () => {} } as unknown as Setup,
      "komodo",
      "cloud-server/komodo/compose.yaml",
      "Start Komodo",
    );
    expect(await step.needed()).toEqual([
      "Finish the interrupted update of Komodo",
    ]);
    await step.apply();
    expect(await step.needed()).toEqual([]);
    await until(
      "Periphery",
      async () => (await servers())[0] === "Cloud server: Ok",
    );
    await expectOldKomodo();
    expect(await $`docker exec ${core} printenv KOMODO_TITLE`.text()).toBe(
      "New\n",
    );

    // As if the run was killed before it could write down what it started.
    await rm(join(folder, "applied/komodo.yaml"));
    expect(await step.needed()).toHaveLength(1);
    const before = await lives();
    await step.apply();
    expect(await lives()).toEqual(before);
  }, 400_000);

  test("a machine that joined goes back when it can't log in", async () => {
    joined.folder = await mkdtemp(join(tmpdir(), "updatetest-"));
    joined.path = join(joined.folder, "repo/attic/komodo/compose.yaml");
    const { private_key } = await ask<{ private_key: string }>(
      "write",
      "CreateOnboardingKey",
      { name: "attic" },
    );
    await writeSecrets(joined.folder, "answers.env", {
      SNAKEDEN_MACHINE: "Attic",
    });
    await writeSecrets(joined.folder, secretFiles.periphery, {
      PERIPHERY_ONBOARDING_KEY: private_key,
    });
    await mkdir(dirname(joined.path), { recursive: true });
    await Bun.write(joined.path, joined.file(oldVersion));
    await up(realHost, joined.path);
    await markApplied(joined.folder, "komodo", joined.path);
    await joined.works();

    await Bun.write(joined.path, joined.file(newVersion, "nobody.invalid"));
    expect(await joined.update(30)).toEqual({
      outcome: "undone",
      from: oldVersion,
      to: newVersion,
      reason: expect.stringContaining("Failed to connect"),
    });
    expect(await joined.image()).toEndWith(`:${oldVersion}`);
    await joined.works();
  }, 400_000);

  test("updates and keeps its data", async () => {
    expect(await update()).toEqual({
      outcome: "updated",
      from: oldVersion,
      to: newVersion,
    });
    expect(await version()).toBe(newVersion);
    expect(await variable()).toBe("still here");
    expect(await servers()).toContain("Cloud server: Ok");
    expect(await update()).toEqual({ outcome: "nothing" });
    expect(await upToDate(host, path)).toBe(true);
    // One from the takeover, and one from each update.
    expect(await readdir(join(folder, "backups/komodo"))).toHaveLength(4);
  }, 400_000);

  test("then updates the machine that joined", async () => {
    await joined.works();
    await Bun.write(joined.path, joined.file(newVersion));
    expect(await joined.update(90)).toMatchObject({ outcome: "updated" });
    expect(await joined.image()).toEndWith(`:${newVersion}`);
    await joined.works();
  }, 400_000);

  test("refuses an older version and changes nothing", async () => {
    const before = await lives();
    const content = await Bun.file(path).text();
    await Bun.write(path, content.replaceAll(newVersion, oldVersion));
    await expect(update()).rejects.toThrow("An older Komodo can't read");
    expect(await lives()).toEqual(before);
    expect(await readdir(join(folder, "backups/komodo"))).toHaveLength(4);
  }, 60_000);
});

describe.skipIf(!process.env.SETUP_TEST)("a real Traefik", () => {
  const name = "updatetest-traefik";
  const image = "updatetest/traefik";
  const url = "https://git.example.com/me/config";
  const file = "cloud-server/traefik/compose.yaml";
  /** Git finds the address of the config repo in a folder of this test. */
  const host: Host = {
    run: ([program = "", ...rest], options) =>
      program === "git"
        ? realHost.run(
            [
              program,
              "-c",
              `url.${join(folder, "remote.git")}.insteadOf=${url}`,
              ...rest,
            ],
            options,
          )
        : only(name).run([program, ...rest], options),
  };
  const update = (refresh?: () => Promise<void>) =>
    updatePart("traefik", { folder, host, patience: 20, refresh });
  const asItIs = async () => {};
  const certificates = () => join(old, "acme.json");
  const running = async () => {
    const [container] = await containersOf(realHost, name);
    return `${container!.Config.Image} ${container!.State.Running}`;
  };
  const cleanUp = async () => {
    const ids = (await containersOf(realHost, name)).map(({ Id }) => Id);
    if (ids.length > 0) await $`docker rm -fv ${ids}`.quiet();
    await $`docker network rm ${name}_default`.quiet().nothrow();
    await $`docker image rm ${image}:v1 ${image}:v2`.quiet().nothrow();
  };

  beforeAll(async () => {
    await cleanUp();
    const known = `traefik:${versions.traefik}`;
    await $`docker image inspect ${known} || docker pull ${known}`.quiet();
    // Two names for one image, so that nothing has to be downloaded.
    for (const tag of ["v1", "v2"]) {
      await $`docker tag ${known} ${image}:${tag}`;
    }
    folder = await mkdtemp(join(tmpdir(), "updatetest-"));
    old = join(folder, "stacks/traefik");
    path = join(folder, "repo", file);
    await mkdir(old, { recursive: true });
    await $`git init --quiet --bare -b main ${join(folder, "remote.git")}`;
    await writeSecrets(folder, "answers.env", {
      SNAKEDEN_MACHINE: "Cloud server",
    });
    await writeFile(certificates(), '{"mine":1}', { mode: 0o600 });
    await Bun.write(
      join(old, "compose.yaml"),
      `services:
  traefik:
    image: ${image}:v1
    restart: unless-stopped
    command:
      - --providers.docker=true
      - --entrypoints.websecure.address=:443
      - --entrypoints.websecure.http.tls.certresolver=main
      - --certificatesresolvers.main.acme.storage=/acme.json
    ports: ["127.0.0.1:28443:443"]
    volumes:
      - ./acme.json:/acme.json
      - /var/run/docker.sock:/var/run/docker.sock:ro
`,
    );
    await $`docker compose -p ${name} up -d`.cwd(old).quiet();
  }, 60_000);

  afterAll(async () => {
    await cleanUp();
    if (folder) await rm(folder, { recursive: true, force: true });
  }, 60_000);

  test("moves into the config repo", async () => {
    const { traefik } = await findExisting(host, folder);
    expect(await proxyOf(traefik!, host)).toEqual({
      entrypoint: "websecure",
      network: `${name}_default`,
    });
    const before = await running();
    const setup = {
      answers: { repo: url, repoToken: "a-token" },
      folder,
      host,
    } as Setup;
    await writeSecrets(folder, secretFiles.repo, { REPO_TOKEN: "a-token" });
    const step = takeOverStep(setup, traefik!, file);
    expect(await step.needed()).toHaveLength(1);
    await step.apply();
    expect(await step.needed()).toEqual([]);
    expect(await running()).toBe(before);

    const [backup] = await readdir(join(folder, "backups/traefik"));
    expect(
      await Bun.file(
        join(folder, "backups/traefik", backup!, "certificates-1.json"),
      ).text(),
    ).toBe('{"mine":1}');
    expect(
      await $`git -C ${join(folder, "remote.git")} show main:${file}`.text(),
    ).toContain(certificates());
    expect((await findExisting(host, folder)).traefik?.ours).toBe(true);
    // The config repo is up to date, and so is the container.
    expect(await update()).toEqual({ outcome: "nothing" });
  }, 60_000);

  test("starts again after an interruption while its data is copied", async () => {
    const content = await Bun.file(path).text();
    await Bun.write(path, content.replace(":v1", ":v2"));
    await interrupt("traefik", "Stop Traefik");
    await lockIsOld();
    expect(await update(asItIs)).toMatchObject({
      outcome: "undone",
      from: "v1",
    });
    expect(await running()).toBe(`${image}:v1 true`);
    await Bun.write(path, content);
  }, 120_000);

  test("goes back when the new version doesn't stay up", async () => {
    const content = await Bun.file(path).text();
    await Bun.write(
      path,
      content
        .replace(":v1", ":v2")
        .replace(
          "- --providers.docker=true",
          "- --providers.docker=true\n      - --no.such.option=1",
        ),
    );
    expect(await update(asItIs)).toMatchObject({
      outcome: "undone",
      from: "v1",
      to: "v2",
    });
    expect(await running()).toBe(`${image}:v1 true`);
    expect(await Bun.file(certificates()).text()).toBe('{"mine":1}');
    expect((await stat(certificates())).mode & 0o777).toBe(0o600);
    await Bun.write(path, content);
  }, 120_000);

  test("gets the newest config repo and updates", async () => {
    const work = join(folder, "work");
    await $`git clone --quiet ${join(folder, "remote.git")} ${work}`.quiet();
    const content = await Bun.file(join(work, file)).text();
    await Bun.write(join(work, file), content.replace(":v1", ":v2"));
    await $`git -c user.name=Me -c user.email=me@example.com commit --quiet -am ${"Update Traefik"}`.cwd(
      work,
    );
    await $`git push --quiet`.cwd(work).quiet();
    expect(await update()).toEqual({
      outcome: "updated",
      from: "v1",
      to: "v2",
    });
    expect(await running()).toBe(`${image}:v2 true`);
  }, 120_000);
});
