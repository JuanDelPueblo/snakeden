import { statfsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, normalize } from "node:path";
import type {
  Docker,
  Image,
  Project,
  ResolvedProject,
} from "../docker/types.ts";
import type { Step } from "../system.ts";
import { checkConflicts, checkProject } from "./check-project.ts";
import type { ConfigRepo } from "./config-repo.ts";
import { type AppPaths, composeFile, envFile, type Layout } from "./layout.ts";
import type { Traefik } from "./health.ts";
import type { Secrets } from "./secrets.ts";
import type { Version } from "./state.ts";
import { type AppPlan, AppProblem, type ReadApp } from "./types.ts";

export type PrepareOptions = {
  layout: Layout;
  docker: Docker;
  repo: ConfigRepo;
  secrets: Secrets;
  readApp: ReadApp;
  machine: string;
  traefik: Traefik;
  /** What every Compose file can use, besides the folders of the app. */
  variables: Record<string, string>;
  leastFreeBytes: number;
};

/** Reads what the files of an app say, at a commit. */
export async function readPlan(
  {
    repo,
    readApp,
    machine,
  }: Pick<PrepareOptions, "repo" | "readApp" | "machine">,
  app: string,
  commit: string,
  folder: string,
): Promise<AppPlan> {
  const machineToml = await repo.text(commit, `${machine}/machine.toml`);
  const sopsYaml = await repo.text(commit, ".sops.yaml");
  return readApp({
    app,
    machine,
    files: await repo.texts(folder),
    ...(machineToml !== undefined && { machineToml }),
    ...(sopsYaml !== undefined && { sopsYaml }),
  });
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
): Promise<Version> {
  const { layout, docker, repo, secrets } = options;
  const paths = layout.app(app);
  requireSpace(layout.root, options.leastFreeBytes);
  const plan = await readPlan(options, app, commit, folder);
  if (plan.problems.length > 0) throw new AppProblem(plan.problems.join(" "));

  await clearPrepared(paths);
  await repo.export(folder, paths.nextFolder);
  const project = projectOf(options, app, paths.nextFolder, paths.nextSecrets);
  await secrets.decrypt(
    paths.nextFolder,
    paths.nextSecrets,
    plan.secretOwners,
    Object.keys(project.variables),
  );
  const resolved = await docker.resolve(project);
  checkProject(resolved, layout, paths);
  checkConflicts(resolved, await docker.names());
  step("Downloading images");
  await docker.pull(project);
  const images = await imagesOf(docker, resolved);
  checkImages(resolved, images);
  return {
    commit,
    folder,
    at: new Date().toISOString(),
    about: plan.about,
    needs: plan.needs,
    ports: plan.ports,
    addresses: plan.addresses,
    services: servicesOf(resolved),
    folders: foldersOf(resolved, images, plan.owner, paths),
    isTraefik: resolved.services.some(({ ports }) =>
      ports.some(({ port }) => port === options.traefik.port),
    ),
  };
}

export async function clearPrepared(paths: AppPaths): Promise<void> {
  await rm(paths.nextFolder, { recursive: true, force: true });
  await rm(paths.nextSecrets, { recursive: true, force: true });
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

export function requireSpace(root: string, leastFreeBytes: number): void {
  const { bavail, bsize } = statfsSync(root);
  if (bavail * bsize >= leastFreeBytes) return;
  const free = (bavail * bsize) / 1024 ** 3;
  throw new AppProblem(
    `The disk of this machine has only ${free.toFixed(1)} GB left. Free some space first.`,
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

/** Without those that only start when somebody names their profile, except for automations. */
function servicesOf({ services }: ResolvedProject): Version["services"] {
  return services.flatMap((one): Version["services"] => {
    const { name, image = "", profiles, copies, restart, isAwaitedToEnd } = one;
    if (profiles.includes("job")) return [{ name, image, role: "job" }];
    if (profiles.length > 0 || copies === 0) return [];
    const ends =
      isAwaitedToEnd || restart === "no" || restart?.startsWith("on-failure");
    return [{ name, image, role: ends ? "once" : "service" }];
  });
}

/**
 * Docker makes missing folders for root alone, and then an app that runs as somebody else can't write to
 * them. So the agent makes them, for whoever the app runs as.
 */
function foldersOf(
  { services }: ResolvedProject,
  images: Map<string, Image>,
  owner: AppPlan["owner"],
  { data, cache }: AppPaths,
): Version["folders"] {
  const folders = new Map<string, Version["folders"][number]>();
  for (const { image = "", user, mounts } of services) {
    const [, uid = 0, gid = uid] =
      /^(\d+)(?::(\d+))?$/.exec(user ?? images.get(image)?.user ?? "") ?? [];
    for (const { type, source: path } of mounts) {
      if (type !== "bind" || !path || folders.has(path)) continue;
      if (path.startsWith(`${data}/`) || path.startsWith(`${cache}/`)) {
        const runner = { user: Number(uid), group: Number(gid) };
        folders.set(path, { path, ...(owner ?? runner) });
      }
    }
  }
  return [...folders.values()];
}

/** The mount point that isn't there. */
export const missingMount = (
  { needs }: Pick<Version, "needs">,
  isMounted: (path: string) => boolean,
): string | undefined => needs.find((path) => !isMounted(path));

export const missingWords = (path: string) =>
  `Nothing is mounted at ${path}, and this app needs it.`;
