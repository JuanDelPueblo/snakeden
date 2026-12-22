import { expect, spyOn, test } from "bun:test";
import type { Client } from "./api.ts";
import type { ConfigRepo } from "./files.ts";
import { createReader, type MachineEntry } from "./read.ts";

const machines: MachineEntry[] = [
  { id: "home-server", name: "Home server", komodoServer: "home" },
];
const patienceMs = 20;

/** A Komodo with one app per container. `inspect` answers for a container's own details. */
function setUp(
  inspect: (name: string) => Promise<Record<string, string>>,
  more: Record<string, () => unknown> = {},
  repo?: ConfigRepo,
  watchesDisks?: (machineId: string) => boolean,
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
  const reader = createReader(client, machines, () => news++, {
    patienceMs,
    repo,
    watchesDisks,
  });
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

test("a machine comes and goes with its apps and alerts", async () => {
  const attic: MachineEntry = {
    id: "attic",
    name: "Attic",
    komodoServer: "attic",
    joined: true,
  };
  // Komodo's ids begin with the time at which something was made.
  const s2 = `${Math.floor(Date.now() / 1000).toString(16)}0123456789abcdef`;
  type State = { id: string; name: string; info: { state: string } };
  const home = { id: "s1", name: "home", info: { state: "Ok" } };
  let servers: State[] = [home];
  let hasAlert = true;
  const stack = (name: string, server_id: string) => ({
    id: name,
    name,
    info: { server_id, swarm_id: "", state: "unknown", services: [] },
  });
  const { reader } = setUp(async () => ({}), {
    ListServers: () => servers,
    ListStacks: () => [stack("films", "s1"), stack("backup", s2)],
    ListAlerts: () => ({
      alerts: hasAlert
        ? [
            {
              _id: { $oid: "a1" },
              ts: 0,
              level: "CRITICAL",
              target: { type: "Server", id: s2 },
              data: { type: "ServerUnreachable", data: { id: s2 } },
            },
          ]
        : [],
    }),
    ListFullResourceSyncs: () => [],
  });
  const look = async () => {
    const { machines, apps, alerts } = await reader.apps();
    return {
      machines: machines?.map(({ id, online }) => `${id} ${online}`),
      apps: apps
        ?.filter(({ machineId }) => machineId === "attic")
        .map(({ id }) => id),
      alerts: alerts?.map(({ title }) => title),
    };
  };
  const onlyHome = { machines: ["home-server true"], apps: [], alerts: [] };
  expect(await look()).toEqual(onlyHome);

  try {
    // The den knows it a moment before Komodo does.
    machines.push(attic);
    expect(await look()).toEqual(onlyHome);
    // Its program still has to be downloaded, so it isn't offline.
    const server = { id: s2, name: "attic", info: { state: "NotOk" } };
    servers = [home, server];
    expect(await look()).toEqual({ ...onlyHome, apps: ["attic/backup"] });
    expect(reader.awaitsMachine()).toBe(true);
    server.info = { state: "Ok" };
    // Komodo opened its alert meanwhile and closes it a little later.
    expect(await look()).toMatchObject({
      machines: ["home-server true", "attic true"],
      alerts: [],
    });
    expect(reader.awaitsMachine()).toBe(false);
    server.info = { state: "NotOk" };
    expect(await look()).toMatchObject({
      machines: ["home-server true", "attic false"],
      alerts: ["Attic is offline"],
    });
    servers = [home];
    hasAlert = false;
    expect((await look()).alerts).toEqual(["Komodo doesn't know Attic"]);
    servers = [home, server];
    machines.pop();
    expect(await look()).toEqual(onlyHome);
  } finally {
    if (machines.at(-1) === attic) machines.pop();
  }
});

test("doesn't wait for a machine that joined without apps", async () => {
  const attic = { id: "attic", name: "Attic", komodoServer: "attic" };
  machines.push({ ...attic, joined: true });
  try {
    // Each den that starts has a new reader.
    for (let i = 0; i < 2; i++) {
      const { reader } = setUp(async () => ({}));
      const { machines: seen, alerts } = await reader.apps();
      expect(seen?.map(({ id }) => id)).toEqual(["home-server"]);
      expect(alerts).toEqual([]);
      expect(reader.awaitsMachine()).toBe(false);
    }
  } finally {
    machines.pop();
  }
});

test("a full disk is reported once when something else watches the disks", async () => {
  let watched = false;
  const { reader } = setUp(
    async () => ({}),
    {
      ListAlerts: () => ({
        alerts: [
          {
            _id: { $oid: "a1" },
            ts: 0,
            level: "WARNING",
            target: { type: "Server", id: "s1" },
            data: { type: "ServerDisk", data: { used_gb: 9, total_gb: 10 } },
          },
        ],
      }),
    },
    undefined,
    (id) => watched && id === "home-server",
  );
  const titles = async () =>
    (await reader.apps()).alerts?.map(({ title }) => title);
  expect(await titles()).toEqual(["The disk in Home server is 90% full"]);
  watched = true;
  expect(await titles()).toEqual([]);
});
