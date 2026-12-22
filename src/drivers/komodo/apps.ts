import type { Types } from "komodo_client";
import type { App, AppAction, AppService, RunState } from "../../core/types.ts";
import { type Labels, present } from "./labels.ts";

/** What only a container's own details tell. They never change while the container exists. */
export type Details = { labels: Labels; restartPolicy: string };

/** A container as the den knows it. */
export type ContainerView = {
  id: string;
  name: string;
  server: string;
  project?: string;
  service: string;
  image?: string;
  state: RunState;
  /** Somebody paused it with Docker or Komodo. It counts as stopped, but "start" alone fails. */
  paused: boolean;
  /** It has never run, for example because Docker couldn't start it. */
  isNew: boolean;
  /** The container did its job and isn't meant to run on, such as a database migration. */
  finished: boolean;
  /** Komodo has told the labels. */
  labelsKnown: boolean;
  labels: Labels;
};

/** An app together with what the driver needs to act on it. */
export type KnownApp = App & {
  source: "stack" | "deployment" | "outside";
  /** Komodo's name for the app. */
  komodoName: string;
  server: string;
  swarm: boolean;
  /**
   * It can be started again from its files. "update" is offered only while it runs, but new settings
   * may be just what brings back an app that is down.
   */
  canDeploy: boolean;
  containers: { name: string; service: string; paused: boolean }[];
  /** This app contains the Komodo that the den talks to. */
  runsKomodo: boolean;
  /** This app is SnakeDen itself, so some changes to it end the den. */
  runsDen: boolean;
  /** As in `AppFiles`: nothing here may stop it, whatever state it is in. */
  needed: boolean;
};

export type AppsWorld = {
  machines: { id: string; komodoServer: string }[];
  servers: Types.ServerListItem[];
  swarms: Types.SwarmListItem[];
  stacks: Types.StackListItem[];
  services: Types.StackService[];
  deployments: Types.DeploymentListItem[];
  containers: Types.ContainerListItem[];
  /** By container id. */
  details: Map<string, Details>;
  /** For apps without containers: the labels in the config that Komodo deployed last, by stack id. */
  configLabels: Map<string, Record<string, Labels>>;
  /** The ids of containers that were seen in Docker's restart loop a moment ago. */
  crashing: Set<string>;
};

/** `before` are the apps of the last look, which keep their ids. */
export function buildApps(
  world: AppsWorld,
  before: KnownApp[] = [],
): KnownApp[] {
  const machineOf = new Map<string, string>();
  for (const server of world.servers) {
    const machine = world.machines.find(
      ({ komodoServer }) => komodoServer === server.name,
    );
    if (machine) machineOf.set(server.id, machine.id);
  }
  // A swarm has no single machine. Its apps go to the first one that the den knows.
  const swarmMachine = (id: string) =>
    world.swarms
      .find((swarm) => swarm.id === id)
      ?.info.server_ids.map((server) => machineOf.get(server))
      .find((machine) => machine !== undefined);

  const containers = world.containers.map((item) => viewContainer(item, world));
  const taken = new Set<string>();
  const apps: KnownApp[] = [];

  for (const stack of world.stacks) {
    if (stack.template) continue;
    const swarm = stack.info.swarm_id !== "";
    const machineId = swarm
      ? swarmMachine(stack.info.swarm_id)
      : machineOf.get(stack.info.server_id);
    const services = world.services.filter(
      // Komodo lists services of unused profiles too, which nobody expects to run.
      ({ stack_id, not_deployed }) => stack_id === stack.id && !not_deployed,
    );
    const names = new Map(
      services.map(({ container, service }) => [container?.name, service]),
    );
    const project = containers.find(
      ({ server, name }) => server === stack.info.server_id && names.has(name),
    )?.project;
    // Komodo names one container per service. The project has the replicas too.
    const own = containers
      .filter(
        (container) =>
          !swarm &&
          container.server === stack.info.server_id &&
          (names.has(container.name) ||
            (project !== undefined && container.project === project)),
      )
      .map((container) => ({
        ...container,
        service: names.get(container.name) ?? container.service,
      }));
    for (const { id } of own) taken.add(id);
    if (!machineId) continue;

    const labels = world.configLabels.get(stack.id) ?? {};
    apps.push(
      describe({
        labelsKnown: own.length > 0 || world.configLabels.has(stack.id),
        source: "stack",
        komodoName: stack.name,
        machineId,
        server: stack.info.server_id,
        swarm,
        containers: own,
        services: services.map(({ service, state, image, container }) => ({
          name: service,
          image: (container && imageOf(container)) ?? image,
          // Without a container there is nothing that runs, if Komodo can tell at all.
          state:
            stack.info.state === "unknown"
              ? "unknown"
              : swarm
                ? swarmState(state)
                : "stopped",
          labels: labels[service] ?? {},
        })),
        busy: stack.info.state === "deploying",
        unreachable: stack.info.state === "unknown",
        updateAvailable: stack.info.services.some(
          ({ update_available }) => update_available,
        ),
      }),
    );
  }

  for (const deployment of world.deployments) {
    if (deployment.template) continue;
    const { info } = deployment;
    const swarm = info.swarm_id !== "";
    const machineId = swarm
      ? swarmMachine(info.swarm_id)
      : machineOf.get(info.server_id);
    const own = containers.filter(
      ({ server, name }) =>
        !swarm &&
        server === info.server_id &&
        name === (info.custom_name || deployment.name),
    );
    for (const { id } of own) taken.add(id);
    if (!machineId) continue;
    apps.push(
      describe({
        source: "deployment",
        komodoName: deployment.name,
        machineId,
        server: info.server_id,
        swarm,
        containers: own,
        services: [
          {
            name: deployment.name,
            image: info.image,
            state: deploymentState(info.state),
            labels: {},
          },
        ],
        busy: info.state === "deploying",
        unreachable: info.state === "unknown",
        updateAvailable: info.update_available,
      }),
    );
  }

  const outside = Map.groupBy(
    containers.filter(
      ({ id, server, project }) =>
        project && !taken.has(id) && machineOf.has(server),
    ),
    ({ server, project }) => `${server}/${project}`,
  );
  for (const own of outside.values()) {
    const { server, project } = own[0]!;
    apps.push(
      describe({
        source: "outside",
        komodoName: project!,
        machineId: machineOf.get(server)!,
        server,
        swarm: false,
        containers: own,
        services: [],
        busy: false,
        unreachable: false,
        updateAvailable: false,
      }),
    );
  }

  return withUniqueIds(apps, before);
}

