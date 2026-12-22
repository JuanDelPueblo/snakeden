import {
  copyFile,
  exists,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Problem } from "../core/drivers.ts";
import {
  checkSpace,
  copySources,
  isBelow,
  newBackupFolder,
  otherWriter,
  putBack,
  removeOldBackups,
  type Source,
  sourcesOf,
  updateFile,
} from "./backup.ts";
import {
  appliedFile,
  type Container,
  containersOf,
  environmentOf,
  markApplied,
  nameOf,
  output,
  parseImage,
  partFile,
  pinnedImage,
  type Place,
  pull,
  type Resolved,
  resolved,
  serviceOf,
  start,
  stop,
  updateMarker,
  valuesFile,
  withImages,
  withLock,
  writeWhole,
} from "./compose.ts";
import { host as realHost } from "./host.ts";
import { secretFiles } from "./layout.ts";
import { pullRepo } from "./repo.ts";
import { readSecrets } from "./secrets.ts";
import type { Host, Part } from "./types.ts";

export type UpdateResult =
  | { outcome: "nothing" }
  | { outcome: "updated"; from: string; to: string }
  | { outcome: "undone"; from: string; to: string; reason: string };

export type UpdateOptions = {
  /** Default /etc/snakeden */
  folder?: string;
  host?: Host;
  say?: (line: string) => void;
  /** The new Compose file, if it isn't the part's own in the config repo. */
  file?: string;
  /** Gets the newest config repo. Default: `pullRepo`, but nothing when there's a `file` */
  refresh?: () => Promise<unknown>;
  /** How many seconds a part has until it must work. Default 5 minutes */
  patience?: number;
};

type Job = {
  part: Part;
  folder: string;
  host: Host;
  say: (line: string) => void;
  patience: number;
  /** The Compose file that wins in the end */
  path: string;
};

/** What worked before the update, so that it must work after it. */
type Expected = {
  /** The services that ran */
  services: string[];
  /** Traefik's ports that answered, inside its container */
  ports: string[];
  /** Whether Komodo accepted the den's key */
  key: boolean;
  /** The servers that were OK. One of them must be again. */
  servers: string[];
  /** Whether Periphery was logged in to a Komodo on another machine */
  login?: boolean;
};

/** Written down before anything stops, so that the next call can finish what the power interrupted. */
type Marker = {
  /**
   * `copying`: the data is untouched. `started`: the copy is complete, and the new version may have
   * changed the data. `returning`: the old data is on its way back, so nothing may run with it.
   * `returned`: the old data is back, and the old version may have changed it since.
   */
  phase: "copying" | "started" | "returning" | "returned";
  backup: string;
  project: string;
  /** An image with a shell and tar */
  image: string;
  sources: Source[];
  from: string;
  to: string;
  /** What Komodo itself says */
  oldVersion?: string;
  newVersion?: string;
  expected: Expected;
};

const title: Record<Part, string> = { traefik: "Traefik", komodo: "Komodo" };

/**
 * Brings a part to the versions in the config repo, or back to the old ones if the new ones don't
 * work. Throws a `Problem` when it couldn't start and changed nothing, and when it couldn't go back.
 */
export async function updatePart(
  part: Part,
  options: UpdateOptions = {},
): Promise<UpdateResult> {
  const {
    folder = "/etc/snakeden",
    host = realHost,
    say = () => {},
    refresh = async () => {
      if (!options.file) await pullRepo({ folder, host });
    },
    patience = 300,
  } = options;
  const path = options.file ?? (await partFile(folder, part));
  if (!path) {
    throw new Problem(
      `Setup hasn't run on this machine, so ${title[part]} can't be updated. Run setup first.`,
    );
  }
  return withLock(folder, async () => {
    const job = { part, folder, host, say, patience, path };
    const marker = await readMarker(job);
    if (marker) return finish(job, marker);
    const before = await readFile(path, "utf8").catch(() => undefined);
    await refresh();
    return update(job, before);
  });
}

