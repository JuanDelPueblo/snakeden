// Installs, updates, takes back and removes an app in a real Komodo, through the same requests that a
// browser sends. It takes several minutes, so it only runs with KOMODO_TEST=1.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { $ } from "bun";
import type { Types } from "komodo_client";
import {
  addHouse,
  addSetup,
  diaryFile,
  diaryImage,
  houseFiles,
  peripheryFiles,
  pushDiaryImage,
  serveRepo,
  setupFiles,
  setupNetworks,
  startKomodo,
  stopKomodo,
  testData,
  startMachine,
  type TestKomodo,
  until,
} from "../../../scripts/test-komodo.ts";
import { startDen } from "../../core/den.ts";
import {
  type AppData,
  type AppInstalls,
  type DataDriver,
  type FolderJob,
  gitFile,
  Problem,
} from "../../core/drivers.ts";
import type { Api } from "../../core/http.ts";
import { MachineList } from "../../core/machine-list.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import type { Operation } from "../../core/types.ts";
import { appsApi } from "../../features/apps/api.ts";
import { installApi } from "../../features/apps/install/api.ts";
import type { Context } from "../../features/apps/install/context.ts";
import { dump } from "../../features/apps/install/fake-systems.ts";
import { Records } from "../../features/apps/install/records.ts";
import type {
  AnswerMistake,
  InstallForm,
  InstallPlan,
  Removal,
} from "../../features/apps/install/shared.ts";
import { configApi } from "../../features/config/api.ts";
import { fakeGithub, token } from "../github/fake-github.ts";
import { githubDriver } from "../github/index.ts";
import { peripheryKey } from "../../helper/periphery.ts";
import { translateSync } from "./config.ts";
import { komodoDriver } from "./index.ts";
import { helperPrefix, nameOf } from "./jobs.ts";
import { ownSync } from "./layout.ts";
import type { MachineEntry } from "./read.ts";
import { komodoServers } from "./servers.ts";

const machines: MachineEntry[] = [
  { id: "home", name: "Home server", komodoServer: "home" },
];

/** Files that jobs and apps make belong to root, so a container has to look at them. */
const files = "dentest-files";
const shell = async (script: string) =>
  (await $`docker exec ${files} sh -c ${script}`.quiet()).stdout
    .toString()
    .trim();

/** The files that Komodo has on the machine belong to root too. */
const onKomodo = async (script: string) =>
  (
    await $`docker exec dentest-komodo-periphery-1 sh -c ${script}`.quiet()
  ).stdout
    .toString()
    .trim();

/** Keeps the data of each app in a folder of its own, and copies it where ZFS would take a snapshot. */
function copyingStorage(): DataDriver {
  const place = `${testData}/tank`;
  const copies = `${testData}/copies`;
  const nameIn = ({ id }: AppData) => id.split("/")[1]!;
  const dataOf = async (name: string): Promise<AppData | undefined> => {
    const stamp = await shell(
      `cat ${copies}/${name}/stamp 2>/dev/null || true`,
    );
    return stamp
      ? { id: `tank/${name}`, path: `${place}/${name}`, stamp }
      : undefined;
  };
  const measure = async (path: string) => ({
    usedBytes: Number(await shell(`du -sk ${path} | cut -f 1`)) * 1024,
    freeBytes: 1e12,
  });
  return {
    id: "copies",
    name: "Storage",
    dataOf: "home",
    async run(report, signal) {
      report({ connection: { state: "connected" } });
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
    },
    dataPlaces: async () => [{ id: "tank", path: place, freeBytes: 1e12 }],
    async makeData(_place, name, mark) {
      const known = await dataOf(name);
      if (known) return known;
      await shell(
        `mkdir -p ${place}/${name} ${copies}/${name} && echo ${mark} > ${copies}/${name}/mark && echo ${crypto.randomUUID()} > ${copies}/${name}/stamp`,
      );
      return (await dataOf(name))!;
    },
    findData: async (name, folders) => {
      const data = await dataOf(name);
      const isUsed = folders.some((one) => one.startsWith(`${data?.path}/`));
      return isUsed ? data : undefined;
    },
    measureData: (data) => measure(data.path),
    async deleteData(data, mark) {
      const own = `${copies}/${nameIn(data)}`;
      if ((await shell(`cat ${own}/mark`)) !== mark) {
        throw new Problem("It has another mark.", 409);
      }
      await shell(`rm -rf ${data.path} ${own}`);
    },
    async takeSnapshot(data, name) {
      const own = `${copies}/${nameIn(data)}`;
      await shell(`cp -a ${data.path} ${own}/${name}`);
    },
    hasSnapshot: async (data, name) =>
      (await shell(`ls ${copies}/${nameIn(data)}`)).split("\n").includes(name),
    openSnapshot: async (data, name) => `${copies}/${nameIn(data)}/${name}`,
    closeSnapshot: async () => {},
    deleteSnapshot: async (data, name) => {
      await shell(`rm -rf ${copies}/${nameIn(data)}/${name}`);
    },
  };
}

type Reply<T> = T & { problem?: string; mistakes?: AnswerMistake[] };

