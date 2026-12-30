import type { ImageContents } from "./contents.ts";
/** All that the agent wants from Docker. Nothing outside this folder knows how to talk to it. */
export interface Docker {
  /** Those of one Compose project, or of all projects. */
  containers(project?: string): Promise<Container[]>;
  /** Every container on the machine, in short, whoever has made it. */
  names(): Promise<ContainerName[]>;
  /** Undefined when it isn't on this machine. */
  image(reference: string): Promise<Image | undefined>;
  /**
   * Puts what an image has at a place into an empty folder, with its owners and rights. Docker does that
   * itself for a new volume, but not for a folder. Nothing in the image runs. When the image has nothing
   * there, the folder stays as it is.
   */
  copyFromImage(image: string, place: string, folder: string): Promise<void>;
  /**
   * Builds an image in a place of its own: without the images, folders and network of the machine, and with
   * limits, so that the apps go on. Throws when `signal` ends it.
   */
  build(options: BuildOptions): Promise<void>;
  /** Reads the whole image, which can take a minute. Undefined when it isn't there. One at a time. */
  contentsOf(
    image: string,
    signal: AbortSignal,
  ): Promise<ImageContents | undefined>;
  /**
   * Ends a builder that a kill has left running. Without `isNeeded`, everything that belongs to builds goes
   * away, such as the image of the builder and what it has kept. Not while a build runs.
   */
  tidyBuilder(isNeeded: boolean): Promise<void>;
  /** The versions of an image that are on this machine. */
  versionsOf(image: string): Promise<string[]>;
  /** The bytes that each of them takes on the disk, the newest first. */
  sizesOf(image: string): Promise<number[]>;
  /** Does nothing when a container uses it, or it isn't there. */
  removeImage(reference: string): Promise<void>;
  /** The containers of all projects that run now. */
  listRunning(): Promise<{ id: string; project: string }[]>;
  /** The number of its first process on the machine. Undefined when it doesn't run. */
  pidOf(container: string): Promise<number | undefined>;
  logs(container: Container, options: LogOptions): Promise<LogLine[]>;
  followLogs(
    container: Container,
    since: string,
    tell: (lines: LogLine[]) => void,
    signal: AbortSignal,
  ): Promise<void>;
  /**
   * Tells the project of each container that has changed, and undefined when something may have been
   * missed. It ends when the line to Docker breaks, or with `signal`.
   */
  events(
    tell: (project: string | undefined) => void,
    signal: AbortSignal,
  ): Promise<void>;
  /**
   * Makes a network when it isn't there, and makes it anew when it has other addresses. False when that
   * isn't possible, because containers use it.
   */
  ensureNetwork(network: Network): Promise<boolean>;

  /** Reads the Compose file as it would run, all profiles included. It can hold secrets. */
  resolve(project: Project): Promise<ResolvedProject>;
  /** Downloads the images that aren't there yet, also those of automations. */
  pull(project: Project): Promise<void>;
  /** Makes the containers and networks of a project without starting anything. */
  create(project: Project): Promise<void>;
  /** The names that the machine has for the networks of a project. */
  bridges(project: string): Promise<string[]>;
  /** Makes and starts what is missing or has changed, and removes what the file doesn't have any more. */
  up(project: Project): Promise<void>;
  /**
   * Stops and removes all containers and networks of a project. With its files, Compose can also run what
   * they say for this moment. It works without them too.
   */
  down(name: string, project?: Project): Promise<void>;
  /** Ends what `runOnce` has started for a project. */
  endRuns(project: string): Promise<void>;
  /** Runs a service once, gives its lines away as they come, and answers with its exit code. */
  runOnce(
    project: Project,
    service: string,
    onLine: (line: string) => void,
    timeoutMs: number,
  ): Promise<number>;
  /**
   * Runs a command for a shell in a container that runs already, gives its lines away as they come, and
   * answers with its exit code. When it throws, the command can still go on, and `endExec` ends it. What
   * the command leaves running after its own end is the business of the container. Undefined when the line
   * to the command broke, and it goes on.
   */
  exec(container: Container, options: ExecOptions): Promise<number | undefined>;
  /**
   * Ends a command of `exec` by its id, with all that it has started. Nothing happens when it's over. False
   * when a part of it only ends once something answers that it waits for, such as a network folder.
   */
  endExec(id: string): Promise<boolean>;
}

