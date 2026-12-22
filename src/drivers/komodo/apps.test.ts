import { expect, test } from "bun:test";
import { Types } from "komodo_client";
import { type AppsWorld, buildApps, type Details } from "./apps.ts";
import { labelsInConfig, listDisks } from "./read.ts";

type Part = {
  image?: string;
  state?: string;
  status?: string;
  restartPolicy?: string;
  labels?: Record<string, string>;
  /** Komodo lists the service, but no container belongs to it. */
  missing?: true;
};

/** A homelab with one machine and one app, as Komodo 2.4 describes it. */
function world(parts: Record<string, Part>, stackState = "running"): AppsWorld {
  const details = new Map<string, Details>();
  const containers: Types.ContainerListItem[] = [];
  const services: Types.StackService[] = [];
  for (const [service, part] of Object.entries(parts)) {
    const container: Types.ContainerListItem = {
      id: service,
      name: `app-${service}-1`,
      server_id: "s1",
      image: part.image ?? "example/image:latest",
      state: (part.state ?? "running") as Types.ContainerStateStatusEnum,
      status: part.status ?? "Up 2 hours",
      compose_project: "app",
    };
    if (!part.missing) containers.push(container);
    details.set(service, {
      restartPolicy: part.restartPolicy ?? "unless-stopped",
      labels: { "com.docker.compose.service": service, ...part.labels },
    });
    services.push({
      stack_id: "a1",
      service,
      image: "example/other-name:latest",
      container: part.missing ? undefined : container,
      state: Types.StackServiceState.Unknown,
    });
  }
  return {
    machines: [{ id: "home-server", komodoServer: "home" }],
    servers: [{ id: "s1", name: "home" } as Types.ServerListItem],
    swarms: [],
    stacks: [
      {
        id: "a1",
        name: "app",
        info: {
          server_id: "s1",
          swarm_id: "",
          state: stackState,
          services: [],
        },
      } as unknown as Types.StackListItem,
    ],
    services,
    deployments: [],
    containers,
    details,
    configLabels: new Map(),
    crashing: new Set(),
  };
}

const only = (from: AppsWorld) => buildApps(from)[0]!;

test("a finished job doesn't make an app look broken", () => {
  const job = { state: "exited", status: "Exited (0) 2 hours ago" };
  expect(only(world({ web: {}, job: { ...job, restartPolicy: "no" } })).state) //
    .toBe("running");
  expect(only(world({ web: {}, job })).state).toBe("partial");
  const failed = { state: "exited", status: "Exited (1) 2 hours ago" };
  expect(
    only(world({ web: {}, job: { ...failed, restartPolicy: "no" } })).state,
  ).toBe("partial");
});

test("an app is as healthy as its worst part", () => {
  const starting = { status: "Up 2 seconds (health: starting)" };
  const unhealthy = { status: "Up 2 hours (unhealthy)" };
  expect(only(world({ a: {}, b: starting })).state).toBe("starting");
  expect(only(world({ a: starting, b: unhealthy })).state).toBe("unhealthy");
  expect(only(world({ a: { state: "restarting" } })).state).toBe("unhealthy");
  expect(only(world({ a: {}, b: { missing: true } })).state).toBe("partial");
});

test("a container between two crashes doesn't count as running", () => {
  const crashing = world({ a: { status: "Up 1 second" } });
  crashing.crashing.add("a");
  expect(only(crashing).state).toBe("unhealthy");
});

test("nothing is offered when Komodo can't see the app", () => {
  expect(only(world({ a: {} }, "unknown"))).toMatchObject({
    state: "unknown",
    actions: [],
  });
});

test("the den never offers to stop what it depends on", () => {
  const actions = (part: Part) => only(world({ a: part })).actions;
  expect(actions({})).toContain("stop");
  for (const image of ["traefik:v3", "ghcr.io/someone/snakeden@sha256:0a"]) {
    expect(actions({ image })).toEqual(["restart", "update"]);
  }
  expect(actions({ labels: { "komodo.skip": "" } })).not.toContain("stop");
  const komodo = "ghcr.io/moghtech/komodo";
  expect(actions({ image: `${komodo}-core:2` })).toEqual(["restart"]);
  expect(actions({ image: `${komodo}-periphery:2` })).toEqual([]);
});

test("what the den depends on is needed, whatever state it is in", () => {
  const needed = (
    part: Part,
    state?: string,
    more: Record<string, Part> = {},
  ) => only(world({ a: part, ...more }, state)).needed;
  const states: [Part, string, Record<string, Part>?][] = [
    [{}, "running"],
    [{ status: "Up 2 hours (unhealthy)" }, "unhealthy"],
    [{ status: "Up 2 seconds (health: starting)" }, "running"],
    [{ state: "exited", status: "Exited (1) 2 hours ago" }, "stopped"],
    [{}, "running", { b: { state: "exited", status: "Exited (1)" } }],
    [{}, "deploying"],
    [{}, "unknown"],
  ];
  for (const [part, state, more] of states) {
    for (const image of [
      "traefik:v3",
      "ghcr.io/someone/snakeden@sha256:0a",
      "ghcr.io/moghtech/komodo-core:2",
      "ghcr.io/moghtech/komodo-periphery:2",
    ]) {
      expect(needed({ ...part, image }, state, more)).toBe(true);
    }
    const labels = { "komodo.skip": "" };
    expect(needed({ ...part, labels }, state, more)).toBe(true);
    expect(needed(part, state, more)).toBe(false);
  }
  // Nobody has told the labels yet, with a container and without one.
  const unknown = world({ a: {} });
  unknown.details.clear();
  expect(only(unknown).needed).toBe(true);
  const down = world({ a: { missing: true } }, "down");
  expect(only(down).needed).toBe(true);
  down.configLabels.set("a1", {});
  expect(only(down).needed).toBe(false);
});