/** A den with its real server side, whose repository is a fake GitHub and whose Komodo is real. */
async function startHouse(
  komodo: TestKomodo,
  name: string,
  declares: "each app" | "all apps" | "nothing",
  storage?: DataDriver,
  joined: MachineEntry[] = [],
) {
  const repo = { name: `home/${name}`, provider: "git" };
  const github = await fakeGithub(
    repo.name,
    declares === "nothing" ? setupFiles : houseFiles(name, declares),
    (folder) => serveRepo(folder, name),
  );
  if (declares === "nothing") await addSetup(komodo, name);
  else await addHouse(komodo, name, declares);
  const database = openTestDatabase();
  const stopping = new AbortController();
  const list = new MachineList(
    [...machines, ...joined].map((one) => ({ ...one, system: "debian" })),
  );
  const apps = komodoDriver({ ...komodo, machines: list.entries, repo });
  const git = githubDriver(
    { repo: repo.name, token, bot: "renovate[bot]", database, api: github.api },
    50,
  );
  const den = startDen(
    {
      machines: list,
      drivers: [apps, git, ...(storage ? [storage] : [])],
      database,
    },
    stopping.signal,
  );
  /** Everything that any browser has ever been sent. */
  let sent = "";
  den.state.subscribe((json) => (sent += json));
  const records = new Records(database, den.state);
  records.follow(stopping.signal);
  const context: Context = {
    den,
    records,
    ask: async () => 200,
    patience: { forMs: 1000, everyMs: 100 },
  };
  const routes: Api = {
    ...appsApi(den, context),
    ...configApi(den),
    ...installApi(context),
  };
  const ask = async <T>(path: string, body?: object): Promise<Reply<T>> => {
    const [route = ""] = path.split("?");
    const request = new Request(`http://den${path}`, {
      ...(body && { method: "POST", body: JSON.stringify(body) }),
    });
    const handler = routes[route as keyof Api]!;
    try {
      const answer = await (body ? handler.POST! : handler.GET!)(
        request,
        undefined as never,
      );
      const text = await answer.text();
      sent += text;
      return (text ? JSON.parse(text) : {}) as Reply<T>;
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      sent += error.message;
      return { problem: error.message } as Reply<T>;
    }
  };
  const stateOf = () => den.state.read();
  await until("the den to know its apps", async () =>
    stateOf().apps.some(
      ({ id, removable }) => removable || id === "home/snakeden",
    ),
  );
  return {
    komodo,
    github,
    database,
    installs: apps.installs!,
    ask,
    file: (path: string) => github.file(path).catch(() => undefined),
    app: (id: string) => stateOf().apps.find((one) => one.id === id),
    install: (id: string) => stateOf().installs.find((one) => one.id === id),
    machine: (machineId = "home") =>
      stateOf().machines.find((one) => one.id === machineId),
    config: () => stateOf().configSources.find(({ id }) => id === name),
    sent: () => sent,
    /** Runs something to its end. */
    async run(path: string, body: object): Promise<Operation> {
      const started = await ask<Operation>(path, body);
      if (!started.steps) throw new Error(JSON.stringify(started));
      for (;;) {
        const now = stateOf().operations.find(({ id }) => id === started.id);
        if (now && now.status !== "running") return now;
        await Bun.sleep(100);
      }
    },
    /** The bot proposes a version, and the den finds it. */
    async propose(
      number: number,
      appId: string,
      path: string,
      version: string,
    ) {
      const text = (await github.file(path)).replace(
        /(dentest-diary:)[\d.]+/,
        `$1${version}`,
      );
      await github.propose(number, { files: { [path]: text } });
      await git
        .acceptUpdate(
          { id: `${repo.name}#0`, commit: "", files: [] },
          { step: () => {} },
        )
        .catch(() => {});
      await until("the version", async () =>
        Boolean(stateOf().apps.find(({ id }) => id === appId)?.updates?.length),
      );
      return stateOf().apps.find(({ id }) => id === appId)!.updates![0]!;
    },
    async stop() {
      stopping.abort();
      await github.stop();
    },
  };
}
type House = Awaited<ReturnType<typeof startHouse>>;

/** Which containers of this test there are and since when, without those of the app under test. */
async function othersOnMachine(own: string) {
  const ids = (await $`docker ps -aq --no-trunc`.text()).trim().split("\n");
  const lines =
    await $`docker inspect ${ids} --format ${"{{.Name}} {{.Id}} {{.State.StartedAt}}"}`
      .nothrow()
      .text();
  return (
    lines
      .trim()
      .split("\n")
      // One of the homelab fails on purpose and starts again all the time.
      .filter(
        (line) =>
          // Something else may use the same Docker meanwhile.
          line.startsWith("/dentest-") &&
          !line.startsWith(`/${own}-`) &&
          !line.startsWith("/dentest-crashing-"),
      )
      .sort()
  );
}

const inspect = async (container: string, format: string) =>
  (
    await $`docker inspect ${container} --format ${format}`.quiet().nothrow()
  ).stdout
    .toString()
    .trim();

const helpersLeft = async ({ client }: TestKomodo) => ({
  stacks: (await client.read("ListStacks", { limit: 0 }))
    .map(({ name }) => name)
    .filter((name) => name.startsWith(helperPrefix)),
  containers: (
    await $`docker ps -aq --filter name=^${helperPrefix}`.text()
  ).trim(),
});

const emptyData = () =>
  $`docker run --rm -v /tmp:/host python:3-alpine rm -rf /host/dentest-data`.quiet();

async function start(world: "homelab" | "nothing"): Promise<TestKomodo> {
  const komodo = await startKomodo(world);
  await emptyData();
  await $`docker run -d --init --name ${files} -v ${testData}:${testData} python:3-alpine sleep infinity`.quiet();
  await pushDiaryImage("1.0");
  await pushDiaryImage("2.0", "RUN touch /broken");
  return komodo;
}

async function stop() {
  await stopKomodo();
  await emptyData();
}

const diary = {
  machine: "home",
  name: "dentest-diary",
  compose: diaryFile("1.0"),
  address: "diary.example.com",
  opens: { service: "diary", port: 80 },
};
const id = "home/dentest-diary";
const container = "dentest-diary-diary-1";
const secret = 'long "pass"#1: word';

async function install(house: House, place: string) {
  const request = { ...diary, place, answers: { PASSWORD: secret } };
  const plan = await house.ask<InstallPlan>("/api/install/plan", request);
  expect(plan).toMatchObject({ id: expect.any(String) });
  const done = await house.run("/api/install/start", {
    ...request,
    plan: plan.id,
  });
  return { plan, done };
}