export type ExecOptions = {
  command: string;
  /** Names this one run. */
  id: string;
  /** Somebody else than the container runs as. */
  user?: string;
  onLine: (line: string) => void;
  timeoutMs: number;
};

export type BuildOptions = {
  /** With its version. */
  image: string;
  /** Both are full paths. */
  context: string;
  dockerfile: string;
  labels: Record<string, string>;
  /** Files that hold a secret, by the name that the Dockerfile asks for. */
  secrets: Record<string, string>;
  /** The sign-ins to registries that it may use, in the form of Docker's own file. */
  auths: Record<string, { auth: string }>;
  /** Takes nothing from a build before, so that whatever it downloads is the newest. */
  isFresh?: boolean;
  /** The most memory that it may use, in MiB. */
  memory?: number;
  onLine: (line: string) => void;
  signal: AbortSignal;
  timeoutMs: number;
};

/** An error of Docker or Compose, in their own words. These can hold a secret. */
export class DockerError extends Error {
  override name = "DockerError";
  /** That of the Engine API, where it is known. */
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

/** Linux has ended a program of a build, because there was no memory left for it. */
export class OutOfMemory extends DockerError {}

/** A network of the machine, with the part of its addresses that Docker gives away by itself. */
export type Network = {
  name: string;
  subnet: string;
  gateway: string;
  range: string;
};

/** What Compose needs to know, besides its file. */
export type Project = {
  name: string;
  /** Relative paths in the Compose file begin here. */
  folder: string;
  file: string;
  /** The secrets, written with `writeEnv`. */
  envFile: string;
  /** Other values that the Compose file can use. Not secret. */
  variables: Record<string, string>;
};

export type ContainerName = {
  name: string;
  project?: string;
  /** Ports of the machine that lead into it. */
  ports: PublishedPort[];
};

/** `address` is missing when it listens on all of them. */
export type PublishedPort = {
  address?: string;
  port: number;
  protocol: string;
};

export type Container = {
  id: string;
  name: string;
  project?: string;
  service: string;
  /** Made for one run of an automation. */
  isOneOff: boolean;
  image: string;
  /** What the image says about its version. */
  version?: string;
  state:
    | "created"
    | "running"
    | "paused"
    | "restarting"
    | "removing"
    | "exited"
    | "dead";
  /** Missing without a health check. */
  health?: "starting" | "healthy" | "unhealthy";
  exitCode: number;
  /** Docker won't retry a failed start. Its policy can retry a process killed for lack of memory. */
  failure?: "start" | "memory";
  /** Why it couldn't start, where a person can do something about it. */
  startProblem?: { is: "port-in-use" | "no-address" | "no-device"; at: string };
  restarts: number;
  /** Docker starts only "always" and "unless-stopped" services when the daemon starts. */
  restart: "always" | "unless-stopped" | "on-failure" | "no";
  startedAt?: string;
  /** Its names and its address in each network. */
  networks: { network: string; names: string[]; address: string }[];
};

/** Compose can add a retry limit to "on-failure". The engine reports the policy separately. */
export function restartPolicy(value?: string): Container["restart"] {
  if (value === "always" || value === "unless-stopped") return value;
  return value?.split(":")[0] === "on-failure" ? "on-failure" : "no";
}

export type Image = {
  /** Folders in which it wants to keep data. */
  volumes: string[];
  /** Who runs in it, for example "1000:1000". Root when it's empty. */
  user: string;
  /** Both as it says itself. Anybody can write anything there. */
  created?: string;
  labels?: Record<string, string>;
};

export type LogOptions = { lines: number; since?: string };

export type LogLine = {
  /** ISO date */
  at?: string;
  service: string;
  stream: "stdout" | "stderr";
  text: string;
};

export type ResolvedProject = {
  name: string;
  services: ResolvedService[];
  /** Volumes that Docker would manage. */
  volumes: string[];
  /** Paths of files that Compose hands to services as configs or secrets. */
  files: string[];
};

export type ResolvedService = {
  name: string;
  /** Missing when it only has `build`. */
  image?: string;
  builds: boolean;
  restart?: string;
  profiles: string[];
  /** Zero for one that is switched off in the file. */
  copies: number;
  /** Another service waits until this one has ended well. */
  isAwaitedToEnd: boolean;
  containerName?: string;
  user?: string;
  mounts: {
    type: string;
    source?: string;
    target: string;
    readOnly: boolean;
  }[];
  ports: PublishedPort[];
};
