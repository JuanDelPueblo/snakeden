import { existsSync, readFileSync, statfsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, normalize, resolve } from "node:path";
import { type Owner, readAppSettings } from "../../config/app-settings.ts";
import { composeFile, secretsFile, settingsFile } from "../../config/app.ts";
import { machineFile } from "../../config/check-repo.ts";
import { readMachine } from "../../config/machine.ts";
import { type Plan, planApp } from "../../config/plan.ts";
import type {
  Docker,
  Image,
  Project,
  ResolvedProject,
} from "../docker/types.ts";
import { usualFolder, writeSafely } from "../store.ts";
import type { Step } from "../system.ts";
import { checkConflicts, checkProject } from "./check-project.ts";
import type { Builds, Renewed } from "./builds.ts";
import type { ConfigRepo } from "./config-repo.ts";
import { type AppPaths, envFile, type Layout, layoutOf } from "./layout.ts";
import type { Traefik } from "./health.ts";
import type { Registries } from "./registries.ts";
import type { Secrets } from "./secrets.ts";
import { exchange, type StandIns } from "./stand-ins.ts";
import type { Version } from "./state.ts";
import { AppProblem } from "./types.ts";

export type PrepareOptions = {
  layout: Layout;
  docker: Docker;
  repo: ConfigRepo;
  secrets: Secrets;
  registries: Registries;
  machine: string;
  traefik: Traefik;
  /** What every Compose file can use, besides the folders of the app. */
  variables: Record<string, string>;
  leastFreeBytes: number;
  builds: Builds;
  standIns: StandIns;
};

/** Reads what the files of an app say, at a commit. */
export async function readPlan(
  { repo, machine }: Pick<PrepareOptions, "repo" | "machine">,
  app: string,
  commit: string,
  folder: string,
): Promise<Plan> {
  return planApp({
    ...{ app, machine, files: await repo.texts(folder) },
    others: await repo.neighbours(commit, machine, app),
    machineToml: await repo.text(commit, `${machine}/${machineFile}`),
    sopsYaml: await repo.text(commit, ".sops.yaml"),
  });
}

type SignInOptions = Pick<PrepareOptions, "repo" | "machine" | "registries">;

/** Signs in to the registries of some images, with the passwords that Git has at a commit. */
export async function signIn(
  options: SignInOptions,
  images: string[],
  commit: string,
): Promise<void> {
  const { registries, secrets } = await registriesAt(options, commit);
  await options.registries.signIn(images, registries, secrets);
}

/** The sign-ins that a build may use, and no others. */
export async function signInsFor(
  options: SignInOptions,
  hosts: string[],
): Promise<Record<string, { auth: string }>> {
  if (hosts.length === 0) return {};
  const commit = await options.repo.head();
  const { registries, secrets } = commit
    ? await registriesAt(options, commit)
    : { registries: [], secrets: undefined };
  const wanted = hosts.map((host) => {
    const found = registries.find((one) => one.host === host);
    if (found) return found;
    throw new AppProblem(
      `The build needs the registry ${host}, but machine.toml has no [[registry]] for it.`,
    );
  });
  return await options.registries.authsOf(wanted, secrets);
}

/** The sign-ins to all registries of the machine, by their names. */
export async function allSignIns(
  options: SignInOptions,
): Promise<Map<string, string>> {
  const commit = await options.repo.head();
  if (!commit) return new Map();
  const { registries, secrets } = await registriesAt(options, commit);
  return await options.registries.knownAuths(registries, secrets);
}

async function registriesAt({ repo, machine }: SignInOptions, commit: string) {
  const text = await repo.text(commit, `${machine}/${machineFile}`);
  // Mistakes in other parts of the file don't matter here.
  const { registries } = readMachine(text ?? "", () => {});
  const secrets = await repo.text(commit, `${machine}/${secretsFile}`);
  return { registries, secrets };
}

/**
 * Does everything for a new version that can go wrong while the old one still runs: its files, secrets
 * and images. Afterwards, they wait next to those of the old one.
 */
