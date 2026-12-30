import type { Run } from "../run.ts";
import { Builder, buildkitDigest } from "./builder.ts";
import { Compose } from "./compose.ts";
import { EngineApi } from "./engine-api.ts";
import { type ImageContents, readContents } from "./contents.ts";
import { Exec } from "./exec.ts";
import { LogReader } from "./log-stream.ts";
import {
  type BuildOptions,
  type Container,
  type ContainerName,
  type Docker,
  DockerError,
  type ExecOptions,
  type Image,
  type LogLine,
  type LogOptions,
  type Network,
  type Project,
  type ResolvedProject,
  restartPolicy,
} from "./types.ts";

const projectLabel = "com.docker.compose.project";

/** Reads from the Engine API, and changes apps with Compose. */
export function connectDocker(options: {
  run: Run;
  socket: string;
  emptyFolder: string;
  mark: string;
  home: string;
  /** Where the builder keeps its settings. */
  builderFolder: string;
  path?: string;
}): Docker {
  const { path = process.env.PATH ?? "/usr/bin:/usr/sbin" } = options;
  return new RealDocker(
    new EngineApi(options.socket),
    new Compose({ ...options, path }),
    new Builder({ ...options, path }),
    new Exec({ ...options, path }),
  );
}

class RealDocker implements Docker {
  private readonly api: EngineApi;
  private readonly compose: Compose;
  private readonly builder: Builder;
  private readonly program: Exec;

  constructor(
    api: EngineApi,
    compose: Compose,
    builder: Builder,
    program: Exec,
  ) {
    this.api = api;
    this.compose = compose;
    this.builder = builder;
    this.program = program;
  }

  async containers(project?: string): Promise<Container[]> {
    const label = project ? `${projectLabel}=${project}` : projectLabel;
    const found = await this.list({ label: [label] });
    const all = await Promise.all(
      found.map(({ Id }) => this.api.get(`/containers/${Id}/json`)),
    );
    // One that is gone by now has no answer.
    return all.flatMap((one) =>
      one ? [readContainer(one as ApiContainer)] : [],
    );
  }