async function update(
  job: Job,
  repoBefore: string | undefined,
): Promise<UpdateResult> {
  const { part, folder, host, say, path } = job;
  const name = title[part];
  if (!(await exists(path))) {
    throw new Problem(`${name} has no Compose file at ${path}. Run setup.`);
  }
  const next = await resolved(host, await place(job, path));
  const containers = await containersOf(host, next.name);
  if (sameImages(next, containers)) return { outcome: "nothing" };

  const main = containers.find(isMain(part, next));
  if (!main?.State.Running) {
    throw new Problem(
      `${name} doesn't run in the Compose project ${next.name}, so it can't be updated. Run setup to start it.`,
    );
  }
  const oldVersion =
    part === "komodo" ? await versionOf(host, main) : undefined;
  const refusal = refuse(part, containers, next, oldVersion);
  if (refusal) throw new Problem(refusal);

  const backup = await newBackupFolder(folder, part);
  let marker: Marker;
  try {
    await findOldFile(job, containers, join(backup, "compose.yaml"), [
      await readFile(appliedFile(folder, part), "utf8").catch(() => undefined),
      repoBefore,
    ]);
    await copyFile(path, join(backup, "next.yaml"));
    await copySecrets(folder, part, join(backup, "secrets"));
    say(`Download the new version of ${name}`);
    await pull(host, await place(job, path));

    const sources = sourcesOf(containers, folder);
    const other = await otherWriter(host, next.name, sources);
    if (other) {
      throw new Problem(
        `The container ${other} writes to the data of ${name} too, and would lose something if the update had to go back. Stop it during the update with: docker stop ${other}`,
      );
    }
    await checkSpace(host, main.Image, backup, sources);
    marker = {
      phase: "copying",
      backup,
      project: next.name,
      image: main.Image,
      sources,
      ...versionNames(part, containers, next),
      ...(part === "komodo" && {
        oldVersion,
        newVersion: parseImage(mainImage(part, next)!).tag,
      }),
      expected: await whatWorks(job, containers, main),
    };
    await writeWhole(
      join(backup, updateFile),
      JSON.stringify({ from: marker.from, to: marker.to, sources }, null, 2),
    );
    await writeMarker(job, marker);
  } catch (error) {
    await rm(backup, { recursive: true, force: true });
    throw error;
  }

  try {
    say(`Stop ${name} and copy its data`);
    await stop(host, await place(job, join(backup, "compose.yaml")));
    const left = (await containersOf(host, next.name)).find(
      ({ State }) => State.Running,
    );
    if (left) throw new Problem(`${nameOf(left)} didn't stop.`);
    await copySources(host, marker.image, backup, marker.sources);
    marker = { ...marker, phase: "started" };
    await writeMarker(job, marker);
  } catch (error) {
    await startAgain(job, marker, messageOf(error));
    throw new Problem(
      `${name} couldn't be updated, and still runs with the old version. ${messageOf(error)}`,
      undefined,
      { cause: error },
    );
  }

  try {
    say(`Start ${name} ${marker.to}`);
    await start(host, await place(job, path));
    await waitUntilWorks(job, marker, "new");
  } catch (error) {
    return undo(job, marker, messageOf(error));
  }
  return succeed(job, marker);
}

/** The last call was interrupted. */
async function finish(job: Job, marker: Marker): Promise<UpdateResult> {
  const { say, part, host } = job;
  const { from, to, backup, phase } = marker;
  const reason = "The update was interrupted.";
  say(`Finish the interrupted update of ${title[part]}`);
  const runs = async (version: "old" | "new") => {
    const file = await resolved(
      host,
      await place(job, fileOf(marker, version)),
    );
    const containers = await containersOf(host, marker.project);
    const running = containers.filter(({ State }) => State.Running);
    if (!sameImages(file, running)) return false;
    return waitUntilWorks(job, marker, version).then(
      () => true,
      () => false,
    );
  };
  // Docker may have started the new version with half of the old data.
  if (phase === "returning") return undo(job, marker, reason);
  // Docker starts the containers again after a power failure. Data that came since then would be
  // lost with the backup, so a version that works stays.
  if (await runs("old")) {
    if (phase !== "copying") {
      await markApplied(job.folder, part, fileOf(marker, "old"));
    }
    await removeMarker(job);
    if (phase === "copying") await remove(backup);
    return { outcome: "undone", from, to, reason };
  }
  if (phase === "copying") {
    await startAgain(job, marker, reason);
    return { outcome: "undone", from, to, reason };
  }
  if (phase === "started" && (await runs("new"))) return succeed(job, marker);
  return undo(job, marker, reason, true);
}

