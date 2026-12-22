import {
  exists,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parseDocument } from "yaml";
import { Problem } from "../core/drivers.ts";
import { answersFile } from "./answers.ts";
import { readSecrets } from "./secrets.ts";
import { type Host, machineFolder, type Part } from "./types.ts";

/** What Compose needs to know to read a file. */
export type Place = {
  file: string;
  /** Relative paths in the file start here, and Compose writes it on the containers. */
  directory: string;
  /** Only when the name isn't in the file. */
  project?: string;
  /** The values for `${NAME}` in the file. */
  environmentFiles?: string[];
};

/** What `docker compose config` says, as far as setup reads it. */
export type Resolved = {
  name: string;
  services: Record<string, ResolvedService>;
  networks?: Record<string, { name?: string }>;
  volumes?: Record<string, { name?: string }>;
};

export type ResolvedService = {
  image?: string;
  command?: string[] | null;
  environment?: Record<string, string | null>;
  env_file?: { path: string }[];
  labels?: Record<string, string>;
  networks?: Record<string, unknown>;
  network_mode?: string;
  ports?: {
    host_ip?: string;
    target: number;
    published?: string;
    protocol?: string;
  }[];
  volumes?: {
    type: string;
    source?: string;
    target: string;
    read_only?: boolean;
  }[];
};

/** What `docker inspect` says, as far as setup reads it. */
export type Container = {
  Id: string;
  Name: string;
  /** The ID of the image */
  Image: string;
  Args: string[] | null;
  RestartCount: number;
  State: {
    Running: boolean;
    StartedAt: string;
    Health?: { Status: string };
  };
  Config: {
    Image: string;
    Cmd: string[] | null;
    Env: string[] | null;
    Labels: Record<string, string> | null;
  };
  HostConfig: {
    NetworkMode?: string;
    PortBindings?: Record<
      string,
      { HostIp?: string; HostPort?: string }[] | null
    > | null;
  };
  Mounts: Mount[];
  NetworkSettings: {
    Networks: Record<
      string,
      { IPAddress?: string; Aliases?: string[] | null }
    > | null;
  };
};

export type Mount = {
  Type: string;
  Name?: string;
  Source: string;
  Destination: string;
  RW: boolean;
};

export const labels = {
  project: "com.docker.compose.project",
  service: "com.docker.compose.service",
  files: "com.docker.compose.project.config_files",
  folder: "com.docker.compose.project.working_dir",
  environmentFile: "com.docker.compose.project.environment_file",
  hash: "com.docker.compose.config-hash",
  oneOff: "com.docker.compose.oneoff",
};

const oneHour = 60 * 60 * 1000;

/** The output of a program. `failure` starts the message when it fails. */
export async function output(
  host: Host,
  command: string[],
  failure: string,
  options?: Parameters<Host["run"]>[1],
): Promise<string> {
  const { code, out, error } = await host.run(command, options);
  if (code !== 0) throw new Problem(`${failure} ${lastLines(error || out)}`);
  return out;
}

/** The lines that say what went wrong, without Compose's progress. */
export function lastLines(text: string): string {
  const lines = Bun.stripANSI(text)
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter(Boolean);
  const complaints = lines.filter((line) =>
    /error|fail|denied|unhealthy|not found|no such|invalid|exited|missing|took longer/i.test(
      line,
    ),
  );
  return (complaints.length > 0 ? complaints : lines)
    .slice(-3)
    .join("\n")
    .slice(0, 1000);
}

/** `path` is `<folder>/repo/<machine>/<part>/compose.yaml`. `file` is read instead of it. */
export async function placeOf(path: string, file = path): Promise<Place> {
  const directory = dirname(path);
  const folder = join(directory, "../../..");
  const values = valuesFile(folder, basename(directory));
  return {
    file,
    directory,
    environmentFiles: (await exists(values)) ? [values] : [],
  };
}

/** The values for `${NAME}` in the Compose file of a part that setup took over. */
export const valuesFile = (folder: string, part: string) =>
  join(folder, "secrets", `${part}.compose.env`);

/** Where the Compose file is that a part was last started with. */
export const appliedFile = (folder: string, part: Part) =>
  join(folder, "applied", `${part}.yaml`);

/** It's there from the moment an update stops the part until the part works again. */
export const updateMarker = (folder: string, part: Part) =>
  join(folder, "applied", `${part}.update.json`);

