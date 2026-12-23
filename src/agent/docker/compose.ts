import type { Run } from "../run.ts";
import {
  DockerError,
  type Project,
  type ResolvedProject,
  type ResolvedService,
} from "./types.ts";

const minute = 60_000;

/** The program `docker compose`. */
export class Compose {
  private readonly options: ComposeOptions;

  constructor(options: ComposeOptions) {
    this.options = options;
  }

  async resolve(project: Project): Promise<ResolvedProject> {
    // Only this one notices a service that waits for one that never starts.
    await this.run(project, ["config", "--quiet"]);
    const all = ["--profile", "*", "config", "--format", "json"];
    return readProject(JSON.parse(await this.run(project, all)));
  }

  async pull(project: Project): Promise<void> {
    const all = ["--profile", "*", "pull", "--policy", "missing"];
    await this.run(project, all, { timeoutMs: 120 * minute });
  }

  async create(project: Project): Promise<void> {
    const command = ["create", "--remove-orphans", "--pull", "missing"];
    await this.run(project, command, { timeoutMs: 60 * minute });
  }

  async up(project: Project): Promise<void> {
    // It waits for health checks and for services that others need the end of.
    const command = ["up", "--detach", "--remove-orphans", "--pull", "missing"];
    await this.run(project, command, { timeoutMs: 60 * minute });
  }

  async down(project: Project | string): Promise<void> {
    await this.run(project, ["down", "--remove-orphans"], {
      timeoutMs: 30 * minute,
    });
  }

  async runOnce(
    project: Project,
    service: string,
    onLine: (line: string) => void,
    timeoutMs: number,
  ): Promise<number> {
    const { code } = await this.start(
      project,
      ["run", "--rm", "--no-TTY", "--quiet-pull", service],
      { onLine, timeoutMs },
    );
    return code;
  }

  private async run(
    project: Project | string,
    command: string[],
    options: { timeoutMs?: number } = {},
  ): Promise<string> {
    const { code, out, error } = await this.start(project, command, options);
    if (code === 0) return out;
    throw new DockerError(lastWords(error) || `Compose ended with ${code}.`);
  }

  private async start(
    project: Project | string,
    command: string[],
    options: { timeoutMs?: number; onLine?: (line: string) => void },
  ) {
    const { run, socket, emptyFolder, path, mark, home } = this.options;
    const name = typeof project === "string" ? project : project.name;
    const variables = typeof project === "string" ? {} : project.variables;
    const files =
      typeof project === "string"
        ? []
        : [
            ...["--project-directory", project.folder],
            ...["--file", project.file, "--env-file", project.envFile],
          ];
    return await run(
      [
        // Compose prefers what is in its environment to the file with the secrets, so it gets only this.
        // Without a file, it would also look for one in the folder where it starts.
        ...["env", "--ignore-environment", `--chdir=${emptyFolder}`],
        ...[`PATH=${path}`, `HOME=${home}`, "LC_ALL=C"],
        ...[`DOCKER_HOST=unix://${socket}`, mark],
        ...Object.entries(variables).map(([key, value]) => `${key}=${value}`),
        ...["docker", "compose", "--ansi", "never", "--project-name", name],
        ...files,
        ...command,
      ],
      options,
    );
  }
}

export type ComposeOptions = {
  run: Run;
  socket: string;
  /** Where nobody puts a Compose file. */
  emptyFolder: string;
  /** Where the programs are. */
  path: string;
  /** Docker's sign-ins are in there. */
  home: string;
  /** Something for its environment, such as "NAME=value", by which its process can be found. */
  mark: string;
};

/** The last thing that Compose said, without what led up to it. */
export function lastWords(error: string): string {
  const lines = error
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^time=.* level=warning /.test(line));
  const last = lines.at(-1) ?? "";
  return last.replace(/^Error response from daemon: /, "");
}

type Json = Record<string, unknown>;
const dataOf = (value: unknown): Json =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];
const textOf = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** Reads what `docker compose config` says. It has only the long forms. */
export function readProject(json: unknown): ResolvedProject {
  const { name, services, volumes, configs, secrets } = dataOf(json);
  const all = Object.entries(dataOf(services)).map(
    ([service, value]) => [service, dataOf(value)] as const,
  );
  const awaited = new Set(
    all.flatMap(([, { depends_on }]) =>
      Object.entries(dataOf(depends_on))
        .filter(
          ([, value]) =>
            dataOf(value).condition === "service_completed_successfully",
        )
        .map(([service]) => service),
    ),
  );
  return {
    name: String(name),
    services: all.map(([service, value]) =>
      readService(service, value, awaited.has(service)),
    ),
    volumes: Object.keys(dataOf(volumes)),
    files: [configs, secrets].flatMap((kind) =>
      Object.values(dataOf(kind)).flatMap(
        (value) => textOf(dataOf(value).file) ?? [],
      ),
    ),
  };
}

function readService(
  name: string,
  value: Json,
  isAwaitedToEnd: boolean,
): ResolvedService {
  const image = textOf(value.image);
  const restart = textOf(value.restart);
  const containerName = textOf(value.container_name);
  const user = textOf(value.user);
  return {
    name,
    ...(image && { image }),
    builds: value.build !== undefined,
    ...(restart && { restart }),
    profiles: listOf(value.profiles).map(String),
    copies: Number(value.scale ?? dataOf(value.deploy).replicas ?? 1),
    isAwaitedToEnd,
    ...(containerName && { containerName }),
    ...(user && { user }),
    mounts: [
      ...listOf(value.volumes).map(dataOf),
      ...listOf(value.tmpfs).map((path) => ({
        type: "tmpfs",
        target: String(path).split(":")[0],
      })),
    ].map((mount: Json) => {
      const source = textOf(mount.source);
      return {
        type: String(mount.type),
        ...(source && { source }),
        target: String(mount.target),
        readOnly: mount.read_only === true,
      };
    }),
    ports: listOf(value.ports)
      .map(dataOf)
      .flatMap((port) => {
        const address = textOf(port.host_ip);
        // Without a number, Docker chooses a free one.
        const [first, last = first] = (textOf(port.published) ?? "")
          .split("-")
          .map(Number);
        if (!first || !last) return [];
        return Array.from({ length: last - first + 1 }, (_, i) => ({
          ...(address && { address }),
          port: first + i,
          protocol: textOf(port.protocol) ?? "tcp",
        }));
      }),
  };
}