  async names(): Promise<ContainerName[]> {
    return (await this.list()).map(({ Names, Labels, Ports }) => {
      const project = Labels?.[projectLabel];
      return {
        name: Names?.[0]?.replace(/^\//, "") ?? "",
        ...(project && { project }),
        ports: (Ports ?? []).flatMap(({ IP, PublicPort, Type }) =>
          PublicPort
            ? [
                {
                  ...(IP && !/^(0\.0\.0\.0|::)$/.test(IP) && { address: IP }),
                  port: PublicPort,
                  protocol: Type,
                },
              ]
            : [],
        ),
      };
    });
  }

  private async list(filters: object = {}): Promise<ApiListed[]> {
    const query = { all: true, filters: JSON.stringify(filters) };
    return (await this.api.get("/containers/json", query)) as ApiListed[];
  }

  async image(reference: string): Promise<Image | undefined> {
    const image = (await this.api.get(`/images/${reference}/json`)) as
      | {
          Created?: string;
          Config?: {
            Volumes?: object | null;
            User?: string;
            Labels?: Record<string, string> | null;
          } | null;
        }
      | undefined;
    return (
      image && {
        volumes: Object.keys(image.Config?.Volumes ?? {}),
        user: image.Config?.User ?? "",
        ...(image.Created && { created: image.Created }),
        labels: image.Config?.Labels ?? {},
      }
    );
  }

  async copyFromImage(
    image: string,
    place: string,
    folder: string,
  ): Promise<void> {
    const hash = new Bun.CryptoHasher("sha256").update(folder).digest("hex");
    const name = `snakeden-copy-${hash.slice(0, 16)}`;
    const cleanUp = async () => {
      // With `v`, volumes without a name go too. This one has a name, and only stands for the folder.
      const query = { force: true, v: true };
      await this.api.change("DELETE", `/containers/${name}`, { query });
      await this.api.change("DELETE", `/volumes/${name}`);
    };
    // A kill may have left something.
    await cleanUp();
    try {
      const DriverOpts = { type: "none", o: "bind", device: folder };
      await this.api.change("POST", "/volumes/create", {
        body: { Name: name, Driver: "local", DriverOpts },
      });
      // Docker copies while it makes the container, which never starts.
      const isMade = await this.api.change("POST", "/containers/create", {
        query: { name },
        body: {
          ...{ Image: image, Entrypoint: ["-"], Cmd: [] },
          NetworkDisabled: true,
          HostConfig: {
            NetworkMode: "none",
            Mounts: [{ Type: "volume", Source: name, Target: place }],
          },
        },
        timeoutMs: 30 * 60_000,
      });
      if (!isMade) throw new DockerError(`The image ${image} isn't here.`);
    } finally {
      await cleanUp();
    }
  }

  async build(options: BuildOptions): Promise<void> {
    await this.builder.build(options);
    await this.removeBuildkits({ besides: buildkitDigest });
  }

  async contentsOf(
    image: string,
    signal: AbortSignal,
  ): Promise<ImageContents | undefined> {
    const about = (await this.api.get(`/images/${image}/json`)) as
      { Config?: Record<string, unknown> | null } | undefined;
    if (!about) return undefined;
    const name = "snakeden-contents";
    const remove = async () => {
      // With `v`, volumes without a name go too.
      const query = { force: true, v: true };
      await this.api.change("DELETE", `/containers/${name}`, { query });
    };
    // A kill may have left it.
    await remove();
    try {
      // It never starts. Docker only shows the files of an image through a container.
      await this.api.change("POST", "/containers/create", {
        query: { name },
        body: {
          ...{ Image: image, Entrypoint: ["-"], Cmd: [] },
          NetworkDisabled: true,
          HostConfig: { NetworkMode: "none" },
        },
        timeoutMs: 5 * 60_000,
      });
      const path = `/containers/${name}/export`;
      const archive = await this.api.open(path, {}, signal);
      if (!archive?.body) return undefined;
      return await readContents(archive.body, settingsIn(about.Config ?? {}));
    } finally {
      await remove();
    }
  }

  async tidyBuilder(isNeeded: boolean): Promise<void> {
    if (!(await this.builder.stop()) || isNeeded) return;
    await this.builder.remove();
    await this.removeBuildkits();
  }

  /** The images of the builder. After an update of the agent, there can be an older one. */
  private async removeBuildkits({ besides = "" } = {}): Promise<void> {
    const [name] = buildkitDigest.split("@");
    const filters = JSON.stringify({ reference: [name] });
    const found = (await this.api.get("/images/json", { filters })) as {
      Id: string;
      RepoDigests?: string[] | null;
    }[];
    for (const { Id, RepoDigests } of found) {
      if (!RepoDigests?.includes(besides)) await this.removeImage(Id);
    }
  }

  async versionsOf(image: string): Promise<string[]> {
    const filters = JSON.stringify({ reference: [`${image}:*`] });
    const found = (await this.api.get("/images/json", { filters })) as {
      RepoTags?: string[] | null;
    }[];
    return found
      .flatMap(({ RepoTags }) => RepoTags ?? [])
      .filter((tag) => tag.startsWith(`${image}:`))
      .map((tag) => tag.slice(image.length + 1));
  }

  async sizesOf(image: string): Promise<number[]> {
    const filters = JSON.stringify({ reference: [`${image}:*`] });
    const found = (await this.api.get("/images/json", { filters })) as {
      Created: number;
      Size: number;
    }[];
    return found.sort((a, b) => b.Created - a.Created).map(({ Size }) => Size);
  }

  async removeImage(reference: string): Promise<void> {
    try {
      await this.api.change("DELETE", `/images/${reference}`);
    } catch (error) {
      // 409: a container uses it.
      if (!(error instanceof DockerError) || error.status !== 409) throw error;
    }
  }

  async listRunning(): Promise<{ id: string; project: string }[]> {
    const filters = { label: [projectLabel], status: ["running"] };
    return (await this.list(filters)).flatMap(({ Id, Labels }) => {
      const project = Labels?.[projectLabel];
      return project ? [{ id: Id, project }] : [];
    });
  }

  async pidOf(container: string): Promise<number | undefined> {
    const found = (await this.api.get(`/containers/${container}/json`)) as
      ApiContainer | undefined;
    // Docker says 0 for one that doesn't run.
    return found?.State.Pid || undefined;
  }

  async logs(
    container: Container,
    { lines, since }: LogOptions,
  ): Promise<LogLine[]> {
    const found: LogLine[] = [];
    const signal = AbortSignal.timeout(30_000);
    const query = { tail: lines, since: since && Date.parse(since) / 1000 };
    await this.readLogs(
      container,
      query,
      (some) => found.push(...some),
      signal,
    );
    return found;
  }

  async followLogs(
    container: Container,
    since: string,
    tell: (lines: LogLine[]) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const query = { follow: true, since: Date.parse(since) / 1000 };
    await this.readLogs(container, query, tell, signal);
  }

  private async readLogs(
    { id, service }: Container,
    query: Record<string, string | number | boolean | undefined>,
    tell: (lines: LogLine[]) => void,
    signal: AbortSignal,
  ) {
    const all = { stdout: true, stderr: true, timestamps: true, ...query };
    const response = await this.api.open(`/containers/${id}/logs`, all, signal);
    if (!response?.body) return;
    const type = response.headers.get("content-type") ?? "";
    const reader = new LogReader(service, type.includes("raw-stream"));
    for await (const bytes of response.body) {
      const lines = reader.read(bytes);
      if (lines.length > 0) tell(lines);
    }
    const rest = reader.end();
    if (rest.length > 0) tell(rest);
  }

  async events(
    tell: (project: string | undefined) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const filters = JSON.stringify({ type: ["container"] });
    const response = await this.api.open("/events", { filters }, signal);
    if (!response?.body) return;
    // What came before this line was open.
    tell(undefined);
    const decoder = new TextDecoder();
    let rest = "";
    for await (const bytes of response.body) {
      const lines = (rest + decoder.decode(bytes, { stream: true })).split(
        "\n",
      );
      rest = lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        const { Action = "", Actor } = JSON.parse(line) as ApiEvent;
        // Health checks run a command in the container, which changes nothing.
        if (/^(exec_|top|attach|resize|copy|export)/.test(Action)) continue;
        const project = Actor?.Attributes?.[projectLabel];
        if (project) tell(project);
      }
    }
  }