async function succeed(job: Job, marker: Marker): Promise<UpdateResult> {
  await markApplied(job.folder, job.part, fileOf(marker, "new"));
  await removeMarker(job);
  await removeOldBackups(job.folder, job.part);
  return { outcome: "updated", from: marker.from, to: marker.to };
}

/** The data is untouched, so the old version only has to start. */
async function startAgain(job: Job, marker: Marker, reason: string) {
  const { host, part } = job;
  try {
    await startPatiently(host, await place(job, fileOf(marker, "old")));
    await waitUntilWorks(job, marker, "old");
  } catch (error) {
    throw new Problem(
      `${title[part]} couldn't be updated, and its old version doesn't start again. Its data is unchanged. Start the update again to repeat this. ${reason} ${messageOf(error)}`,
      undefined,
      { cause: error },
    );
  }
  await removeMarker(job);
  await remove(marker.backup);
}

/** `wasUsed` is for a new version that may have run for days before anybody noticed that it doesn't work. */
async function undo(
  job: Job,
  marker: Marker,
  reason: string,
  wasUsed = false,
): Promise<UpdateResult> {
  const { part, folder, host, say } = job;
  const { from, to, backup } = marker;
  say(`${title[part]} ${to} doesn't work. Go back to ${from}`);
  try {
    // Afterwards the old version may write something new, so its data comes back only once.
    if (marker.phase !== "returned") await returnData(job, marker, wasUsed);
    await markApplied(folder, part, fileOf(marker, "old"));
    // Its path ends up on the containers, and the backup won't stay forever.
    const old = await place(job, appliedFile(folder, part));
    await startPatiently(host, old);
    const { services } = await resolved(host, old);
    const next = await resolved(host, await place(job, fileOf(marker, "new")));
    // Only what the update made. Anything else was there before.
    const extra = (await containersOf(host, marker.project))
      .map((container) => ({ ...container, service: serviceOf(container) }))
      .filter(
        ({ service }) => service in next.services && !(service in services),
      );
    if (extra.length > 0) {
      await host.run(["docker", "rm", ...extra.map(({ Id }) => Id)]);
    }
    await waitUntilWorks(job, marker, "old");
  } catch (error) {
    throw new Problem(
      `The update of ${title[part]} to ${to} failed, and so did the way back to ${from}. Its old data and its old Compose file are in ${backup}. Start the update again to repeat the way back. The update failed because: ${reason} The way back failed because: ${messageOf(error)}`,
      undefined,
      { cause: error },
    );
  }
  await removeMarker(job);
  await removeOldBackups(folder, part);
  return { outcome: "undone", from, to, reason };
}

async function returnData(job: Job, marker: Marker, wasUsed: boolean) {
  const { host, part, say } = job;
  const { backup, sources, project } = marker;
  const containers = await containersOf(host, project);
  // Komodo removes unused images every day, so the old one can be gone.
  const image = async () => {
    const helper = containers.find(({ Config }) =>
      ["traefik", ...komodoImages].includes(parseImage(Config.Image).name),
    );
    const { code } = await host.run([
      ...["docker", "image", "inspect", marker.image],
    ]);
    return code === 0 || !helper ? marker.image : helper.Image;
  };
  const newData = join(backup, "new-data");
  if (wasUsed && marker.phase === "started") {
    await remove(newData);
    await mkdir(newData, { mode: 0o700 });
    await checkSpace(host, await image(), newData, sources);
  }
  if (containers.length > 0) {
    await output(
      host,
      ["docker", "stop", "--time", "60", ...containers.map(({ Id }) => Id)],
      `The new version of ${title[part]} couldn't be stopped.`,
    );
  }
  if (wasUsed && marker.phase === "started") {
    say(`Keep what the new version wrote in ${newData}`);
    await copySources(host, await image(), newData, sources);
  }
  await writeMarker(job, { ...marker, phase: "returning" });
  await putBack(host, await image(), backup, sources);
  await writeMarker(job, { ...marker, phase: "returned" });
}

