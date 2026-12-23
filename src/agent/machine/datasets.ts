import { existsSync, realpathSync, statSync } from "node:fs";
import type { Run } from "../run.ts";
import type { Paths } from "./files.ts";
import { ask, lines } from "./programs.ts";

export type Dataset = {
  name: string;
  isVolume: boolean;
  /** Undefined when it has none, for example a volume. */
  mountpoint?: string;
  isMounted: boolean;
  mountsByItself: boolean;
  isLocked: boolean;
  /** The dataset whose key opens it. */
  keyOf?: string;
};

export const datasetsCommand = [
  ...["zfs", "list", "-H", "-p", "-t", "filesystem,volume", "-o"],
  "name,type,mountpoint,mounted,canmount,keystatus,encryptionroot",
];

export async function readDatasets(run: Run): Promise<Dataset[]> {
  const out = await ask(run, datasetsCommand, { timeoutMs: 30_000 });
  return lines(out).map((line) => {
    const [name = "", type, place = "", mounted, canMount, key, root] =
      line.split("\t");
    return {
      name,
      isVolume: type === "volume",
      ...(place.startsWith("/") && { mountpoint: place }),
      isMounted: mounted === "yes",
      mountsByItself: canMount === "on",
      isLocked: key === "unavailable",
      ...(root && root !== "-" && { keyOf: root }),
    };
  });
}

/**
 * Why a folder of machine.toml can't be used now, or undefined when all is well. A dataset that isn't
 * mounted leaves an empty folder in its place, and whatever is written there is hidden later.
 */
export function problemOf(
  path: string,
  datasets: Dataset[],
  paths: Pick<Paths, "mnt">,
): string | undefined {
  const pool = path.split("/")[2]!;
  const home = datasetOf(path, datasets);
  if (!home || !datasets.some(({ name }) => name === pool)) {
    return `The pool ${pool} isn't open.`;
  }
  if (!home.isMounted) {
    return home.isLocked
      ? `The dataset ${home.name} is locked.`
      : `The dataset ${home.name} isn't mounted.`;
  }
  const place = join(path, paths);
  if (!existsSync(place)) return `The folder ${path} doesn't exist.`;
  if (!statSync(place).isDirectory()) return `${path} isn't a folder.`;
  // /mnt itself can be a link.
  if (realpathSync(place) !== realpathSync(paths.mnt) + path.slice(4)) {
    return `The folder ${path} is a link to another one. Name the real one.`;
  }
  return undefined;
}

const join = (path: string, { mnt }: Pick<Paths, "mnt">) => mnt + path.slice(4);

/** The dataset that a folder belongs to. */
export function datasetOf(
  path: string,
  datasets: Dataset[],
): Dataset | undefined {
  return datasets
    .filter(
      ({ mountpoint, mountsByItself, isMounted }) =>
        mountpoint !== undefined &&
        (mountsByItself || isMounted) &&
        (path === mountpoint || path.startsWith(`${mountpoint}/`)),
    )
    .toSorted((a, b) => b.mountpoint!.length - a.mountpoint!.length)[0];
}
