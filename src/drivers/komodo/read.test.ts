import { expect, spyOn, test } from "bun:test";
import type { Client } from "./api.ts";
import type { ConfigRepo } from "./files.ts";
import { createReader } from "./read.ts";

const machines = [
  { id: "home-server", name: "Home server", komodoServer: "home" },
];
const patienceMs = 20;

/** A Komodo with one app per container. `inspect` answers for a container's own details. */
function setUp(
  inspect: (name: string) => Promise<Record<string, string>>,
  more: Record<string, () => unknown> = {},
  repo?: ConfigRepo,
) {
  const ids: Record<string, string> = { films: "1", music: "2" };
  const containers = () =>
    Object.entries(ids).map(([name, id]) => ({
      id,
      name,
      server_id: "s1",
      state: "running",
      status: "Up 2 hours",
      image: "example/image:latest",
      compose_project: name,
    }));
  const replies: Record<string, () => unknown> = {
    ListServers: () => [{ id: "s1", name: "home", info: { state: "Ok" } }],
    ListStacks: () =>
      Object.keys(ids).map((name) => ({
        id: name,
        name,
        info: { server_id: "s1", swarm_id: "", state: "running", services: [] },
      })),
    ListAllStackServices: () =>
      containers().map((container) => ({
        stack_id: container.name,
        service: container.name,
        container,
      })),
    ListAllContainers: containers,
    ListAlerts: () => ({ alerts: [] }),
    GetSystemStats: () => ({ disks: [] }),
    ...more,
  };
  const asked: string[] = [];
  const client = {
    async read(type: string, params: { container?: string }) {
      if (type !== "InspectContainer") return replies[type]?.() ?? [];
      const name = params.container!;
      asked.push(name);
      const Id = ids[name];
      return { Id, Config: { Labels: await inspect(name) } };
    },
  } as unknown as Client;
  let news = 0;
  const reader = createReader(client, machines, () => news++, patienceMs, repo);
  const app = async (id: string) =>
    (await reader.apps()).apps?.find((one) => one.id === `home-server/${id}`);
  return { ids, asked, app, reader, news: () => news };
}

test("a container that hangs delays nothing but its own name", async () => {
  const music = Promise.withResolvers<Record<string, string>>();
  const { app, asked, news } = setUp(async (name) =>
    name === "music" ? music.promise : { "homepage.name": "Film night" },
  );

  // What answers in time has its name from the start, so that it doesn't change on screen.
  expect(await app("films")).toMatchObject({
    name: "Film night",
    actions: ["stop", "restart", "update"],
  });
  // Its labels could say that it must keep running, so nobody can stop it yet.
  expect(await app("music")).toMatchObject({
    name: "Music",
    state: "running",
    actions: ["restart", "update"],
  });
  // Nobody asks a second time while the first question is open.
  expect(asked).toEqual(["films", "music"]);
  expect(news()).toBe(0);

  music.resolve({ "homepage.name": "Concerts" });
  await Bun.sleep(5);
  expect(news()).toBe(1);
  expect(await app("music")).toMatchObject({
    name: "Concerts",
    actions: ["stop", "restart", "update"],
  });
});

test("an app keeps its name while its new container doesn't answer yet", async () => {
  let answer = Promise.resolve({ "homepage.name": "Film night" });
  const { app, ids } = setUp(() => answer);
  expect((await app("films"))?.name).toBe("Film night");

  const next = Promise.withResolvers<{ "homepage.name": string }>();
  answer = next.promise;
  ids.films = "3";
  expect((await app("films"))?.name).toBe("Film night");
  expect((await app("films"))?.name).toBe("Film night");
  next.resolve({ "homepage.name": "Cinema" });
  await Bun.sleep(5);
  expect((await app("films"))?.name).toBe("Cinema");
});

test("an app can't be stopped while the key may not see its labels", async () => {
  let mayLook = false;
  const { app } = setUp(async () => {
    // Komodo 2.4. Before that, the status was 500.
    if (!mayLook) throw { status: 403, server: true, result: { error: "" } };
    return { "homepage.name": "Film night" };
  });
  for (let look = 0; look < 2; look++) {
    expect((await app("films"))?.actions).toEqual(["restart", "update"]);
  }
  // Someone gives the key more rights.
  mayLook = true;
  expect(await app("films")).toMatchObject({
    name: "Film night",
    actions: ["stop", "restart", "update"],
  });
});