const fileOf = ({ backup }: Marker, version: "old" | "new") =>
  join(backup, version === "old" ? "compose.yaml" : "next.yaml");

async function place(
  { path, folder, part }: Job,
  file: string,
): Promise<Place> {
  const values = valuesFile(folder, part);
  return {
    file,
    directory: dirname(path),
    environmentFiles: (await exists(values)) ? [values] : [],
  };
}

/** Writes the file that the containers were started with to `target`, so that it starts the same images again. */
async function findOldFile(
  job: Job,
  containers: Container[],
  target: string,
  candidates: (string | undefined)[],
) {
  for (const content of candidates) {
    if (content === undefined) continue;
    await writeFile(target, content, { mode: 0o600 });
    const file = await resolved(job.host, await place(job, target)).catch(
      () => undefined,
    );
    if (!file || !sameImages(file, containers)) continue;
    const images = new Map<string, string>();
    for (const container of containers) {
      if (!(serviceOf(container) in file.services)) continue;
      images.set(serviceOf(container), await pinnedImage(job.host, container));
    }
    const pinned = withImages(content, file, images);
    if (pinned) await writeFile(target, pinned, { mode: 0o600 });
    return;
  }
  throw new Problem(
    `Setup can't find the Compose file that ${title[job.part]} was started with, so it couldn't go back after a failed update. Run setup again.`,
  );
}

/** An update doesn't change them, but a backup without them would be useless. */
async function copySecrets(folder: string, part: Part, target: string) {
  await mkdir(target, { mode: 0o700 });
  const files = {
    traefik: [secretFiles.traefik],
    komodo: [
      secretFiles.komodo,
      secretFiles.database,
      secretFiles.komodoAdmin,
      secretFiles.periphery,
    ],
  }[part].map((file) => join(folder, file));
  for (const file of [...files, valuesFile(folder, part)]) {
    if (await exists(file)) await copyFile(file, join(target, basename(file)));
  }
}

/** Whether every service of the file has a container with the image that the file names. */
function sameImages(file: Resolved, containers: Container[]): boolean {
  const images = new Map(
    containers.map((container) => [
      serviceOf(container),
      container.Config.Image,
    ]),
  );
  return Object.entries(file.services).every(
    ([service, { image }]) => images.get(service) === image,
  );
}

const komodoImages = ["komodo-core", "komodo-periphery"];
const databases =
  /^(mongo|mongodb.*|percona.*|postgres|postgresql|ferretdb|.*documentdb.*)$/;

/** Says why the new versions can't replace the running ones. `running` is what Komodo says about itself. */
export function refuse(
  part: Part,
  containers: Container[],
  next: Resolved,
  running?: string,
): string | undefined {
  const main = mainImage(part, next);
  const losesCore =
    mainName(part, next) === "komodo-periphery" &&
    containers.some((container) => isCore(container));
  if (!main || losesCore)
    return `The new Compose file has no ${title[part]} in it.`;
  if (part === "traefik") return undefined;

  const wanted = Object.values(next.services)
    .map(({ image }) => parseImage(image ?? ""))
    .filter(({ name }) => komodoImages.includes(name));
  const tags = [...new Set(wanted.map(({ tag }) => tag))];
  if (tags.length > 1) {
    return `Komodo's Core and Periphery have different versions in the config repo: ${tags.join(" and ")}. Give them the same one.`;
  }
  const { tag } = parseImage(main);
  if (!numbersOf(tag)) {
    return `The config repo doesn't say which version of Komodo to use. Give the images a version instead of ${tag ?? "no tag"}.`;
  }
  if (running && isOlder(tag!, running)) {
    return `The config repo has Komodo ${tag}, but Komodo ${running} is running. An older Komodo can't read its data. Put ${running} into the config repo.`;
  }

  const isDatabase = ({ Config }: Container) =>
    databases.test(parseImage(Config.Image).name);
  // A new Komodo rewrites its database, and nobody could undo that.
  if (containers.some(isCore) && !containers.some(isDatabase)) {
    return "Komodo's database isn't in the same Compose project as Komodo, so setup can't copy it and couldn't go back after a failed update. Move it into Komodo's Compose file, or back it up and update Komodo yourself.";
  }
  const core = containers.find(isCore);
  const key = "/config/keys";
  if (
    core &&
    !environmentOf(core).KOMODO_PRIVATE_KEY &&
    !core.Mounts.some(({ Destination }) => isBelow(key, Destination))
  ) {
    return `Komodo's key is only inside its container, so an update would lose it, and the servers wouldn't let Komodo in any more. Copy it to a folder with "docker cp ${nameOf(core)}:${key} FOLDER", and mount that folder at ${key}.`;
  }
  for (const container of containers) {
    if (!isDatabase(container)) continue;
    const old = parseImage(container.Config.Image);
    const service = serviceOf(container);
    const image = next.services[service]?.image;
    if (image === container.Config.Image) continue;
    const { name, tag: newTag } = parseImage(image ?? "");
    if (name !== old.name) {
      return `The config repo has another database for Komodo: ${image ?? `no ${service}`} instead of ${container.Config.Image}. It can't read the data of the old one. Put the old one back.`;
    }
    const environment = environmentOf(container);
    const major =
      numbersOf(environment.MONGO_VERSION ?? environment.PG_MAJOR)?.[0] ??
      numbersOf(old.tag)?.[0];
    if (major === undefined || numbersOf(newTag)?.[0] !== major) {
      return `The config repo has ${image} for Komodo's database, but ${container.Config.Image} is running. Another major version can't read its data. Put the old one back.`;
    }
  }
  return undefined;
}