type Service = AppService & { labels: Labels };

function describe(found: {
  source: KnownApp["source"];
  komodoName: string;
  machineId: string;
  server: string;
  swarm: boolean;
  containers: ContainerView[];
  /** What Komodo expects to run. Containers replace the entries of the same name. */
  services: Service[];
  /** Missing when only the containers can tell. */
  labelsKnown?: boolean;
  busy: boolean;
  unreachable: boolean;
  updateAvailable: boolean;
}): KnownApp {
  const { containers, source, labelsKnown = true } = found;
  const byService = Map.groupBy(containers, ({ service }) => service);
  const imageFor = (name: string) =>
    found.services.find((service) => service.name === name)?.image ?? "";
  // The container of a deployment has no service name of its own.
  const services: Service[] =
    source === "deployment" && containers.length > 0
      ? containers.map((container) => ({
          ...container,
          name: found.komodoName,
          image: container.image ?? imageFor(found.komodoName),
        }))
      : [
          ...found.services.filter(({ name }) => !byService.has(name)),
          ...[...byService].map(([name, replicas]) => ({
            name,
            image: replicas[0]!.image ?? imageFor(name),
            state: combine(replicas),
            labels: replicas[0]!.labels,
          })),
        ];
  services.sort((a, b) => a.name.localeCompare(b.name));

  const expected = services.filter(
    ({ name }) =>
      !byService.get(name)?.every(({ finished }) => finished) ||
      services.length === 1,
  );
  const state = found.unreachable
    ? "unknown"
    : found.busy
      ? "starting"
      : combine(expected);
  const images = services.map(({ image }) => image);
  const runsKomodo = images.some((image) => isImage(image, "komodo-core"));
  const runsPeriphery = images.some((image) =>
    isImage(image, "komodo-periphery"),
  );
  const mustKeepRunning =
    images.some((image) => isImage(image, "traefik", "snakeden")) ||
    services.some(({ labels }) => "komodo.skip" in labels) ||
    containers.some((one) => "komodo.skip" in one.labels || !one.labelsKnown) ||
    !labelsKnown;
  const actions = actionsFor({
    source,
    state,
    swarm: found.swarm,
    runsKomodo,
    runsPeriphery,
    mustKeepRunning,
  });

  return {
    id: `${found.machineId}/${found.komodoName}`,
    // A container that has never run can be left from a deploy that failed, with settings that Git
    // doesn't have anymore.
    ...(source === "stack" &&
      actions.includes("start") &&
      (containers.length === 0 || containers.some(({ isNew }) => isNew)) && {
        startInstalls: true,
      }),
    machineId: found.machineId,
    ...present(found.komodoName, services),
    state,
    services: services.map(({ name, image, state }) => ({
      name,
      image,
      state,
    })),
    updateAvailable: found.updateAvailable,
    actions,
    source,
    komodoName: found.komodoName,
    server: found.server,
    swarm: found.swarm,
    canDeploy:
      source !== "outside" &&
      state !== "unknown" &&
      !runsKomodo &&
      !runsPeriphery,
    containers: containers.map(({ name, service, paused }) => ({
      name,
      paused,
      service: source === "deployment" ? found.komodoName : service,
    })),
    runsKomodo,
    runsDen: images.some((image) => isImage(image, "snakeden")),
    needed: runsKomodo || runsPeriphery || mustKeepRunning,
  };
}