describe.skipIf(!process.env.KOMODO_TEST)("the first app of all", () => {
  let komodo: TestKomodo;
  beforeAll(async () => {
    komodo = await start("nothing");
  }, 300_000);
  afterAll(stop, 60_000);

  test("is installed next to the den, out of its reach, and removed again", async () => {
    const house = await startHouse(komodo, "house", "nothing");
    const { client } = komodo;
    const readSync = async () =>
      (await client.write("RefreshResourceSyncPending", { sync: ownSync }))
        .info;
    const others = await othersOnMachine("dentest-diary");
    try {
      const form = await house.ask<InstallForm>(
        "/api/install/site?machine=home",
      );
      expect(form).toMatchObject({
        address: "name",
        domain: "example.com",
        places: [{ path: "/srv/apps" }],
      });
      expect(form.problem).toBeUndefined();
      // Someone lets Komodo delete whatever isn't in a config of their own. That would hit the new app.
      const own = "dentest-own";
      await client.write("CreateResourceSync", {
        name: own,
        config: { delete: true, file_contents: '[[server]]\nname = "home"\n' },
      });
      const problem = async () => (await house.installs.site("home")).problem;
      expect(await problem()).toContain(`"${own}"`);
      const answers = { PASSWORD: secret };
      const early = { ...diary, place: `${testData}/apps`, answers };
      expect(
        (await house.ask<InstallPlan>("/api/install/plan", early)).problem,
      ).toContain(`"${own}"`);
      await client.write("UpdateResourceSync", {
        id: own,
        config: { delete: false, managed: true, match_tags: ["mine"] },
      });
      expect(await problem()).toBeUndefined();
      await client.write("DeleteResourceSync", { id: own });
      // Looking and planning make nothing.
      expect(await client.read("ListResourceSyncs", { limit: 0 })).toEqual([]);

      const { plan, done } = await install(house, `${testData}/apps`);
      expect(done.problem).toBeUndefined();
      expect(plan.files.map(({ path }) => path)).toEqual([
        "cloud-server/dentest-diary/compose.yaml",
        "cloud-server/dentest-diary/komodo.toml",
      ]);
      expect(plan.files[1]!.text).toContain('linked_repo = "config"');
      expect(plan.notes.join()).toContain(ownSync);

      const networks = JSON.parse(
        await inspect(container, "{{json .NetworkSettings.Networks}}"),
      ) as object;
      expect(Object.keys(networks).toSorted()).toEqual([
        "dentest-diary_default",
        setupNetworks.apps,
      ]);
      const labels = JSON.parse(
        await inspect(container, "{{json .Config.Labels}}"),
      ) as Record<string, string>;
      expect(labels).toMatchObject({
        "traefik.docker.network": setupNetworks.apps,
        "traefik.http.routers.dentest-diary.entrypoints": "websecure",
        "traefik.http.routers.dentest-diary.rule": "Host(`diary.example.com`)",
      });

      // The machine list of the den is in the same folder, and Komodo reads it without a word.
      const sync = await client.read("GetResourceSync", { sync: ownSync });
      const [repo] = await client.read("ListRepos", { limit: 0 });
      expect(sync.config).toMatchObject({
        linked_repo: repo!.id,
        resource_path: ["cloud-server"],
        delete: false,
        managed: false,
        include_resources: true,
        include_variables: false,
        include_user_groups: false,
      });
      const info = await readSync();
      expect(info?.remote_contents?.map(({ path }) => path).toSorted()).toEqual(
        ["dentest-diary/komodo.toml", "snakeden/machines.toml"],
      );
      expect(info?.remote_errors ?? []).toEqual([]);
      expect(info?.pending_error || "").toBe("");
      expect(info?.resource_updates).toEqual([]);
      const applied = (await client.execute_and_poll("RunSync", {
        sync: ownSync,
      })) as Types.Update;
      expect(applied.success).toBe(true);
      expect(await othersOnMachine("dentest-diary")).toEqual(others);

      const removal = await house.ask<Removal>(`/api/apps/removal?id=${id}`);
      const removed = await house.run("/api/apps/remove", {
        id,
        seen: removal.id,
        deleteData: true,
      });
      expect(removed.problem).toBeUndefined();
      expect(removal.files).toHaveLength(2);
      const after = await readSync();
      expect(after?.pending_error || "").toBe("");
      expect(after?.resource_updates).toEqual([]);
      expect(await house.file("cloud-server/snakeden/machines.toml")).toBe(
        setupFiles["cloud-server/snakeden/machines.toml"]!,
      );
      const stacks = await client.read("ListStacks", { limit: 0 });
      expect(stacks.map(({ name }) => name)).toEqual(["snakeden"]);
      expect(await othersOnMachine("dentest-diary")).toEqual(others);
    } finally {
      await house.stop();
    }
  }, 300_000);
});