/** On a machine that joined, Periphery is all there is of Komodo. */
function mainName(part: Part, { services }: Resolved): string {
  if (part === "traefik") return "traefik";
  const hasCore = Object.values(services).some(
    ({ image }) => parseImage(image ?? "").name === "komodo-core",
  );
  return hasCore ? "komodo-core" : "komodo-periphery";
}

const mainImage = (part: Part, file: Resolved) =>
  Object.values(file.services).find(
    ({ image }) => parseImage(image ?? "").name === mainName(part, file),
  )?.image;

const isMain = (part: Part, file: Resolved) => (container: Container) =>
  parseImage(container.Config.Image).name === mainName(part, file) &&
  serviceOf(container) in file.services;

const isCore = ({ Config }: Container) =>
  parseImage(Config.Image).name === "komodo-core";

function numbersOf(version = ""): number[] | undefined {
  const match = /^v?(\d+(?:\.\d+)*)/.exec(version);
  return match?.[1]!.split(".").map(Number);
}

/** Compares only the numbers that both have, so "2" isn't older than "2.4.0". */
function isOlder(first: string, second: string): boolean {
  const [a = [], b = []] = [numbersOf(first), numbersOf(second)];
  const index = a.findIndex((number, at) => number !== b[at]);
  return index >= 0 && index < b.length && a[index]! < b[index]!;
}

/** What a person reads as the old and the new version. */
function versionNames(part: Part, containers: Container[], next: Resolved) {
  const changes = containers.flatMap((container) => {
    const image = next.services[serviceOf(container)]?.image;
    const old = container.Config.Image;
    return image && image !== old
      ? [{ old, image, main: isMain(part, next)(container) }]
      : [];
  });
  const change = changes.find(({ main }) => main) ?? changes[0];
  if (!change) return { from: "the old services", to: "the new services" };
  const [old, image] = [parseImage(change.old), parseImage(change.image)];
  // A tag can stay the same while the digest after it changes.
  const text = ({ name, tag = "latest", digest }: typeof old) =>
    [
      ...(change.main ? [] : [name]),
      tag,
      ...(old.tag === image.tag && digest ? [digest.slice(0, 19)] : []),
    ].join(" ");
  return { from: text(old), to: text(image) };
}