  async ensureNetwork(network: Network): Promise<boolean> {
    const { name, subnet, gateway, range } = network;
    const config = { Subnet: subnet, Gateway: gateway, IPRange: range };
    const found = (await this.api.get(`/networks/${name}`)) as
      { IPAM?: { Config?: Partial<typeof config>[] | null } } | undefined;
    if (found) {
      const [now, ...others] = found.IPAM?.Config ?? [];
      const isRight =
        others.length === 0 &&
        now?.Subnet === subnet &&
        now.Gateway === gateway &&
        now.IPRange === range;
      if (isRight) return true;
      // A container that is stopped would never start again without its network.
      if ((await this.list({ network: [name] })).length > 0) return false;
      await this.api.change("DELETE", `/networks/${name}`);
    }
    try {
      const IPAM = { Driver: "default", Config: [config] };
      const body = { Name: name, Driver: "bridge", IPAM };
      await this.api.change("POST", "/networks/create", { body });
    } catch (error) {
      // 409: another app has made it in this moment.
      if (!(error instanceof DockerError) || error.status !== 409) throw error;
    }
    return true;
  }

  resolve(project: Project): Promise<ResolvedProject> {
    return this.compose.resolve(project);
  }

  pull(project: Project): Promise<void> {
    return this.compose.pull(project);
  }

  create(project: Project): Promise<void> {
    return this.compose.create(project);
  }

  async bridges(project: string): Promise<string[]> {
    const filters = { label: [`${projectLabel}=${project}`] };
    const query = { filters: JSON.stringify(filters) };
    const found = (await this.api.get("/networks", query)) as {
      Id: string;
      Driver: string;
      Options?: Record<string, string> | null;
    }[];
    return found
      .filter(({ Driver }) => Driver === "bridge")
      .map(
        ({ Id, Options }) =>
          Options?.["com.docker.network.bridge.name"] ??
          `br-${Id.slice(0, 12)}`,
      );
  }

  up(project: Project): Promise<void> {
    return this.compose.up(project);
  }

  async endRuns(project: string): Promise<void> {
    for (const { id, isOneOff } of await this.containers(project)) {
      if (isOneOff) await this.removeContainer(id);
    }
  }

  async down(name: string, project?: Project): Promise<void> {
    // Compose leaves these alone, and then can't remove their network either.
    await this.endRuns(name);
    try {
      await this.compose.down(project ?? name);
    } catch (error) {
      // Nothing in the files may keep an app from being stopped.
      if (!project) throw error;
      await this.compose.down(name);
    }
    const [left] = await this.containers(name);
    if (left) throw new DockerError(`${left.name} doesn't stop.`);
  }