describe.skipIf(!process.env.KOMODO_TEST)("installs in a real Komodo", () => {
  let komodo: TestKomodo;
  beforeAll(async () => {
    komodo = await start("homelab");
  }, 300_000);
  afterAll(stop, 60_000);

  test("an app is installed, updated badly, taken back and removed, with nothing else touched", async () => {
    const house = await startHouse(
      komodo,
      "folders",
      "each app",
      copyingStorage(),
    );
    const others = await othersOnMachine("dentest-diary");
    const pagesPath = `${testData}/tank/dentest-diary/pages`;
    const composePath = "home/dentest-diary/compose.yaml";
    try {
      expect(house.machine()?.capabilities).toContain("installs");
      const form = await house.ask<InstallForm>(
        "/api/install/site?machine=home",
      );
      expect(form).toMatchObject({
        address: "name",
        domain: "example.com",
        places: [{ id: "tank" }],
      });
      expect(form.problem).toBeUndefined();
      expect(form.takenNames).toEqual(
        expect.arrayContaining([
          "dentest-folders-reader",
          "jellyfin",
          "dentest-jellyfin",
          "notes",
        ]),
      );
      const site = await house.installs.site("home");
      expect(site.dataFolder).toBe(`${testData}/apps`);
      expect(site.address?.networks).toEqual(["dentest-shared"]);

      // Komodo couldn't hide this one, so the plan refuses it.
      const request = { ...diary, place: "tank" };
      const bad = { ...request, answers: { PASSWORD: "it's $HOME" } };
      expect(await house.ask("/api/install/plan", bad)).toMatchObject({
        mistakes: [{ field: "PASSWORD" }],
      });
      // Without that look, storing it fails, and nothing but the entry of the den exists then.
      const { secretProblem } = house.installs;
      delete house.installs.secretProblem;
      const plan = await house.ask<InstallPlan>("/api/install/plan", bad);
      expect(plan.files.map(({ path }) => path)).toEqual([
        composePath,
        "home/dentest-diary/stack.toml",
      ]);
      expect(plan.files[1]!.text).toBe(`[[stack]]
name = "dentest-diary"
description = "Installed by SnakeDen"
tags = ["folders"]
[stack.config]
server = "home"
linked_repo = "folders"
run_directory = "home/dentest-diary"
auto_pull = false
environment = """
PASSWORD='[[DENTEST_DIARY_PASSWORD]]'
"""
`);
      const refused = await house.run("/api/install/start", {
        ...bad,
        plan: plan.id,
      });
      expect(refused).toMatchObject({
        status: "failed",
        problem: expect.stringContaining("passwords couldn't be saved"),
      });
      house.installs.secretProblem = secretProblem;
      expect(await komodo.client.read("ListVariables", {})).toEqual([]);
      expect(house.install(id)).toMatchObject({
        state: "unfinished",
        needs: [{ id: "PASSWORD" }],
      });
      expect(await house.file(composePath)).toBeUndefined();
      expect(await house.ask("/api/install/continue", { id })).toMatchObject({
        mistakes: [{ field: "PASSWORD" }],
      });

      const done = await house.run("/api/install/continue", {
        id,
        answers: { PASSWORD: secret },
      });
      expect(done.problem).toBeUndefined();
      expect(done.status).toBe("succeeded");
      expect(house.install(id)).toBeUndefined();
      expect(await inspect(container, "{{json .Config.Env}}")).toContain(
        JSON.stringify(`PASSWORD=${secret}`),
      );
      expect(await inspect(container, "{{json .Mounts}}")).toContain(pagesPath);
      expect(await shell(`cat ${pagesPath}/pages`)).toBe("1.0");
      await until("the app", async () => house.app(id)?.removable === true);

      // The den made the app itself, and Komodo's own look at Git finds nothing to change.
      const sync = await komodo.client.write("RefreshResourceSyncPending", {
        sync: "folders",
      });
      expect(sync.info?.resource_updates).toEqual([]);
      expect(sync.info?.pending_error || "").toBe("");
      expect(await helpersLeft(komodo)).toEqual({ stacks: [], containers: "" });
      expect(await othersOnMachine("dentest-diary")).toEqual(others);

      // The new version writes into the data, and then it isn't healthy.
      const update = await house.propose(1, id, composePath, "2.0");
      const failed = await house.run("/api/apps/action", {
        id,
        action: "update",
        update: { id: update.id, commit: update.commit },
      });
      expect(failed).toMatchObject({
        status: "failed",
        problem: expect.stringContaining("isn't healthy"),
      });
      expect(await inspect(container, "{{.Config.Image}}")).toEndWith(":2.0");
      expect(await shell(`cat ${pagesPath}/pages`)).toBe("1.0\n2.0");

      await until("the offer", async () => house.app(id)?.undo !== undefined);
      const { undo } = house.app(id)!;
      expect(undo).toMatchObject({ restoresData: true, version: "1.0" });
      const back = await house.run("/api/apps/undo", { id, undo: undo!.id });
      expect(back.problem).toBeUndefined();
      expect(back.status).toBe("succeeded");
      expect(await inspect(container, "{{.Config.Image}}")).toEndWith(":1.0");
      expect(await inspect(container, "{{.State.Health.Status}}")).toBe(
        "healthy",
      );
      // It refuses to start with pages from 2.0, and it has added a line of its own since.
      expect(await shell(`cat ${pagesPath}/pages`)).toBe("1.0\n1.0");
      expect(await house.file(composePath)).toContain("dentest-diary:1.0");

      // Whatever Git has is still the old version, so another start doesn't bring the new one back.
      const again = (await komodo.client.execute_and_poll("DeployStack", {
        stack: "dentest-diary",
      })) as Types.Update;
      // What Komodo shows about a start has only the name of the password.
      expect(JSON.stringify(again)).toContain("DENTEST_DIARY_PASSWORD");
      const { info } = await komodo.client.read("GetStack", {
        stack: "dentest-diary",
      });
      for (const text of [JSON.stringify(again.logs), info?.deployed_config]) {
        expect(text).not.toContain("long");
      }
      expect(again.success).toBe(true);
      expect(await inspect(container, "{{.Config.Image}}")).toEndWith(":1.0");
      expect(await othersOnMachine("dentest-diary")).toEqual(others);

      const removal = await house.ask<Removal>(`/api/apps/removal?id=${id}`);
      expect(removal.files.toSorted()).toEqual([
        composePath,
        "home/dentest-diary/stack.toml",
      ]);
      expect(removal.secrets).toBe(1);
      const removed = await house.run("/api/apps/remove", {
        id,
        seen: removal.id,
        deleteData: false,
      });
      expect(removed.problem).toBeUndefined();
      expect(await house.file(composePath)).toBeUndefined();
      expect(await inspect(container, "{{.Id}}")).toBe("");
      expect(await shell(`cat ${pagesPath}/pages`)).toBe("1.0\n1.0");
      expect(house.install(id)).toMatchObject({
        state: "kept",
        has: ["secrets", "data"],
      });
      const stacks = await komodo.client.read("ListStacks", { limit: 0 });
      expect(stacks.map(({ name }) => name)).not.toContain("dentest-diary");
      expect(await othersOnMachine("dentest-diary")).toEqual(others);

      const left = await house.ask<Removal>(`/api/apps/removal?id=${id}`);
      const deleted = await house.run("/api/apps/remove", {
        id,
        seen: left.id,
        deleteData: true,
      });
      expect(deleted.problem).toBeUndefined();
      expect(house.install(id)).toBeUndefined();
      expect(await shell(`ls -A ${testData}/tank`)).toBe("");
      const variables = await komodo.client.read("ListVariables", {});
      expect(variables).toEqual([]);
      expect(await helpersLeft(komodo)).toEqual({ stacks: [], containers: "" });

      for (const text of [dump(house.database), house.sent()]) {
        expect(text).toContain("dentest-diary");
        expect(text).not.toContain(secret);
        expect(text).not.toContain(JSON.stringify(secret).slice(1, -1));
        expect(text).not.toContain("The password is");
      }
      expect(plan.files.map(({ text }) => text).join()).not.toContain(secret);
    } finally {
      await house.stop();
    }
  }, 600_000);

  test("an app in one file with others is added and cut out again, and its folder is deleted", async () => {
    const house = await startHouse(komodo, "single", "all apps");
    const others = await othersOnMachine("dentest-diary");
    const before = await house.file("komodo/apps.toml");
    const place = `${testData}/apps`;
    const folder = `${place}/dentest-diary`;
    try {
      const { plan, done } = await install(house, place);
      expect(done.problem).toBeUndefined();
      expect(plan.files).toMatchObject([
        { path: "home/dentest-diary/compose.yaml", isNew: true },
        { path: "komodo/apps.toml", isNew: false },
      ]);
      expect(plan.files[1]!.text).toStartWith(before!);
      expect(plan.notes.join()).toContain("login@docker");
      expect(await shell(`cat ${folder}/pages/pages`)).toBe("1.0");
      expect(await house.installs.foldersOf(id)).toEqual({
        folders: [`${folder}/pages`],
        managed: [],
      });
      await until("the app", async () => house.app(id) !== undefined);
      const { name } = house.app(id)!;
      expect(await house.installs.usersOf("home", folder)).toEqual([name]);
      expect(await house.installs.usersOf("home", `${folder}/`)).toEqual([
        name,
      ]);
      expect(await house.installs.usersOf("home", `${folder}2`)).toEqual([]);
      expect(await house.installs.usersOf("home", folder, id)).toEqual([]);
      expect(await house.installs.usersOf("home", place, id)).toHaveLength(2);

      // Nothing deletes the files of an app that is there.
      const { mark } = JSON.parse(
        house.database
          .query<{ content: string }, []>("SELECT content FROM app_records")
          .get()!.content,
      ).made as { mark: string };
      const deletion: FolderJob = { kind: "delete", path: folder, mark };
      const runs = house.installs.runFolderJob("home", "early", deletion);
      expect(await runs.catch(String)).toContain(`still uses ${folder}`);
      expect(await house.installs.findSecrets(["DENTEST_DIARY_PASSWORD"], mark)) //
        .toEqual(new Map([["DENTEST_DIARY_PASSWORD", true]]));
      expect(await house.installs.findSecrets(["DENTEST_DIARY_PASSWORD"], "x")) //
        .toEqual(new Map([["DENTEST_DIARY_PASSWORD", false]]));

      const passwords = `${peripheryFiles}/repos/single/home/dentest-diary/.env`;
      expect(await onKomodo(`cat ${passwords}`)).toContain(secret);
      const removal = await house.ask<Removal>(`/api/apps/removal?id=${id}`);
      expect(removal.data?.bytes).toBeGreaterThan(0);
      expect(removal.data?.keptBecause).toBeUndefined();
      const removed = await house.run("/api/apps/remove", {
        id,
        seen: removal.id,
        deleteData: true,
      });
      expect(removed.problem).toBeUndefined();
      expect(await house.file("komodo/apps.toml")).toBe(before);
      expect(await shell(`ls -A ${place}`)).not.toContain("diary");
      expect(await shell(`ls -A ${place}`)).toContain("dentest-single-reader");
      expect(await komodo.client.read("ListVariables", {})).toEqual([]);
      expect(await onKomodo(`grep -rl long ${peripheryFiles} || true`)).toBe(
        "",
      );
      expect(await othersOnMachine("dentest-diary")).toEqual(others);

      // Komodo reads this file by its name, so it stays when nothing is in it anymore.
      const reader = "home/dentest-single-reader";
      const changes = await house.installs.planRemoval(reader, async (file) => {
        const text = await house.file(file.replace(/^[^:]*:/, ""));
        return text === undefined ? undefined : { file, version: "v", text };
      });
      expect(changes).toEqual([
        {
          file: gitFile(
            "home/single",
            "main",
            "home/dentest-single-reader/compose.yaml",
          ),
          seen: "v",
        },
        {
          file: gitFile("home/single", "main", "komodo/apps.toml"),
          seen: "v",
          text: expect.stringMatching(/^# Every app of this house\n[^[]*$/),
        },
      ]);
    } finally {
      await house.stop();
    }
  }, 600_000);

  test("the first app of a machine that joined gets a place next to the others", async () => {
    const loft: MachineEntry = {
      id: "loft",
      name: "Loft",
      komodoServer: "loft",
      joined: true,
    };
    const house = await startHouse(komodo, "joined", "each app", undefined, [
      loft,
    ]);
    const { client } = komodo;
    const machine = await startMachine("loft", [`${diaryImage}:1.0`]);
    const others = await othersOnMachine("dentest-diary");
    const host = komodoServers(komodo);
    const site = () => house.ask<InstallForm>("/api/install/site?machine=loft");
    const appId = "loft/dentest-diary";
    try {
      expect((await site()).problem).toBe(
        "Loft isn't ready for apps yet. Try again in a few minutes.",
      );
      const access = await host.prepare(
        "loft",
        await peripheryKey(machine.place),
      );
      await machine.connect({ ...access, coreUrl: "http://core:9120" });
      await until(
        "the machine",
        async () => house.machine("loft")?.online === true,
        60,
      );

      // It has a Docker of its own, so nothing there shows an address, a network or a folder for data.
      const form = await site();
      expect(form).toMatchObject({
        address: "number",
        places: [{ path: "/srv/apps" }],
        takenNames: expect.arrayContaining(["dentest-joined-reader"]),
      });
      expect(form.problem).toBeUndefined();
      const request = {
        ...diary,
        machine: "loft",
        address: "192.0.2.9",
        number: 28080,
        place: "/srv/apps",
        answers: { PASSWORD: secret },
      };
      const plan = await house.ask<InstallPlan>("/api/install/plan", request);
      expect(plan.files).toMatchObject([
        { path: "loft/dentest-diary/compose.yaml", isNew: true },
        { path: "loft/dentest-diary/komodo.toml", isNew: true },
      ]);
      expect(plan.files[1]!.text).toContain('server = "loft"');
      expect(plan.notes.join()).toContain("It reads the folder loft");
      const done = await house.run("/api/install/start", {
        ...request,
        plan: plan.id,
      });
      expect(done.problem).toBeUndefined();

      const inspected = JSON.parse(await machine.docker("inspect", container));
      expect(inspected[0].State.Health.Status).toBe("healthy");
      expect(inspected[0].HostConfig.PortBindings["80/tcp"][0].HostPort).toBe(
        "28080",
      );
      const pages = "/srv/apps/dentest-diary/pages/pages";
      const onLoft = async (script: string) =>
        (await $`docker exec dentest-loft sh -c ${script}`.quiet()).stdout
          .toString()
          .trim();
      expect(await onLoft(`cat ${pages}`)).toBe("1.0");
      // Nothing was started or written on the machine with Komodo.
      expect(await inspect(container, "{{.Id}}")).toBe("");
      expect(await othersOnMachine("dentest-diary")).toEqual(others);
      const syncs = await client.read("ListFullResourceSyncs", {});
      expect(
        syncs.find(({ name }) => name === ownSync)?.config?.resource_path,
      ).toEqual(["loft"]);
      // The config of the other machines, which deletes what it doesn't have, leaves it alone.
      await client.execute_and_poll("RunSync", { sync: "joined" });
      expect(
        (await client.read("ListStacks", {})).map(({ name }) => name),
      ).toContain("dentest-diary");

      await until("the app", async () => house.app(appId) !== undefined);
      const passwords = `find ${machine.place.root} -name .env`;
      expect(await onLoft(passwords)).toContain("loft/dentest-diary/.env");
      const removal = await house.ask<Removal>(`/api/apps/removal?id=${appId}`);
      expect(removal.data?.bytes).toBeGreaterThan(0);
      const removed = await house.run("/api/apps/remove", {
        id: appId,
        seen: removal.id,
        deleteData: true,
      });
      expect(removed.problem).toBeUndefined();
      expect(await onLoft("ls -A /srv/apps")).toBe("");
      expect(await onLoft(passwords)).toBe("");
      expect(
        await house.file("loft/dentest-diary/compose.yaml"),
      ).toBeUndefined();
      expect(await client.read("ListVariables", {})).toEqual([]);
      expect(await helpersLeft(komodo)).toEqual({ stacks: [], containers: "" });
    } finally {
      await host.remove("loft").catch(() => {});
      await machine.stop();
      await client.write("DeleteResourceSync", { id: ownSync }).catch(() => {});
      await house.stop();
    }
  }, 600_000);

  test("another app with the same name is left alone, and an empty config file can be used again", async () => {
    const house = await startHouse(komodo, "other", "all apps");
    const { client } = komodo;
    const { installs } = house;
    const place = `${testData}/apps`;
    const remove = async (appId: string, deleteData: boolean) => {
      const removal = await house.ask<Removal>(`/api/apps/removal?id=${appId}`);
      expect(removal).toMatchObject({ id: expect.any(String) });
      const { id: seen } = removal;
      return house.run("/api/apps/remove", { id: appId, seen, deleteData });
    };
    const foreign = "dentest-diary-mine-1";
    const add = installs.add.bind(installs);
    try {
      // Komodo 2.3 repeats all passwords when it can't fill them in.
      installs.add = async (...args) => {
        await client.write("UpdateVariableValue", {
          name: "DENTEST_DIARY_PASSWORD",
          value: "Tq8[[vR2!secret",
        });
        return add(...args);
      };
      const { done: failed } = await install(house, place);
      expect(failed.problem).toMatch(
        /^Komodo couldn't (download|start) it\. Open Dentest diary in Komodo to see why\.$/,
      );
      expect(house.sent()).not.toContain("vR2");
      expect((await remove(id, true)).problem).toBeUndefined();

      installs.add = async (...args) => {
        await client.write("CreateStack", {
          name: "dentest-diary",
          config: {
            server_id: "home",
            file_contents:
              "services: { mine: { image: 'python:3-alpine', init: true, command: sleep infinity } }",
          },
        });
        await client.execute_and_poll("DeployStack", {
          stack: "dentest-diary",
        });
        return add(...args);
      };
      const { done: refused } = await install(house, place);
      expect(refused.problem).toContain("something else with the name");
      const started = await inspect(foreign, "{{.State.StartedAt}}");
      expect(started).not.toBe("");
      expect((await remove(id, true)).problem).toBeUndefined();
      expect(await inspect(foreign, "{{.State.StartedAt}}")).toBe(started);
      const stacks = await client.read("ListStacks", { limit: 0 });
      expect(stacks.map(({ name }) => name)).toContain("dentest-diary");
      await client.execute_and_poll("DestroyStack", {
        stack: "dentest-diary",
        services: [],
      });
      await client.write("DeleteStack", { id: "dentest-diary" });
      installs.add = add;

      // Also one from the same repository, when its files are others than Git says.
      const reader = "dentest-other-reader";
      const run_directory = `home/${reader}`;
      const readerStarted = await inspect(
        `${reader}-reader-1`,
        "{{.State.StartedAt}}",
      );
      await client.write("UpdateStack", {
        id: reader,
        config: { run_directory: "home/elsewhere" },
      });
      await installs.takeDown(`home/${reader}`);
      expect(await installs.forget(`home/${reader}`)).toBeUndefined();
      expect(await inspect(`${reader}-reader-1`, "{{.State.StartedAt}}")).toBe(
        readerStarted,
      );
      await client.write("UpdateStack", {
        id: reader,
        config: { run_directory },
      });

      // An app that no config declares keeps the folder of the machine known.
      await client.write("CreateStack", {
        name: "dentest-by-hand",
        config: {
          server_id: "home",
          linked_repo: "other",
          run_directory: "home/dentest-by-hand",
        },
      });
      await until(
        "the reader",
        async () => house.app(`home/${reader}`)?.removable === true,
        60,
      );
      expect((await remove(`home/${reader}`, false)).problem).toBeUndefined();
      const left = await house.file("komodo/apps.toml");
      expect(left).toStartWith("# Every app of this house\n");
      expect(left).not.toContain("[[stack]]");
      const readSync = async () =>
        (await client.write("RefreshResourceSyncPending", { sync: "other" }))
          .info;
      expect((await readSync())?.remote_errors ?? []).toEqual([]);

      const { plan, done } = await install(house, place);
      expect(done.problem).toBeUndefined();
      expect(plan.files[1]).toMatchObject({ path: "komodo/apps.toml" });
      expect(plan.files[1]!.text).toStartWith(left!);
      expect((await readSync())?.resource_updates).toEqual([]);

      // Another den finds the file with the passwords too, but it's not the one that Komodo wrote.
      const passwords = `${peripheryFiles}/repos/other/home/dentest-diary/.env`;
      const outside = `${peripheryFiles}/outside`;
      await onKomodo(
        `echo kept > ${outside}; rm ${passwords}; ln -s ${outside} ${passwords}`,
      );
      const next = komodoDriver({
        ...komodo,
        machines,
        repo: { name: "home/other", provider: "git" },
      }).installs!;
      await installs.takeDown(id);
      expect(await next.forget(id)).toBe(passwords);
      expect(await onKomodo(`cat ${outside}`)).toBe("kept");
      expect(await helpersLeft(komodo)).toEqual({ stacks: [], containers: "" });
    } finally {
      await house.stop();
    }
  }, 600_000);

  describe("folder jobs", () => {
    let installs: AppInstalls;
    const folder = `${testData}/jobs/films`;
    const mark = "job-mark";
    const make: FolderJob = {
      kind: "make",
      path: folder,
      mark,
      folders: ["config", "db"],
      owner: "1000:1000",
    };
    const copies = `${testData}/snapshots/films`;
    const copy: FolderJob = { kind: "copy-back", path: folder, from: copies };
    const helper = `${nameOf("home", folder)}-job-1`;
    const isThere = async () =>
      (await inspect(helper, "{{.State.Running}}")) === "true";
    const kill = async (afterMs: number) => {
      const end = Date.now() + 20_000;
      while (!(await isThere())) {
        if (Date.now() > end) throw new Error("The job never ran.");
      }
      await Bun.sleep(afterMs);
      await $`docker kill ${helper}`.quiet().nothrow();
    };
    const problemOf = (work: Promise<unknown>) =>
      work.then(
        () => "",
        (error: Problem) => error.message,
      );
    /** What another den after a restart has. */
    const nextDen = () =>
      komodoDriver({
        ...komodo,
        machines,
        repo: { name: "home/folders", provider: "git" },
      }).installs!;

    beforeAll(() => {
      installs = nextDen();
    });

    test("a folder is made, measured, and deleted only with its mark", async () => {
      const facts = await installs.runFolderJob("home", "make-1", make);
      expect(facts.freeBytes).toBeGreaterThan(1e6);
      expect(await shell(`stat -c '%n %u' ${folder}/*`)).toBe(
        `${folder}/config 1000\n${folder}/db 1000`,
      );
      await installs.runFolderJob("home", "make-2", make);
      const other: FolderJob = { ...make, mark: "other" };
      expect(
        await problemOf(installs.runFolderJob("home", "make-3", other)),
      ).toContain("something else in");
      await shell(`head -c 5000000 /dev/urandom > ${folder}/db/data`);
      const [one, two] = await Promise.all(
        ["a", "b"].map((id) =>
          installs.runFolderJob("home", id, { kind: "measure", path: folder }),
        ),
      );
      expect(one!.usedBytes).toBeWithin(5_000_000, 5_200_000);
      expect(two).toEqual(one!);
      const missing = installs.runFolderJob("home", "c", {
        kind: "measure",
        path: `${testData}/jobs/nothing`,
      });
      expect(await missing.catch((error: Problem) => error.status)).toBe(404);
      const wrong: FolderJob = { kind: "delete", path: folder, mark: "other" };
      expect(
        await problemOf(installs.runFolderJob("home", "d", wrong)),
      ).toContain("doesn't have the mark");
      const right: FolderJob = { kind: "delete", path: folder, mark };
      await installs.runFolderJob("home", "e", right);
      expect(await shell(`ls -A ${testData}/jobs`)).toBe("");
      await installs.runFolderJob("home", "e", right);
      // A disk that is away isn't a deleted folder, whether something deletes it or only looks.
      const away = `${testData}/none/films`;
      for (const job of [
        { ...right, path: away },
        { kind: "measure", path: away },
      ] as FolderJob[]) {
        const problem = await installs
          .runFolderJob("home", crypto.randomUUID(), job)
          .catch((error: Problem) => error);
        expect(problem).toMatchObject({
          status: 409,
          message: expect.stringContaining(`${testData}/none isn't there`),
        });
      }
      expect(await helpersLeft(komodo)).toEqual({ stacks: [], containers: "" });
    }, 120_000);

    test("a folder that something uses by another name isn't deleted", async () => {
      await installs.runFolderJob("home", "linked", make);
      const link = `${testData}/link`;
      await shell(`ln -s ${testData}/jobs ${link}`);
      const volume = "dentest-odd";
      const odd = `${testData}/./jobs//films/db/`;
      const user = (name: string, mount: string) =>
        $`docker run -d --init --name ${name} -v ${mount}:/data python:3-alpine sleep infinity`.quiet();
      const isRefused = async (name: string) => {
        expect(await installs.usersOf("home", folder)).toEqual([name]);
        expect(await installs.usersOf("home", `${link}/films`)).toEqual([name]);
        const deletion: FolderJob = { kind: "delete", path: folder, mark };
        expect(
          await problemOf(
            installs.runFolderJob("home", crypto.randomUUID(), deletion),
          ),
        ).toContain(`${name} still uses ${folder}`);
        expect(await shell(`ls ${folder}`)).toBe("config\ndb");
        await $`docker rm -f ${name}`.quiet();
      };
      try {
        await user("dentest-linked", `${link}/films/config`);
        await isRefused("dentest-linked");
        await $`docker volume create --opt type=none --opt o=bind --opt device=${odd} ${volume}`.quiet();
        await user("dentest-volume", volume);
        await isRefused("dentest-volume");
        expect(await installs.usersOf("home", folder)).toEqual([]);
      } finally {
        await $`docker rm -f dentest-linked dentest-volume`.quiet().nothrow();
        await $`docker volume rm ${volume}`.quiet().nothrow();
        await shell(`rm -rf ${link} ${folder}`);
      }
      expect(await helpersLeft(komodo)).toEqual({ stacks: [], containers: "" });
    }, 120_000);

    test("a copy back that is killed goes on, and the next den finds one that runs", async () => {
      await shell(`rm -rf ${folder} ${copies}; mkdir -p ${copies}/db ${folder}/db
echo old > ${copies}/db/data; echo new > ${folder}/db/data; echo ${mark} > ${folder}/.snakeden
for i in $(seq 40); do head -c 40000000 /dev/urandom > ${copies}/db/$i; done; chown -R 999:999 ${copies}`);
      const listing = (path: string) =>
        shell(`cd ${path} && ls -ln db | grep -v ^total && md5sum db/*`);
      const wanted = await listing(copies);
      const run = (id: string, from = installs) =>
        from.runFolderJob("home", id, copy);

      for (const ms of [0, 150, 600]) {
        const [problem] = await Promise.all([problemOf(run("copy")), kill(ms)]);
        if (problem) expect(problem).toContain("was cut off");
      }
      expect(await installs.stopCopy!("home", "copy", folder)).toBeOneOf([
        "untouched",
        "replaced",
      ]);

      await shell(`rm -f ${folder}/.snakeden-restored`);
      const first = problemOf(run("copy"));
      await until("the job", isThere);
      const next = nextDen();
      expect(await problemOf(run("another", next))).toContain("still works");
      expect(await problemOf(next.stopCopy!("home", "copy", folder))) //
        .toContain("still works");
      // Two dens wait here for one job, and the faster one takes its result away.
      await run("copy", next).catch(() => run("copy", next));
      await first;
      expect(await listing(folder)).toBe(wanted);
      expect(await shell(`cat ${folder}/.snakeden`)).toBe(mark);
      expect(await next.stopCopy!("home", "copy", folder)).toBe("replaced");

      await shell(`echo used > ${folder}/db/data`);
      await run("copy");
      expect(await shell(`cat ${folder}/db/data`)).toBe("used");
      expect(await helpersLeft(komodo)).toEqual({ stacks: [], containers: "" });
    }, 240_000);

    test("the den takes away what an earlier one left, and hides it until then", async () => {
      const left = nameOf("home", `${testData}/left/over`);
      await komodo.client.write("CreateStack", {
        name: left,
        config: {
          server_id: "home",
          file_contents: `services: { job: { image: "python:3-alpine", command: ["true"], network_mode: none } }`,
        },
      });
      await komodo.client.execute_and_poll("DeployStack", { stack: left });
      expect((await installs.site("home")).takenNames).not.toContain(left);
      const stopping = new AbortController();
      const shown: string[] = [];
      const running = komodoDriver({
        ...komodo,
        machines,
        repo: { name: "home/folders", provider: "git" },
      }).run((update) => {
        for (const one of update.apps ?? []) shown.push(one.id);
        for (const one of update.configSources ?? []) {
          shown.push(...one.changes.map((change) => change.id));
        }
      }, stopping.signal);
      await until("the helper to be gone", async () => {
        const { stacks, containers } = await helpersLeft(komodo);
        return stacks.length === 0 && containers === "";
      });
      await until("the apps", async () => shown.includes("home/jellyfin"));
      expect(shown.join()).not.toContain(helperPrefix);
      stopping.abort();
      await running;
    }, 60_000);

    test("images are downloaded only when they are missing", async () => {
      const image = "127.0.0.1:25055/dentest-diary:2.0";
      await $`docker rmi -f ${image}`.quiet().nothrow();
      await installs.fetchImages("home", [image, "python:3-alpine"]);
      expect(await inspect(image, "{{.Id}}")).not.toBe("");
      await installs.fetchImages("home", [image]);
      const missing = installs.fetchImages("home", [
        "127.0.0.1:25055/dentest-nothing:1",
      ]);
      expect(await problemOf(missing)).toMatch(/not found/);
      expect(await helpersLeft(komodo)).toEqual({ stacks: [], containers: "" });
    }, 60_000);
  });

  test("without what an install needs, the den says what is missing", async () => {
    const { client } = komodo;
    const site = async (repo: string, keys = komodo) =>
      (
        await komodoDriver({
          ...keys,
          machines,
          repo: { name: repo, provider: "git" },
        }).installs!.site("home")
      ).problem;
    expect(await site("home/nothing")).toContain("Add a first app by hand");
    await client.write("UpdateResourceSync", {
      id: "folders",
      config: { resource_path: [] },
    });
    expect(await site("home/folders")).toBeUndefined();
    const user = await client.write("CreateServiceUser", {
      username: "limited",
      description: "",
    });
    const keys = await client.write("CreateApiKeyForServiceUser", {
      user_id: user._id!.$oid,
      name: "den",
    });
    expect(await site("home/folders", { ...komodo, ...keys })).toContain(
      "make the user of SnakeDen's key an admin",
    );
    const { installs } = komodoDriver({
      ...komodo,
      ...keys,
      machines,
      repo: { name: "home/folders", provider: "git" },
    });
    // Before anything is stopped or removed from Git.
    const removal = installs!.planRemoval("home/x", async () => undefined);
    expect(await removal.catch(String)).toContain(
      "SnakeDen can't remove apps, because only an admin of Komodo can do that.",
    );
  }, 60_000);

  test("a password that is typed into the config in Komodo isn't shown", async () => {
    const { client } = komodo;
    const app = (pin: string) => `[[stack]]
name = "typed"
[stack.config]
server = "home"
environment = """
PIN=${pin}
"""
`;
    await client.write("CreateStack", {
      name: "typed",
      config: { server_id: "home", environment: "PIN=pin-before" },
    });
    await client.write("CreateResourceSync", {
      name: "typed",
      config: {
        file_contents: `${app("pin-after")}
[[stack]]
name = "typed-new"
[stack.config]
environment = """
API_TOKEN=token-new
"""
`,
      },
    });
    try {
      const names = { machines: new Map(), apps: new Map() };
      const read = async () =>
        client.write("RefreshResourceSyncPending", { sync: "typed" });
      const raw = await read();
      const said = JSON.stringify(raw.info);
      for (const one of ["pin-before", "pin-after", "token-new"]) {
        expect(said).toContain(one);
      }
      const { changes } = translateSync(raw, names);
      expect(changes).toHaveLength(2);
      const shown = JSON.stringify(changes);
      expect(shown).not.toMatch(/pin-|token-new/);
      expect(shown).toContain("+PIN=[new value hidden]");
      expect(shown).toContain("+API_TOKEN=[new value hidden]");

      await client.write("UpdateResourceSync", {
        id: "typed",
        config: { file_contents: 'password = "pin-after' },
      });
      const { problem } = translateSync(await read(), names);
      expect(problem).toBe(
        "The config couldn't be read. Open Typed in Komodo to see why.",
      );
    } finally {
      await client.write("DeleteResourceSync", { id: "typed" });
      await client.write("DeleteStack", { id: "typed" });
    }
  }, 60_000);
});