export async function prepare(
  options: PrepareOptions,
  app: string,
  commit: string,
  folder: string,
  step: Step,
  /** Only a person can want a version whose images are gone, and not the one after it. */
  { isExact = false }: { isExact?: boolean } = {},
): Promise<{ version: Version; renewed: Renewed[] }> {
  const { layout, docker, repo, secrets } = options;
  const paths = layout.app(app);
  requireSpace(layout.root, options.leastFreeBytes);
  const plan = await readPlan(options, app, commit, folder);
  if (plan.problems.length > 0) throw new AppProblem(plan.problems.join(" "));

  await clearPrepared(paths);
  await repo.export(folder, paths.nextFolder);
  moveTraefikFolder(paths.nextFolder, layout);
  const project = projectOf(options, app, paths.nextFolder, paths.nextSecrets);
  await secrets.decrypt(
    paths.nextFolder,
    paths.nextSecrets,
    plan.secretOwners,
    Object.keys(project.variables),
  );
  let resolved = await docker.resolve(project);
  checkProject(resolved, layout, paths, plan.folders);
  checkConflicts(resolved, await docker.names());
  const imagesNow = () => resolved.services.flatMap(({ image }) => image ?? []);
  const work = { secrets: paths.nextSecrets, step };
  const renewed = await options.builds.renew(app, plan.builds, imagesNow(), {
    ...{ ...work, folder, isExact },
  });
  if (renewed.length > 0) {
    putInto(paths.nextFolder, renewed);
    folder = await options.standIns.folderWith(folder, renewed);
    resolved = await docker.resolve(project);
  }
  const references = imagesNow();
  await options.builds.ensure(app, plan.builds, references, work);
  step("Downloading images");
  await signIn(options, references, commit);
  await docker.pull(project);
  const images = await imagesOf(docker, resolved);
  checkImages(resolved, images);
  const version: Version = {
    commit,
    folder,
    at: new Date().toISOString(),
    about: plan.about,
    needs: plan.needs,
    ports: plan.ports,
    addresses: plan.addresses,
    services: servicesOf(resolved),
    folders: plan.folders.map((folder) => ({
      ...folder,
      uses: usesOf(folder, paths, resolved, images),
    })),
    ...(plan.owner && { owner: plan.owner }),
    ...(plan.builds.length > 0 && { builds: plan.builds }),
    isTraefik: resolved.services.some(({ ports }) =>
      ports.some(({ port }) => port === options.traefik.port),
    ),
  };
  return { version, renewed };
}

/**
 * Git names the usual folder with the addresses of all apps, so that the same files fit every machine. This
 * one can have it somewhere else.
 */