  async runOnce(
    project: Project,
    service: string,
    onLine: (line: string) => void,
    timeoutMs: number,
  ): Promise<number> {
    try {
      return await this.compose.runOnce(project, service, onLine, timeoutMs);
    } finally {
      // When it took too long, its container is still there.
      for (const one of await this.containers(project.name)) {
        if (one.isOneOff && one.service === service) {
          await this.removeContainer(one.id);
        }
      }
    }
  }

  exec(
    container: Container,
    options: ExecOptions,
  ): Promise<number | undefined> {
    return this.program.run(container.id, options);
  }

  endExec(id: string): Promise<boolean> {
    return this.program.end(id);
  }

  private async removeContainer(id: string): Promise<void> {
    await this.api.change("POST", `/containers/${id}/stop`, {
      timeoutMs: 10 * 60_000,
    });
    try {
      await this.api.change("DELETE", `/containers/${id}`, {
        query: { force: true },
      });
    } catch (error) {
      // 409: it's being removed already, because it was made to go away by itself.
      if (!(error instanceof DockerError) || error.status !== 409) throw error;
    }
  }
}

type Labels = Record<string, string>;
type ApiListed = {
  Id: string;
  Names?: string[];
  Labels?: Labels | null;
  Ports?: { IP?: string; PublicPort?: number; Type: string }[] | null;
};
type ApiContainer = {
  Id: string;
  Name: string;
  RestartCount?: number;
  State: {
    Status: Container["state"];
    Pid?: number;
    ExitCode: number;
    OOMKilled?: boolean;
    Error?: string;
    StartedAt?: string;
    Health?: { Status: string };
  };
  Config: { Image: string; Labels?: Labels | null };
  HostConfig: { RestartPolicy?: { Name: string } };
  NetworkSettings?: {
    Networks?: Record<
      string,
      { DNSNames?: string[] | null; IPAddress?: string }
    >;
  };
};
type ApiEvent = {
  Action?: string;
  Actor?: { Attributes?: Labels };
};

/** Docker only has a sentence about it. Other programs of the machine use ports that Docker doesn't know. */
export function readStartProblem(error = ""): Container["startProblem"] {
  const [, at, why] =
    /failed to bind host port (\S+)\/\w+: (address already in use|cannot assign requested address)/.exec(
      error,
    ) ?? [];
  if (at) {
    const is = why!.startsWith("address") ? "port-in-use" : "no-address";
    return { is, at };
  }
  const [, device] =
    /adding custom device "([^"]+)": no such file/.exec(error) ?? [];
  return device ? { is: "no-device", at: device } : undefined;
}

function readContainer(one: ApiContainer): Container {
  const labels = one.Config.Labels ?? {};
  const project = labels[projectLabel];
  const version = labels["org.opencontainers.image.version"];
  const health = one.State.Health?.Status;
  const startedAt = one.State.StartedAt;
  const failure = one.State.Error
    ? "start"
    : one.State.OOMKilled
      ? "memory"
      : undefined;
  const startProblem = readStartProblem(one.State.Error);
  return {
    id: one.Id,
    name: one.Name.replace(/^\//, ""),
    ...(project && { project }),
    service: labels["com.docker.compose.service"] ?? "",
    isOneOff: labels["com.docker.compose.oneoff"]?.toLowerCase() === "true",
    image: one.Config.Image,
    ...(version && { version }),
    state: one.State.Status,
    ...((health === "starting" ||
      health === "healthy" ||
      health === "unhealthy") && { health }),
    exitCode: one.State.ExitCode,
    ...(failure && { failure }),
    ...(startProblem && { startProblem }),
    restarts: one.RestartCount ?? 0,
    restart: restartPolicy(one.HostConfig.RestartPolicy?.Name),
    // One that has never started has the year 1.
    ...(startedAt &&
      Date.parse(startedAt) > 0 && {
        startedAt: new Date(startedAt).toISOString(),
      }),
    networks: Object.entries(one.NetworkSettings?.Networks ?? {}).flatMap(
      ([network, { DNSNames, IPAddress }]) =>
        IPAddress
          ? [{ network, names: DNSNames ?? [], address: IPAddress }]
          : [],
    ),
  };
}

/** Labels aren't among them, because many images only have the day of their build there. */
const settingsIn = (config: Record<string, unknown>): string =>
  JSON.stringify(
    [
      ...["Entrypoint", "Cmd", "Env", "User", "WorkingDir", "Volumes"],
      ...["ExposedPorts", "Healthcheck", "StopSignal", "Shell"],
    ].map((key) => {
      const value = config[key] ?? null;
      return key === "Env" && Array.isArray(value) ? value.toSorted() : value;
    }),
  );
