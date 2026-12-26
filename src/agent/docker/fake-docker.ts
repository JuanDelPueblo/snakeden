import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { YAML } from "bun";
import { run } from "../run.ts";
import { readProject } from "./compose.ts";
import type { ImageContents } from "./contents.ts";
import { readEnv } from "./env-file.ts";
import {
  type BuildOptions,
  type Container,
  type ContainerName,
  type Docker,
  DockerError,
  type ExecOptions,
  type Image,
  type LogLine,
  type Network,
  type Project,
  type ResolvedProject,
  restartPolicy,
} from "./types.ts";

/** Linux has no process with such a number. */
const firstPid = 100_000_000;

/**
 * Plays Docker in memory. The tag of an image says how its container behaves:
 * a number runs, and writes the number into its data, as a program does that changes its database. It
 * can't read what a higher number has written, and ends again and again.
 * "…-crashes", "…-sick" and "…-refuses" don't work, "…-missing" can't be downloaded, and "…-done" ends
 * by itself.
 */
export class FakeDocker implements Docker {
  running = new Map<string, Container[]>();
  readonly images = new Set<string>();
  readonly networks = new Set<string>();
  readonly calls: string[] = [];
  readonly others: ContainerName[] = [];
  /** By image. */
  readonly facts = new Map<string, Image>();
  /** The sign-ins that the last build got. */
  auths: BuildOptions["auths"] = {};
  /** Images that were built from code that doesn't work. */
  readonly crashing = new Set<string>();
  /** The same for others whose name doesn't say how they are, such as "-sick". By image. */
  behaviours = new Map<string, string>();
  /** Files that an image has, by its name and the folder. */
  readonly contents = new Map<string, Record<string, string>>();
  /** What each build downloads now, in place of packages. */
  downloads: () => string = () => "";
  private readonly built = new Map<string, ImageContents>();
  private readonly labels = new Map<string, Record<string, string>>();
  isSlowToRead = false;
  /** How large each image is. */
  bytes = 1e6;
  /** The exit codes of automations, by service. */
  readonly codes = new Map<string, number>();
  /** Projects whose containers look as if they ran, but Docker has already told them to end. */
  readonly stopping = new Set<string>();
  /** Automations that only end when somebody ends them. */
  readonly endless = new Set<string>();
  /** The containers whose first process somebody has asked for. */
  private readonly processes: string[] = [];
  private readonly ends = new Map<string, () => void>();
  private number = 0;
  private tell: ((project: string | undefined) => void) | undefined;
  private disconnect?: () => void;

  async containers(project?: string): Promise<Container[]> {
    return structuredClone(
      project
        ? (this.running.get(project) ?? [])
        : [...this.running.values()].flat(),
    );
  }

  async names(): Promise<ContainerName[]> {
    return this.others;
  }

  async image(reference: string): Promise<Image | undefined> {
    if (!this.images.has(reference)) return undefined;
    const created = "2026-01-01T00:00:00Z";
    const labels = this.labels.get(reference);
    return {
      ...{ volumes: [], user: "", created, ...(labels && { labels }) },
      ...this.facts.get(reference),
    };
  }

  async copyFromImage(image: string, place: string, folder: string) {
    this.calls.push(`copy ${place} of ${image}`);
    for (const [name, text] of Object.entries(
      this.contents.get(`${image} ${place}`) ?? {},
    )) {
      writeFileSync(join(folder, name), text);
    }
  }

  async build({
    image,
    context,
    dockerfile,
    labels,
    secrets,
    auths,
    onLine,
    signal,
  }: BuildOptions) {
    this.calls.push(`build ${image}`);
    this.auths = auths;
    onLine(`#1 building ${readFileSync(dockerfile, "utf8").trim()}`);
    for (const file of Object.values(secrets)) {
      onLine(`with ${readFileSync(file, "utf8")}`);
    }
    while (existsSync(join(context, "endless"))) {
      if (signal.aborted) throw new Error("docker was stopped.");
      await Bun.sleep(5);
    }
    if (existsSync(join(context, "broken"))) {
      throw new DockerError("failed to solve: exit code: 1");
    }
    if (existsSync(join(context, "crashes"))) this.crashing.add(image);
    this.images.add(image);
    this.labels.set(image, labels);
    const files = readdirSync(context, { recursive: true }) as string[];
    this.built.set(image, {
      settings: "",
      files: new Map([
        ...files.map((path): [string, string] => {
          const file = join(context, path);
          return [
            path,
            statSync(file).isFile() ? readFileSync(file, "utf8") : "",
          ];
        }),
        ["usr/bin/downloaded", this.downloads()],
      ]),
      packages: new Map(),
    });
  }