/** The part's Compose file in the copy of the config repo. */
export async function partFile(
  folder: string,
  part: Part,
): Promise<string | undefined> {
  const { SNAKEDEN_MACHINE } = await readSecrets(folder, answersFile);
  if (!SNAKEDEN_MACHINE) return undefined;
  return join(
    folder,
    "repo",
    machineFolder(SNAKEDEN_MACHINE),
    part,
    "compose.yaml",
  );
}

export function composeCommand(place: Place): string[] {
  return [
    ...["docker", "compose", "--project-directory", place.directory],
    ...(place.project ? ["--project-name", place.project] : []),
    ...(place.environmentFiles ?? []).flatMap((file) => ["--env-file", file]),
    ...["--file", place.file],
  ];
}

export async function resolved(host: Host, place: Place): Promise<Resolved> {
  await fetchEnvironmentFiles(host, place);
  const out = await output(
    host,
    [...composeCommand(place), "config", "--format", "json"],
    `Docker Compose can't read ${place.file}.`,
  );
  return unescaped(JSON.parse(out)) as Resolved;
}

/** Compose writes a dollar sign as two, so that nobody takes it for a variable. */
function unescaped(value: unknown): unknown {
  if (typeof value === "string") return value.replaceAll("$$", "$");
  if (Array.isArray(value)) return value.map(unescaped);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, unescaped(entry)]),
  );
}

/** Setup runs in a container that sees only its own folder, but a part that was taken over can name files elsewhere. */
async function fetchEnvironmentFiles(host: Host, place: Place): Promise<void> {
  const { code, out } = await host.run([
    ...composeCommand(place),
    ...["config", "--no-env-resolution", "--format", "json"],
  ]);
  // The command after this one says what's wrong.
  if (code !== 0) return;
  const { name, services } = JSON.parse(out) as Resolved;
  const paths = Object.values(services).flatMap((service) =>
    (service.env_file ?? []).map(({ path }) => path),
  );
  const missing: string[] = [];
  for (const path of paths) if (!(await exists(path))) missing.push(path);
  if (missing.length === 0) return;
  const [container] = await containersOf(host, name);
  if (!container) return;
  for (const path of missing) await fetchFile(host, container.Image, path);
}

/** Copies a file of the machine to the same path in setup's own container. Resolves to whether it's there. */
export async function fetchFile(
  host: Host,
  image: string,
  path: string,
): Promise<boolean> {
  if (await exists(path)) return true;
  const { code, out } = await host.run([
    ...["docker", "run", "--rm", "--network", "none", "--user", "0"],
    ...["--mount", bind(path, "/file", true), "--entrypoint", "cat"],
    ...[image, "/file"],
  ]);
  if (code !== 0) return false;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, out, { mode: 0o600 });
  return true;
}

/** Fails when the source is missing, unlike `--volume`, which would make a folder there. */
export function bind(source: string, target: string, readOnly = false): string {
  return [
    "type=bind",
    `"source=${source.replaceAll('"', '""')}"`,
    `target=${target}`,
    ...(readOnly ? ["readonly"] : []),
  ].join(",");
}

/**
 * Starts what the file says and waits until it's healthy. A service that exists keeps its image: only
 * `updatePart` changes those, because it knows the way back.
 */
export async function up(host: Host, path: string): Promise<void> {
  const folder = join(dirname(path), "../../..");
  const part = basename(dirname(path)) as Part;
  const text = await withKnownImages(host, path, pinnedImage);
  const temporary = `${appliedFile(folder, part)}.starting`;
  if (text !== undefined) await writeWhole(temporary, text);
  try {
    const place = await placeOf(path, text === undefined ? path : temporary);
    await fetchEnvironmentFiles(host, place);
    await output(
      host,
      [...composeCommand(place), "up", "--detach", "--wait"],
      `Docker Compose couldn't start ${path}.`,
      { timeout: oneHour },
    );
  } finally {
    await rm(temporary, { force: true });
  }
}

type InspectedImage = {
  Id: string;
  RepoDigests?: string[] | null;
  Descriptor?: { digest: string };
};

/**
 * A name for exactly the image that a container has. A tag such as "mongo:8" means another image
 * once somebody downloads the newest one, and Compose would start that.
 */