/**
 * SnakeDen never offers to stop what it depends on: Komodo, Traefik, the den itself, and whatever
 * carries Komodo's own label for "never stop this", `komodo.skip`. While the labels aren't known, it
 * doesn't offer that either.
 */
function actionsFor(app: {
  source: KnownApp["source"];
  state: RunState;
  swarm: boolean;
  runsKomodo: boolean;
  runsPeriphery: boolean;
  mustKeepRunning: boolean;
}): AppAction[] {
  if (app.source === "outside" || app.state === "unknown") return [];
  // An update runs inside Periphery. It would remove the container that it runs in and leave
  // Komodo down. The driver can restart Core, but nothing restarts Periphery from within.
  if (app.runsKomodo) return ["restart"];
  if (app.runsPeriphery) return [];
  // Komodo can't start, stop or restart an app in a swarm. It can only deploy it again.
  if (app.swarm) return ["update"];
  if (app.state === "stopped") return ["start"];
  const actions: AppAction[] = ["restart", "update"];
  if (!app.mustKeepRunning) actions.unshift("stop");
  if (app.state === "partial") actions.unshift("start");
  return actions;
}

export function isImage(image: string, ...names: string[]): boolean {
  const name = image.split("@")[0]!.split("/").at(-1)!.split(":")[0]!;
  return names.includes(name);
}

function viewContainer(
  item: Types.ContainerListItem,
  { details, crashing }: AppsWorld,
): ContainerView {
  const id = item.id ?? "";
  const { labels = {}, restartPolicy = "" } = details.get(id) ?? {};
  const status = item.status ?? "";
  return {
    id,
    name: item.name,
    server: item.server_id ?? "",
    // Komodo tells the project itself since 2.4.
    project: item.compose_project || labels["com.docker.compose.project"],
    service: labels["com.docker.compose.service"] ?? item.name,
    image: imageOf(item),
    state: containerState(item.state, status, crashing.has(id)),
    paused: item.state === "paused",
    isNew: item.state === "created",
    finished:
      status.startsWith("Exited (0)") &&
      !["always", "unless-stopped"].includes(restartPolicy),
    labelsKnown: details.has(id),
    labels,
  };
}

/**
 * The image that a container was made from. Docker gives only an id once the tag has moved on. Then
 * the image that Komodo gives the service has to do. It is the second choice, because Komodo picks
 * any of the names that one image has, so Jellyfin can turn up with the name of another app.
 */
function imageOf({ image }: Types.ContainerListItem): string | undefined {
  return image && !image.startsWith("sha256:") ? image : undefined;
}

/** `status` is Docker's text, such as "Up 5 minutes (unhealthy)". Komodo 2.3 has no other field. */
export function containerState(
  state: string,
  status: string,
  crashing: boolean,
): RunState {
  switch (state) {
    case "running":
      if (status.includes("(unhealthy)")) return "unhealthy";
      if (status.includes("(health: starting)")) return "starting";
      return crashing ? "unhealthy" : "running";
    // Docker says this only between two tries to start something that keeps failing.
    case "restarting":
      return "unhealthy";
    case "":
      return "unknown";
    default:
      return "stopped";
  }
}

function swarmState(state: string): RunState {
  switch (state) {
    case "Healthy":
      return "running";
    case "Unhealthy":
      return "unhealthy";
    case "Down":
      return "stopped";
    default:
      return "unknown";
  }
}

function deploymentState(state: string): RunState {
  switch (state) {
    case "running":
      return "running";
    case "deploying":
      return "starting";
    case "unhealthy":
    case "restarting":
      return "unhealthy";
    case "unknown":
      return "unknown";
    default:
      return "stopped";
  }
}

function combine(parts: { state: RunState }[]): RunState {
  const states = new Set(parts.map(({ state }) => state));
  if (states.size === 1) return [...states][0]!;
  if (states.size === 0) return "stopped";
  if (states.has("stopped")) return "partial";
  for (const state of ["unhealthy", "starting", "unknown"] as const) {
    if (states.has(state)) return state;
  }
  return "running";
}

/**
 * A stack, a deployment and a project outside Komodo can share a name on one machine. When one of them
 * goes away, the others keep their ids: a browser may still ask whether to stop the one that is gone.
 */
function withUniqueIds(apps: KnownApp[], before: KnownApp[]): KnownApp[] {
  const ids = new Set(apps.map(({ id }) => id));
  const last = apps.map(
    (app) =>
      before.find(
        ({ source, komodoName, machineId }) =>
          source === app.source &&
          komodoName === app.komodoName &&
          machineId === app.machineId,
      )?.id,
  );
  const taken = new Set(last);
  return apps.map((app, index) => {
    let id = last[index];
    if (id) return { ...app, id };
    id = app.id;
    // Another app can really be called "media-2".
    for (let i = 2; taken.has(id); i++) {
      const next = `${app.id}-${i}`;
      if (!ids.has(next)) id = next;
    }
    taken.add(id);
    return { ...app, id };
  });
}