async function whatWorks(
  job: Job,
  containers: Container[],
  main: Container,
): Promise<Expected> {
  const { part, host, folder } = job;
  const services = containers
    .filter(({ State }) => State.Running)
    .map(serviceOf);
  const none = { services, ports: [], key: false, servers: [] };
  if (part === "traefik") {
    const ports: string[] = [];
    for (const port of publishedPorts(main)) {
      if (await portAnswers(host, main, port)) ports.push(port);
    }
    return { ...none, ports };
  }
  if (!isCore(main)) {
    return { ...none, login: (await loginProblem(host, main)) === undefined };
  }
  const ok = await okServers(host, main, folder);
  if (!ok) return none;
  // Another machine can go away at any time, so the one that belongs to this Komodo counts.
  const own = containers
    .map((container) => environmentOf(container).PERIPHERY_CONNECT_AS)
    .filter((name) => name !== undefined && ok.includes(name)) as string[];
  return { ...none, key: true, servers: own.length > 0 ? own : ok };
}

async function waitUntilWorks(
  job: Job,
  marker: Marker,
  version: "old" | "new",
): Promise<void> {
  const file = await resolved(
    job.host,
    await place(job, fileOf(marker, version)),
  );
  const end = Date.now() + job.patience * 1000;
  for (;;) {
    const problem = await problemOf(job, marker, version, file);
    if (!problem) return;
    if (Date.now() > end) throw new Problem(problem);
    await Bun.sleep(3000);
  }
}

async function problemOf(
  { part, host, folder }: Job,
  { project, expected, oldVersion, newVersion }: Marker,
  version: "old" | "new",
  file: Resolved,
): Promise<string | undefined> {
  const containers = await containersOf(host, project);
  const main = containers.find(isMain(part, file));
  if (!main?.State.Running) return `${title[part]} doesn't run.`;
  const running = new Set(
    containers.filter(({ State }) => State.Running).map(serviceOf),
  );
  const missing = expected.services.find(
    (service) => service in file.services && !running.has(service),
  );
  if (missing) return `The container of ${missing} doesn't run.`;

  if (part === "traefik") {
    const health = main.State.Health?.Status;
    if (health && health !== "healthy") return "Traefik isn't healthy.";
    // A container that crashes again and again always has a new start time.
    if (!health && secondsUp(main) < 10) {
      return "Traefik doesn't stay up.";
    }
    const published = publishedPorts(main);
    for (const port of expected.ports) {
      if (published.includes(port) && !(await portAnswers(host, main, port))) {
        return `Traefik doesn't answer on port ${port}.`;
      }
    }
    return undefined;
  }

  if (!isCore(main)) {
    if (secondsUp(main) < 15) return "Komodo's Periphery doesn't stay up.";
    return expected.login ? loginProblem(host, main) : undefined;
  }

  const wanted = version === "old" ? oldVersion : newVersion;
  const answer = await komodoVersion(host, main);
  if (!answer) return "Komodo doesn't answer.";
  if (wanted && !isVersion(answer, wanted)) {
    return `Komodo says that it's ${answer} and not ${wanted}.`;
  }
  if (!expected.key) return undefined;
  const ok = await okServers(host, main, folder);
  if (!ok) return "Komodo doesn't accept the key of SnakeDen any more.";
  if (
    expected.servers.length > 0 &&
    !expected.servers.some((server) => ok.includes(server))
  ) {
    return `Komodo can't reach its server ${expected.servers.join(" or ")} any more.`;
  }
  return undefined;
}

const secondsUp = ({ State }: Container) =>
  (Date.now() - Date.parse(State.StartedAt)) / 1000;

/** Periphery's log is the only place that says whether the Komodo on another machine let it in. */
async function loginProblem(
  host: Host,
  periphery: Container,
): Promise<string | undefined> {
  const { out, error } = await host.run([
    ...["docker", "logs", "--since", periphery.State.StartedAt],
    nameOf(periphery),
  ]);
  const last = Bun.stripANSI(`${out}\n${error}`)
    .split("\n")
    .filter((line) =>
      /Logged in to Komodo Core|Failed to (connect|login)|Onboarding|onboard|can't connect to Core/.test(
        line,
      ),
    )
    .at(-1);
  if (last?.includes("Logged in to Komodo Core")) return undefined;
  const complaint = last?.replace(/^\S+Z\s+[A-Z]+\s+/, "").slice(0, 500);
  return `Komodo's Periphery isn't logged in to Komodo.${complaint ? ` It says: ${complaint}` : ""}`;
}

/** "2" and "2.4" match 2.4.0. */
function isVersion(answer: string, wanted: string): boolean {
  const numbers = numbersOf(answer);
  return (
    numbersOf(wanted)?.every((number, at) => number === numbers?.[at]) ?? true
  );
}