test("an alert names its own app, not another one of the same name", async () => {
  const { reader } = setUp(async () => ({}), {
    ListDeployments: () => [
      {
        id: "d1",
        name: "films",
        info: {
          server_id: "s1",
          swarm_id: "",
          state: "not_deployed",
          image: "",
        },
      },
    ],
    ListAlerts: () => ({
      alerts: [
        {
          _id: { $oid: "a1" },
          ts: 0,
          level: "WARNING",
          target: { type: "Deployment", id: "d1" },
          data: { type: "ContainerUnhealthy", data: { name: "films" } },
        },
      ],
    }),
  });
  const { apps, alerts } = await reader.apps();
  expect(alerts?.[0]?.appId).toBe("home-server/films-2");
  expect(apps?.map(({ id }) => id)).toContain("home-server/films-2");
});

test("trouble that comes back has the same id, and an unreachable machine isn't called offline", async () => {
  let count = 0;
  const { reader } = setUp(async () => ({}), {
    ListAlerts: () => ({
      alerts: [
        {
          _id: { $oid: `a${++count}` },
          ts: 0,
          level: "CRITICAL",
          target: { type: "Server", id: "s1" },
          data: { type: "ServerUnreachable", data: { id: "s1" } },
        },
        ...["/", "/data"].map((path) => ({
          _id: { $oid: `a${++count}` },
          ts: 0,
          level: "WARNING",
          target: { type: "Server", id: "s1" },
          data: {
            type: "ServerDisk",
            data: { id: "s1", path, used_gb: 9, total_gb: 10 },
          },
        })),
      ],
    }),
  });
  const { alerts: first } = await reader.apps();
  const { alerts: second } = await reader.apps();
  expect(first).toHaveLength(3);
  expect(second).toEqual(first!);
  expect(new Set(first!.map(({ id }) => id)).size).toBe(3);
  // TrueNAS may still reach it. If nothing does, its own entry says that it is offline.
  expect(first![0]).toMatchObject({
    offline: true,
    level: "warning",
    title: "Couldn't load the apps on Home server",
  });
});

test("a restart of a machine shows even when nobody saw it offline", async () => {
  let start_time = Date.parse("2026-05-01T06:00:00Z");
  const { reader } = setUp(async () => ({}), {
    ListSystemProcesses: () => [
      { pid: 1, name: "systemd", start_time },
      { pid: 2, name: "kthreadd", start_time },
    ],
  });
  const startedAt = async () => (await reader.apps()).machines?.[0]?.startedAt;
  expect(await startedAt()).toBe("2026-05-01T06:00:00.000Z");

  // A small server is back before anybody looks.
  start_time = Date.parse("2026-05-20T03:00:00Z");
  const later = Date.now() + 6 * 60_000;
  const clock = spyOn(Date, "now").mockImplementation(() => later);
  expect(await startedAt()).toBe("2026-05-20T03:00:00.000Z");
  clock.mockRestore();
});

test("an app has files in Git only while its linked repository follows the newest commit", async () => {
  const linked = { _id: { $oid: "r1" }, name: "apps", config: { commit: "" } };
  const { reader } = setUp(
    async () => ({}),
    {
      ListStacks: () => [
        {
          id: "films",
          name: "films",
          info: {
            server_id: "s1",
            swarm_id: "",
            state: "running",
            services: [],
            linked_repo: "r1",
            git_provider: "github.com",
            repo: "example/homelab",
            branch: "main",
          },
        },
      ],
      ListFullStacks: () => [
        {
          name: "films",
          config: { linked_repo: "r1", run_directory: "films" },
        },
      ],
      ListFullRepos: () => [linked],
    },
    { name: "example/homelab" },
  );
  const files = async () => (await reader.apps()).appFiles;
  expect(await files()).toEqual([
    {
      appId: "home-server/films",
      files: ["example/homelab@main:films/compose.yaml"],
    },
  ]);
  linked.config.commit = "abc";
  expect(await files()).toEqual([]);
});

test("a file that an app on an unlisted machine uses too has two owners", async () => {
  const stack = (name: string, server: string, template = false) => ({
    id: `${name}-id`,
    name,
    template,
    info: {
      server_id: server,
      swarm_id: "",
      state: "running",
      services: [],
      git_provider: "github.com",
      repo: "example/homelab",
      branch: "main",
    },
  });
  const stacks = [
    stack("films", "s1"),
    stack("films-attic", "s2"),
    // Nothing runs from a template.
    stack("films-template", "s1", true),
  ];
  const { reader } = setUp(
    async () => ({}),
    {
      ListStacks: () => stacks,
      ListFullStacks: () =>
        stacks.map(({ name }) => ({
          name,
          config: { run_directory: "films" },
        })),
    },
    { name: "example/homelab" },
  );
  const files = ["example/homelab@main:films/compose.yaml"];
  // Komodo says this about one that never started, and it must not look like a commit.
  Object.assign(stacks[0]!.info, { deployed_hash: null });
  expect((await reader.apps()).appFiles).toEqual([
    { appId: "home-server/films", files },
    { appId: "films-attic-id", files },
  ]);
});