function moveTraefikFolder(folder: string, { traefik }: Layout): void {
  const usual = layoutOf(usualFolder).traefik;
  const file = join(folder, composeFile);
  if (traefik === usual || !existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  const moved = text.replaceAll(
    new RegExp(`${usual}(?=/?["':\\s]|$)`, "g"),
    () => traefik,
  );
  if (moved !== text) writeSafely(file, moved, 0o644);
}

/** Changes the images in the Compose file of a folder on this machine. */
export function putInto(folder: string, renewed: Renewed[]): void {
  const file = join(folder, composeFile);
  writeSafely(file, exchange(readFileSync(file, "utf8"), renewed), 0o644);
}

/** The same as in `prepare`, for files that are on this machine already. */
export async function decryptSecrets(
  options: Pick<PrepareOptions, "layout" | "variables" | "secrets">,
  app: string,
  folder: string,
  to: string,
): Promise<void> {
  const file = join(folder, settingsFile);
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  // It was without mistakes when this version was installed.
  const { secretFiles } = readAppSettings(text, () => {});
  const { variables } = projectOf(options, app, folder, to);
  await options.secrets.decrypt(
    folder,
    to,
    secretFiles,
    Object.keys(variables),
  );
}

export async function clearPrepared(paths: AppPaths): Promise<void> {
  await rm(paths.nextFolder, { recursive: true, force: true });
  await rm(paths.nextSecrets, { recursive: true, force: true });
  await rm(paths.oldSecrets, { recursive: true, force: true });
}

/** What Compose needs for an app whose files and secrets are in these folders. */
export function projectOf(
  { layout, variables }: Pick<PrepareOptions, "layout" | "variables">,
  app: string,
  folder: string,
  secrets: string,
): Project {
  const { data, cache } = layout.app(app);
  return {
    name: app,
    folder,
    file: join(folder, composeFile),
    envFile: join(secrets, envFile),
    variables: {
      ...variables,
      APP_DATA: data,
      APP_CACHE: cache,
      APP_SECRETS: secrets,
    },
  };
}

export function freeBytesIn(root: string): number {
  const { bavail, bsize } = statfsSync(root);
  return bavail * bsize;
}

export function requireSpace(
  root: string,
  leastFreeBytes: number,
  freeBytes = () => freeBytesIn(root),
): void {
  const free = freeBytes();
  if (free >= leastFreeBytes) return;
  throw new AppProblem(
    `The disk of this machine has only ${(free / 1024 ** 3).toFixed(1)} GB left. Free up some space first.`,
  );
}

async function imagesOf(
  docker: Docker,
  { services }: ResolvedProject,
): Promise<Map<string, Image>> {
  const images = new Map<string, Image>();
  for (const reference of new Set(services.flatMap((one) => one.image ?? []))) {
    const image = await docker.image(reference);
    if (image) images.set(reference, image);
  }
  return images;
}

/** An image can ask for a volume without a word in the Compose file. */
function checkImages(
  { services }: ResolvedProject,
  images: Map<string, Image>,
): void {
  for (const { name, image = "", mounts, profiles } of services) {
    if (profiles.length > 0) continue;
    const targets = mounts.map(({ target }) => normalize(`${target}/`));
    const loose = images
      .get(image)
      ?.volumes.find((path) => !targets.includes(normalize(`${path}/`)));
    if (loose) {
      throw new AppProblem(
        `${name} keeps data in ${loose}, and the Compose file doesn't say where that goes. Mount a folder in \${APP_DATA} there, or one in \${APP_CACHE} when it can be lost.`,
      );
    }
  }
}

/** Which services mount a folder, and who runs in them. */
function usesOf(
  { in: place, path }: Plan["folders"][number],
  { data, cache }: AppPaths,
  { services }: ResolvedProject,
  images: Map<string, Image>,
): NonNullable<Version["folders"][number]["uses"]> {
  const folder = join(place === "APP_DATA" ? data : cache, path);
  return services
    .flatMap(({ image = "", mounts, user }) =>
      mounts
        .filter(({ source }) => source && resolve(source) === resolve(folder))
        .map(({ target, readOnly }) => {
          const own = readUser(user);
          const usual = readUser(images.get(image)?.user);
          return {
            readOnly,
            use: {
              ...{ image, target },
              ...(own && { user: own }),
              ...(usual && { imageUser: usual }),
            },
          };
        }),
    )
    .sort((a, b) => Number(a.readOnly) - Number(b.readOnly))
    .map(({ use }) => use);
}

/** Undefined for a name, which only the image knows the number of. */
function readUser(text = ""): Owner | undefined {
  const [, user, group = user] = /^(\d{1,9})(?::(\d{1,9}))?$/.exec(text) ?? [];
  return user ? { user: Number(user), group: Number(group) } : undefined;
}

/** Without those that only start when somebody names their profile, except for automations. */
function servicesOf({ services }: ResolvedProject): Version["services"] {
  return services.flatMap((one): Version["services"] => {
    const { name, image = "", profiles, copies, restart, isAwaitedToEnd } = one;
    if (profiles.includes("job")) return [{ name, image, role: "job" }];
    if (profiles.length > 0 || copies === 0) return [];
    const ends = isAwaitedToEnd || restart === "no";
    return [{ name, image, role: ends ? "once" : "service" }];
  });
}

/** The mount point that isn't there. */
export const missingMount = (
  { needs }: Pick<Version, "needs">,
  isMounted: (path: string) => boolean,
): string | undefined => needs.find((path) => !isMounted(path));

export const missingWords = (path: string) =>
  `Nothing is mounted at ${path}, and this app needs it.`;