export async function pinnedImage(
  host: Host,
  container: Container,
): Promise<string> {
  const { Config, Image } = container;
  const inspectImage = async (name: string) => {
    const { code, out } = await host.run([
      ...["docker", "image", "inspect", "--format", "{{json .}}", name],
    ]);
    return code === 0 ? (JSON.parse(out) as InspectedImage) : undefined;
  };
  if (Config.Image.includes("@")) return Config.Image;
  if ((await inspectImage(Config.Image))?.Id === Image) return Config.Image;
  const known = await inspectImage(Image);
  const repository = known?.RepoDigests?.find(
    (entry) => parseImage(entry).name === parseImage(Config.Image).name,
  );
  // In Docker's newer image store the ID is the digest, and an image without a tag can be missing.
  const digest =
    repository?.split("@")[1] ?? (known ? known.Descriptor?.digest : Image);
  if (digest) return `${Config.Image}@${digest}`;
  throw new Problem(
    `${Config.Image} means another image now than the one that ${nameOf(container)} runs with. Give the old one its name back with: docker tag ${Image} ${Config.Image}`,
  );
}

/** The file with the images that the part has now. Undefined when they are the ones in the file. */
async function withKnownImages(
  host: Host,
  path: string,
  imageOf: (host: Host, container: Container) => Promise<string>,
): Promise<string | undefined> {
  const file = await resolved(host, await placeOf(path));
  const folder = join(dirname(path), "../../..");
  const applied = appliedFile(folder, basename(dirname(path)) as Part);
  const known = new Map<string, string | undefined>();
  // The data can be there without the containers.
  if (await exists(applied)) {
    const { name, services } = await resolved(
      host,
      await placeOf(path, applied),
    );
    if (name === file.name) {
      for (const [service, { image }] of Object.entries(services)) {
        known.set(service, image);
      }
    }
  }
  for (const container of await containersOf(host, file.name)) {
    if (!(serviceOf(container) in file.services)) continue;
    known.set(serviceOf(container), await imageOf(host, container));
  }
  return withImages(await Bun.file(path).text(), file, known);
}

/** Undefined when these are the images in the file already. */
export function withImages(
  text: string,
  file: Resolved,
  images: Map<string, string | undefined>,
): string | undefined {
  const document = parseDocument(text);
  let changed = false;
  for (const [service, { image }] of Object.entries(file.services)) {
    const now = images.get(service);
    if (!now || now === image) continue;
    document.setIn(["services", service, "image"], now);
    changed = true;
  }
  return changed ? document.toString({ lineWidth: 0 }) : undefined;
}

/** Starts what the file says and doesn't wait. A file that isn't in the config repo keeps the place of the one that is. */
export async function start(host: Host, place: Place): Promise<void> {
  await fetchEnvironmentFiles(host, place);
  await output(
    host,
    [...composeCommand(place), "up", "--detach", "--pull", "missing"],
    "Docker Compose couldn't start it.",
    { timeout: oneHour },
  );
}

export async function stop(host: Host, place: Place): Promise<void> {
  await fetchEnvironmentFiles(host, place);
  await output(
    host,
    // A database needs a moment to write everything down.
    [...composeCommand(place), "stop", "--timeout", "60"],
    "Docker Compose couldn't stop it.",
  );
}

export async function pull(host: Host, place: Place): Promise<void> {
  await fetchEnvironmentFiles(host, place);
  await output(
    host,
    [...composeCommand(place), "pull", "--policy", "missing"],
    "The new images couldn't be downloaded.",
    { timeout: oneHour },
  );
}

/**
 * Whether the part runs with the settings in the file. Another image doesn't count, because only
 * `updatePart` changes images. Containers from another folder were taken over, and stay as they are.
 */
export async function upToDate(host: Host, path: string): Promise<boolean> {
  const place = await placeOf(path);
  const file = await resolved(host, place);
  const running = new Map(
    (await containersOf(host, file.name))
      .filter(({ State }) => State.Running)
      .map((container) => [serviceOf(container), container]),
  );
  const services = Object.keys(file.services);
  if (!services.every((service) => running.has(service))) return false;

  const own = services.filter(
    (service) =>
      running.get(service)!.Config.Labels?.[labels.folder] === place.directory,
  );
  if (own.length === 0) return true;
  const images = Object.fromEntries(
    own.map((service) => [
      service,
      { image: running.get(service)!.Config.Image },
    ]),
  );
  const out = await output(
    host,
    [...composeCommand(place), "--file", "-", "config", "--hash", "*"],
    `Docker Compose can't read ${path}.`,
    { input: JSON.stringify({ services: images }) },
  );
  const hashes = new Map(
    out
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/) as [string, string]),
  );
  return own.every(
    (service) =>
      running.get(service)!.Config.Labels?.[labels.hash] ===
      hashes.get(service),
  );
}

/** Remembers the file that a part runs with, so that an update knows the way back. */
export async function markApplied(
  folder: string,
  part: Part,
  path: string,
): Promise<void> {
  await writeWhole(appliedFile(folder, part), await Bun.file(path).text());
}