test("the image is the one that the container was made from", () => {
  const { services } = only(
    world({ a: { image: "jellyfin:10" }, b: { image: "sha256:0a" } }),
  );
  expect(services.map(({ image }) => image)).toEqual([
    "jellyfin:10",
    "example/other-name:latest",
  ]);
});

test("a second replica belongs to its app", () => {
  const twice = world({ web: {} });
  twice.containers.push({
    ...twice.containers[0]!,
    id: "web2",
    name: "app-web-2",
    state: Types.ContainerStateStatusEnum.Exited,
  });
  twice.details.set("web2", twice.details.get("web")!);
  const apps = buildApps(twice);
  expect(apps).toHaveLength(1);
  expect(apps[0]).toMatchObject({
    state: "partial",
    services: [{ name: "web", state: "partial" }],
  });
});

test("two apps never share an id, also when one is called like the other's spare name", () => {
  const homelab = world({ web: {} });
  const [stack] = homelab.stacks;
  homelab.stacks.push({ ...stack!, id: "a2", name: "app-2" });
  homelab.deployments = [
    {
      id: "d1",
      name: "app",
      info: { server_id: "s1", swarm_id: "", state: "not_deployed", image: "" },
    } as unknown as Types.DeploymentListItem,
  ];
  expect(buildApps(homelab).map(({ id, source }) => `${source} ${id}`)).toEqual(
    [
      "stack home-server/app",
      "stack home-server/app-2",
      "deployment home-server/app-3",
    ],
  );
});

test("a start installs what Git has only when a part of the app has never run", () => {
  const exited = { state: "exited", status: "Exited (0) 2 hours ago" };
  expect(only(world({ web: exited }, "stopped"))).not.toHaveProperty(
    "startInstalls",
  );
  expect(only(world({ web: { missing: true } }, "down"))).toMatchObject({
    actions: ["start"],
    startInstalls: true,
  });
  const failed = { state: "created", status: "Created" };
  expect(only(world({ web: failed }, "stopped"))).toMatchObject({
    actions: ["start"],
    startInstalls: true,
  });
});

test("Komodo 2.3 doesn't tell the project of a container, its label does", () => {
  const old = world({ web: {} });
  old.stacks = [];
  delete old.containers[0]!.compose_project;
  old.details.get("web")!.labels["com.docker.compose.project"] = "by-hand";
  expect(buildApps(old)).toMatchObject([
    { id: "home-server/by-hand", name: "By hand", actions: [] },
  ]);
});

test("the apps' disk is the one that Docker keeps its data on", () => {
  const disk = (mount: string, total_gb: number) => ({
    mount,
    file_system: "ext4",
    used_gb: 1,
    total_gb,
  });
  const total = (...disks: Parameters<typeof listDisks>[0]) =>
    (listDisks(disks)[0]?.usage.totalBytes ?? 0) / 1024 ** 3;
  expect(total(disk("/", 10), disk("/etc/hostname", 20))).toBe(20);
  expect(total(disk("/", 10), disk("/var/lib/docker", 30))).toBe(30);
  expect(total(disk("/boot", 1), disk("/", 10))).toBe(10);
  expect(listDisks([disk("/mnt/tank", 5)])).toEqual([]);
});

test("each disk is listed once, and only real ones", () => {
  const disk = (mount: string, total_gb: number, file_system = "ext4") => ({
    mount,
    file_system,
    used_gb: 1,
    total_gb,
  });
  const names = (...disks: Parameters<typeof listDisks>[0]) =>
    listDisks(disks).map(({ name }) => name);
  // As a container sees one disk
  expect(
    names(disk("/etc/hostname", 80), disk("/opt/stacks", 80), disk("/", 80)),
  ).toEqual(["Disk"]);
  expect(
    names(
      disk("/mnt/backup/photos", 4000),
      disk("/mnt/backup", 4000),
      disk("/", 120),
      disk("/boot/efi", 1, "vfat"),
      disk("/run", 6, "tmpfs"),
      disk("/mnt/nas", 9000, "nfs4"),
      disk("/mnt/usb", 2000, "fuseblk"),
      disk("/tank/photos", 500, "zfs"),
    ),
  ).toEqual(["System disk", "usb", "backup"]);
});

test("labels are found in a deployed config, for Compose and for a swarm", () => {
  const config = `
services:
  a: { image: a, labels: { homepage.name: A } }
  b: { image: b, deploy: { labels: { homepage.name: B } } }
  c: { image: c }
`;
  expect(labelsInConfig(config)).toEqual({
    a: { "homepage.name": "A" },
    b: { "homepage.name": "B" },
    c: {},
  });
  expect(labelsInConfig(undefined)).toEqual({});
  expect(labelsInConfig("a: [")).toEqual({});
});
