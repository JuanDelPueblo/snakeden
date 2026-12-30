import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Plan } from "../../config/plan.ts";
import type { ContainerName, ResolvedProject } from "../docker/types.ts";
import { type AppPaths, isIn, type Layout } from "./layout.ts";
import { usualFolder } from "../store.ts";
import { AppProblem } from "./types.ts";

/**
 * Refuses what would break the promise that an app can go back to the version before, or would reach into
 * other apps. It looks at what Compose made of the file, so nothing in the file can hide from it.
 */
export function checkProject(
  { name, volumes, files, services }: ResolvedProject,
  { root, traefik }: Layout,
  paths: AppPaths,
  /** What the checks have seen, and what is looked at for links before each start. */
  known: Plan["folders"],
): void {
  const refuse = (text: string): never => {
    throw new AppProblem(text);
  };
  if (services.every(({ profiles }) => profiles.length > 0)) {
    refuse(`Nothing in the Compose file of ${name} would run.`);
  }
  if (volumes.length > 0) {
    refuse(
      `The volume ${volumes[0]} would be managed by Docker, so no snapshot or backup would have it. Mount a folder in \${APP_DATA} instead.`,
    );
  }
  const own = [paths.nextFolder, paths.nextSecrets, paths.data, paths.cache];
  const checkSource = (path: string, isReadOnly: boolean) => {
    const source = resolve(path);
    // The checks before this one only know the usual folder, and ask for a word in machine.toml there.
    if (root !== usualFolder && source !== root && isIn(source, root)) {
      refuse(
        `${source} has the folder of SnakeDen in it, with its keys and the data of all apps. Mount another folder.`,
      );
    }
    if (!isIn(root, source)) return;
    const isAddresses = isReadOnly && source === traefik;
    if (!isAddresses && !own.some((folder) => isIn(folder, source))) {
      refuse(
        `${source} belongs to SnakeDen. Use \${APP_DATA}, \${APP_CACHE}, \${APP_SECRETS} or a path that begins with ./`,
      );
    }
    const isKnown = known.some(({ in: place, path }) => {
      const folder = place === "APP_DATA" ? paths.data : paths.cache;
      return source === join(folder, path);
    });
    if (
      [paths.data, paths.cache].some((one) => isIn(one, source)) &&
      !isKnown
    ) {
      refuse(`The checks didn't see that the app uses ${source}.`);
    }
    // Docker would make an empty folder out of it, without a word.
    for (const [folder, start] of [
      [paths.nextFolder, "./"],
      [paths.nextSecrets, "secrets/"],
    ] as const) {
      if (isIn(folder, source) && !existsSync(source)) {
        refuse(
          `The Compose file mounts ${start}${source.slice(folder.length + 1)}, but Git doesn't have it.`,
        );
      }
    }
  };
  for (const file of files) checkSource(file, true);
  for (const { name, image, builds, mounts } of services) {
    if (builds) {
      refuse(`${name} would be built on this machine. Use a finished image.`);
    }
    if (!image) refuse(`${name} has no image.`);
    for (const { type, source, target, readOnly } of mounts) {
      if (type === "volume") {
        refuse(
          `${name} keeps data in ${target}, which would be in a volume of Docker, so no snapshot or backup would have it. Mount a folder in \${APP_DATA} there.`,
        );
      }
      if (type === "bind" && source) checkSource(source, readOnly);
    }
  }
}

/** Refuses what Docker can only refuse after the app was stopped. */
export function checkConflicts(
  { name, services }: ResolvedProject,
  others: ContainerName[],
): void {
  const strangers = others.filter(({ project }) => project !== name);
  const started = services.filter(({ profiles }) => profiles.length === 0);
  for (const service of started) {
    const container = service.containerName ?? `${name}-${service.name}-1`;
    if (strangers.some((one) => one.name === container)) {
      throw new AppProblem(
        `Another container on this machine already has the name ${container}.`,
      );
    }
    for (const { address, port, protocol } of service.ports) {
      const other = strangers.find(({ ports }) =>
        ports.some(
          (one) =>
            one.port === port &&
            one.protocol === protocol &&
            (!one.address || !address || one.address === address),
        ),
      );
      if (other) {
        throw new AppProblem(
          `${other.project ?? other.name} already uses port ${port} of this machine.`,
        );
      }
    }
  }
}