const publishedPorts = ({ HostConfig }: Container) =>
  Object.entries(HostConfig.PortBindings ?? {})
    .filter(([port, bindings]) => port.endsWith("/tcp") && bindings?.length)
    .map(([port]) => port.split("/")[0]!);

/** Asked inside the container, because the helper that updates can be in any network. */
async function portAnswers(host: Host, container: Container, port: string) {
  const { code } = await host.run([
    ...["docker", "exec", nameOf(container)],
    ...["nc", "-z", "-w", "3", "127.0.0.1", port],
  ]);
  return code === 0;
}

/** Periphery has nobody to ask, so its image has to say it. */
const versionOf = async (host: Host, main: Container) =>
  isCore(main) ? komodoVersion(host, main) : parseImage(main.Config.Image).tag;

async function komodoVersion(
  host: Host,
  core: Container,
): Promise<string | undefined> {
  const { status, body } = await askKomodo(host, core, "version");
  const version = body.trim().replace(/^v/, "");
  return status === 200 && numbersOf(version) ? version : undefined;
}

/** The names of the servers that Komodo reaches. Undefined when the key is missing or doesn't work. */
async function okServers(
  host: Host,
  core: Container,
  folder: string,
): Promise<string[] | undefined> {
  const { KOMODO_KEY, KOMODO_SECRET } = await readSecrets(
    folder,
    secretFiles.den,
  );
  if (!KOMODO_KEY || !KOMODO_SECRET) return undefined;
  const { status, body } = await askKomodo(host, core, "read/ListServers", {
    "X-Api-Key": KOMODO_KEY,
    "X-Api-Secret": KOMODO_SECRET,
  });
  if (status !== 200) return undefined;
  const servers = JSON.parse(body) as {
    name: string;
    info: { state: string };
  }[];
  return servers
    .filter(({ info }) => info.state === "Ok")
    .map(({ name }) => name);
}

/** Asked inside the container, because Komodo may have no port on the machine. The key goes in where no user can see it. */
async function askKomodo(
  host: Host,
  core: Container,
  path: string,
  headers?: Record<string, string>,
): Promise<{ status: number; body: string }> {
  const port = environmentOf(core).KOMODO_PORT ?? "9120";
  const settings = {
    url: `http://127.0.0.1:${port}/${path}`,
    ...(headers && { data: "{}" }),
  };
  const lines = [
    ...Object.entries(settings),
    ...Object.entries({
      ...headers,
      ...(headers && { "Content-Type": "application/json" }),
    }).map(([name, value]) => ["header", `${name}: ${value}`]),
  ].map(([name, value]) => `${name} = ${JSON.stringify(value)}`);
  const { code, out } = await host.run(
    [
      ...["docker", "exec", "--interactive", nameOf(core)],
      ...["curl", "--silent", "--max-time", "15", "--config", "-"],
      ...["--write-out", "\n%{http_code}"],
    ],
    { input: lines.join("\n"), timeout: 30_000 },
  );
  const end = out.lastIndexOf("\n");
  return code === 0
    ? { status: Number(out.slice(end + 1)), body: out.slice(0, end) }
    : { status: 0, body: "" };
}

const markerFile = ({ folder, part }: Job) => updateMarker(folder, part);

async function readMarker(job: Job): Promise<Marker | undefined> {
  const text = await readFile(markerFile(job), "utf8").catch(() => undefined);
  return text === undefined ? undefined : (JSON.parse(text) as Marker);
}

const writeMarker = (job: Job, marker: Marker) =>
  writeWhole(markerFile(job), JSON.stringify(marker, null, 2));

const removeMarker = (job: Job) => rm(markerFile(job), { force: true });
const remove = (folder: string) => rm(folder, { recursive: true, force: true });

/** Docker sometimes needs a moment to let go of the port of a container that kept crashing. */
async function startPatiently(host: Host, place: Place): Promise<void> {
  for (const seconds of [5, 15]) {
    try {
      return await start(host, place);
    } catch {
      await Bun.sleep(seconds * 1000);
    }
  }
  await start(host, place);
}

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