/** The same after `up`, which can have kept other images than the file has. */
export async function markRunning(
  host: Host,
  folder: string,
  part: Part,
  path: string,
): Promise<void> {
  const text = await withKnownImages(
    host,
    path,
    async (_, { Config }) => Config.Image,
  );
  await writeWhole(
    appliedFile(folder, part),
    text ?? (await Bun.file(path).text()),
  );
}

/** A lock is alive as long as somebody touches it. The number of a process says nothing across containers. */
const beat = 2000;
const quiet = 10_000;
const dead = 60_000;

/** Takes a moment for a lock that isn't old, so that setup can go on right after it was stopped. */
async function stateOf(lock: string): Promise<"alive" | "dead" | "gone"> {
  const touched = () =>
    stat(lock).then(
      ({ mtimeMs }) => mtimeMs,
      () => undefined,
    );
  const start = Date.now();
  const first = await touched();
  if (first === undefined) return "gone";
  if (Math.abs(start - first) > dead) return "dead";
  for (;;) {
    await Bun.sleep(500);
    const now = await touched();
    if (now === undefined) return "gone";
    if (now !== first) return "alive";
    if (Date.now() - start > quiet) return "dead";
  }
}

/** Only one at a time changes what runs. `name` is for what may happen inside of something else. */
export async function withLock<T>(
  folder: string,
  work: () => Promise<T>,
  name = "update.lock",
): Promise<T> {
  const path = join(folder, name);
  const id = crypto.randomUUID();
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const create = () =>
    writeFile(path, id, { flag: "wx", mode: 0o600 }).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST") return false;
        throw error;
      },
    );

  if (!(await create())) {
    const state = await stateOf(path);
    if (state === "dead") await rm(path, { force: true });
    // Two can find the same dead lock. The last one to write its name has it.
    const taken = state !== "alive" && (await create());
    if (taken) await Bun.sleep(200);
    if (!taken || (await readFile(path, "utf8").catch(() => "")) !== id) {
      throw new Problem(
        "Another setup or update is running. Wait until it's done.",
      );
    }
  }
  const timer = setInterval(() => {
    const now = new Date();
    utimes(path, now, now).catch(() => {});
  }, beat);
  try {
    return await work();
  } finally {
    clearInterval(timer);
    await rm(path, { force: true });
  }
}

/** Nobody ever sees half a file, also when the power fails. */
export async function writeWhole(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(`${path}.new`, text, { mode: 0o600 });
  await sync(`${path}.new`);
  await rename(`${path}.new`, path);
}

/** Waits until a file is really on the disk, in case the power fails. */
async function sync(path: string): Promise<void> {
  const file = await open(path, "r+");
  await file.sync();
  await file.close();
}

/** Every container of a Compose project, also the stopped ones. */
export function containersOf(host: Host, project: string) {
  return findContainers(host, [
    ...["--filter", `label=${labels.project}=${project}`],
    ...["--filter", `label=${labels.oneOff}=False`],
  ]);
}

export async function findContainers(
  host: Host,
  filters: string[] = [],
): Promise<Container[]> {
  const out = await output(
    host,
    ["docker", "ps", "--all", "--quiet", "--no-trunc", ...filters],
    "Docker doesn't answer.",
  );
  return inspect(host, out.split("\n").filter(Boolean));
}

/** Containers that are gone in the meantime are left out. */
export async function inspect(
  host: Host,
  containers: string[],
): Promise<Container[]> {
  if (containers.length === 0) return [];
  const { out } = await host.run([
    ...["docker", "inspect", "--type", "container"],
    ...containers,
  ]);
  return JSON.parse(out || "[]") as Container[];
}

export const nameOf = ({ Name }: Container) => Name.replace(/^\//, "");

export const serviceOf = (container: Container) =>
  container.Config.Labels?.[labels.service] ?? nameOf(container);

export function environmentOf({ Config }: Container): Record<string, string> {
  return variables(Config.Env ?? []);
}

export function variables(lines: string[]): Record<string, string> {
  return Object.fromEntries(
    lines.map((line) => {
      const [name = ""] = line.split("=", 1);
      return [name, line.slice(name.length + 1)];
    }),
  );
}

/** "ghcr.io/moghtech/komodo-core:2.4.0@sha256:…" is "komodo-core" with the tag "2.4.0". */
export function parseImage(reference: string): {
  name: string;
  tag?: string;
  digest?: string;
} {
  const [tagged = "", digest] = reference.split("@");
  const [name = "", tag] = tagged.split("/").at(-1)!.split(":");
  return { name, ...(tag && { tag }), ...(digest && { digest }) };
}