  async sizesOf(image: string) {
    return (await this.versionsOf(image)).map(() => this.bytes);
  }

  async contentsOf(image: string, signal: AbortSignal) {
    this.calls.push(`read ${image}`);
    while (this.isSlowToRead) {
      signal.throwIfAborted();
      await Bun.sleep(5);
    }
    return this.images.has(image) ? this.built.get(image) : undefined;
  }

  async tidyBuilder(isNeeded: boolean) {
    this.calls.push(isNeeded ? "stop builder" : "remove builder");
  }

  async versionsOf(image: string) {
    return [...this.images]
      .filter((one) => one.startsWith(`${image}:`))
      .map((one) => one.slice(image.length + 1));
  }

  async removeImage(reference: string): Promise<void> {
    this.calls.push(`remove ${reference}`);
    this.images.delete(reference);
  }

  async listRunning() {
    return [...this.running].flatMap(([project, containers]) =>
      containers
        .filter(({ state }) => state === "running")
        .map(({ id }) => ({ id, project })),
    );
  }

  async pidOf(container: string): Promise<number> {
    return firstPid + this.processes.push(container) - 1;
  }

  /** The files of Linux, with some about the containers. Each uses 2 MB, and time whenever it's looked at. */
  async readText(path: string): Promise<string> {
    const pid = Number(/^\/proc\/(\d+)\/cgroup$/.exec(path)?.[1]);
    const container = this.processes[pid - firstPid];
    if (container) return `0::/fake/${container}\n`;
    if (!path.startsWith("/sys/fs/cgroup/fake/")) {
      return await readFile(path, "utf8");
    }
    if (path.endsWith("/cpu.stat")) {
      return `usage_usec ${(this.number += 10_000)}\n`;
    }
    return path.endsWith("/memory.current")
      ? "5000000\n"
      : "active_file 1000000\ninactive_file 1500000\nslab_reclaimable 500000\n";
  }

  async logs(container: Container): Promise<LogLine[]> {
    const text = `${container.image} says hello`;
    const at = "2026-01-01T00:00:00.000Z";
    return [{ at, service: container.service, stream: "stdout", text }];
  }

  async followLogs(
    container: Container,
    _: string,
    tell: (lines: LogLine[]) => void,
  ): Promise<void> {
    tell(await this.logs(container));
  }

  async events(
    tell: (project: string | undefined) => void,
    signal: AbortSignal,
  ): Promise<void> {
    this.tell = tell;
    tell(undefined);
    const { promise, resolve } = Promise.withResolvers<void>();
    const close = () => resolve();
    this.disconnect = close;
    signal.addEventListener("abort", close, { once: true });
    if (!signal.aborted) await promise;
    signal.removeEventListener("abort", close);
    this.disconnect = undefined;
    this.tell = undefined;
  }

  /** A restart of Docker closes the event stream. Only some services start again. */
  restartDaemon(): void {
    for (const containers of this.running.values()) {
      for (const one of containers) {
        if (
          ["running", "restarting", "paused"].includes(one.state) &&
          (one.restart === "on-failure" || one.restart === "no")
        ) {
          one.state = "exited";
        }
      }
    }
    this.disconnect?.();
  }

  /** Changes containers behind the back of the agent. */
  change(project: string, change: Partial<Container>): void {
    for (const one of this.running.get(project) ?? [])
      Object.assign(one, change);
    this.tell?.(project);
  }

  async create(project: Project): Promise<void> {
    this.calls.push(`create ${project.name}`);
  }

  async bridges(project: string): Promise<string[]> {
    return [`br-${project}`];
  }

  async ensureNetwork({ name }: Network): Promise<boolean> {
    this.networks.add(name);
    return true;
  }

  async resolve(project: Project): Promise<ResolvedProject> {
    const values: Record<string, string> = {
      ...readEnv(readFileSync(project.envFile, "utf8")),
      ...project.variables,
    };
    const text = readFileSync(project.file, "utf8").replace(
      /\$\{(\w+)\}/g,
      (_, name: string) => values[name] ?? "",
    );
    const { services, ...rest } = YAML.parse(text) as {
      services: Record<string, { volumes?: string[]; ports?: string[] }>;
    };
    const long = Object.entries(services).map(([name, service]) => [
      name,
      {
        ...service,
        volumes: service.volumes?.map((volume) => {
          const [from = "", target, mode] = volume.split(":");
          const source = from.startsWith("./")
            ? join(project.folder, from)
            : from;
          const type = source.startsWith("/") ? "bind" : "volume";
          return { type, source, target, read_only: mode === "ro" };
        }),
        ports: service.ports?.map((port) => {
          const [published, target = ""] = port.split(":");
          const [number, protocol = "tcp"] = target.split("/");
          return { published, target: number, protocol };
        }),
      },
    ]);
    return readProject({
      ...rest,
      name: project.name,
      services: Object.fromEntries(long),
    });
  }

  async pull(project: Project): Promise<void> {
    this.calls.push(`pull ${project.name}`);
    for (const { image = "" } of (await this.resolve(project)).services) {
      if (this.images.has(image)) continue;
      if (image.endsWith("-missing")) {
        throw new DockerError(`manifest for ${image} not found`);
      }
      this.images.add(image);
    }
  }

  async up(project: Project): Promise<void> {
    this.calls.push(`up ${project.name}`);
    const { services } = await this.resolve(project);
    const before = this.running.get(project.name) ?? [];
    const now: Container[] = [];
    this.running.set(project.name, now);
    for (const { name, image = "", profiles, mounts, restart } of services) {
      if (profiles.length > 0) continue;
      if (!this.images.has(image)) await this.pull(project);
      const same = before.find(
        (one) => one.service === name && one.image === image,
      );
      if (same?.state === "running") {
        const end = { state: "exited", exitCode: 143 } as const;
        now.push(this.stopping.has(project.name) ? { ...same, ...end } : same);
        continue;
      }
      if (image.endsWith("-refuses")) {
        throw new DockerError(
          "driver failed programming external connectivity",
        );
      }
      const data = mounts.find(({ target }) => target === "/data")?.source;
      const behaviour = data ? this.useData(data, image) : image;
      now.push({
        ...{ id: `${++this.number}`, name: `${project.name}-${name}-1` },
        ...{ project: project.name, service: name, isOneOff: false, image },
        ...behaviourOf(
          this.crashing.has(image)
            ? "-crashes"
            : (this.behaviours.get(image) ?? behaviour),
        ),
        hasFailed: false,
        restart: restartPolicy(restart),
        startedAt: new Date(0).toISOString(),
        networks: [],
      });
    }
  }

  /** What the program in a container does with its data. */
  private useData(folder: string, image: string): string {
    if (!existsSync(folder)) mkdirSync(folder, { recursive: true });
    const file = join(folder, "written-by");
    const own = Number.parseInt(image.split(":")[1] ?? "", 10) || 0;
    const written = existsSync(file) ? readFileSync(file, "utf8") : "";
    const newest = Math.max(0, ...written.split("\n").map(Number));
    if (newest > own) return "-crashes";
    if (newest < own) appendFileSync(file, `${own}\n`);
    return image;
  }

  async endRuns(project: string): Promise<void> {
    this.ends.get(project)?.();
  }

  /** Called while containers are being stopped. */
  whileStopping = async () => {};

  async down(project: string): Promise<void> {
    this.calls.push(`down ${project}`);
    this.stopping.add(project);
    await this.whileStopping();
    this.stopping.delete(project);
    this.running.delete(project);
  }

  async runOnce(
    project: Project,
    service: string,
    onLine: (line: string) => void,
  ): Promise<number> {
    this.calls.push(`run ${project.name} ${service}`);
    onLine(`${service} did something`);
    if (this.endless.has(service)) {
      await new Promise<void>((resolve) =>
        this.ends.set(project.name, resolve),
      );
      return 137;
    }
    return this.codes.get(service) ?? 0;
  }

  /** Runs in a real shell, outside of any container. */
  async exec(
    { project = "", service }: Container,
    { command, user, id, onLine }: ExecOptions,
  ): Promise<number | undefined> {
    this.calls.push(`exec ${project} ${service}${user ? ` as ${user}` : ""}`);
    if (this.endless.has(command)) {
      onLine("It goes on");
      await new Promise<void>((resolve) => this.ends.set(id, resolve));
      return 137;
    }
    const { code } = await run(["sh", "-c", command], { onLine });
    return code;
  }

  /** Whether commands wait for something that not even SIGKILL ends. */
  isStuck = false;

  async endExec(id: string): Promise<boolean> {
    this.calls.push(`end exec ${id}`);
    if (!this.isStuck) this.ends.get(id)?.();
    return !this.isStuck;
  }
}

function behaviourOf(
  image: string,
): Pick<Container, "state" | "health" | "exitCode" | "restarts"> {
  if (image.endsWith("-crashes")) {
    return { state: "restarting", exitCode: 1, restarts: 9 };
  }
  if (image.endsWith("-sick")) {
    return {
      ...{ state: "running", health: "unhealthy", exitCode: 0, restarts: 0 },
    };
  }
  if (image.endsWith("-done")) {
    return { state: "exited", exitCode: 0, restarts: 0 };
  }
  return { state: "running", exitCode: 0, restarts: 0 };
}
