import { isMissing } from "../disks.ts";
import type { Run } from "../run.ts";
import type { Paths } from "./files.ts";
import { lines } from "./programs.ts";
import { MachineProblem } from "./types.ts";

export type Dataset = {
  name: string;
  isVolume: boolean;
  /** Undefined when it has none, for example a volume. */
  mountpoint?: string;
  isMounted: boolean;
  /** "noauto" waits for a person, and "off" never has files that anybody could see. */
  mounts: "on" | "noauto" | "off";
  isLocked: boolean;
  /** The dataset whose key opens it. */
  keyOf?: string;
};

export const datasetsCommand = [
  ...["zfs", "list", "-H", "-p", "-t", "filesystem,volume", "-o"],
  "name,type,mountpoint,mounted,canmount,keystatus,encryptionroot",
];

const silent = "ZFS doesn't answer, so nothing on its pools can change now.";

/**
 * Throws when ZFS doesn't answer. To take that for a machine without pools would mean to turn off all
 * shares because of one slow disk.
 */
export async function readDatasets(run: Run): Promise<Dataset[]> {
  const reply = await run(datasetsCommand, { timeoutMs: 30_000 }).catch(
    (error: unknown) => {
      if (isMissing(error)) return { code: 0, out: "", error: "" };
      console.error("Couldn't read the datasets:", error);
      throw new MachineProblem(silent);
    },
  );
  // Without its module, there really are no pools.
  if (reply.code !== 0 && !/modules? .*(load|insert)/i.test(reply.error)) {
    console.error("Couldn't read the datasets:", reply.error);
    throw new MachineProblem(silent);
  }
  return lines(reply.out).map((line) => {
    const [name = "", type, place = "", mounted, canMount, key, root] =
      line.split("\t");
    return {
      name,
      isVolume: type === "volume",
      ...(place.startsWith("/") && { mountpoint: place }),
      isMounted: mounted === "yes",
      mounts: canMount === "on" || canMount === "noauto" ? canMount : "off",
      isLocked: key === "unavailable",
      ...(root && root !== "-" && { keyOf: root }),
    };
  });
}

export const missingFolder = (path: string) =>
  `The folder ${path} doesn't exist.`;

/**
 * The names above a dataset that aren't there yet, the outermost first. ZFS could make them with "-p", but
 * mounts them then: a new dataset "tank/vms" would lie on the folder /mnt/tank/vms, and hide its files.
 */
export function parentsToMake(
  dataset: string,
  known: Pick<Dataset, "name">[],
): string[] {
  const parts = dataset.split("/").slice(0, -1);
  return parts
    .map((_, index) => parts.slice(0, index + 1).join("/"))
    .filter((name) => !known.some((one) => one.name === name));
}
/** It only holds others, and never has files of its own. */
export const makeParent = (name: string) => [
  ...["zfs", "create", "-o", "canmount=off", name],
];

/** The folders of machine.toml that can't be used now, with the reason. */
export async function brokenFolders(
  folders: string[],
  datasets: Dataset[],
  run: Run,
  paths: Pick<Paths, "mnt">,
): Promise<Map<string, string>> {
  const found = await Promise.all(
    [...new Set(folders)].map(async (path) => {
      const problem =
        problemOf(path, datasets) ?? (await lookInside(path, run, paths));
      return problem ? [[path, problem] as const] : [];
    }),
  );
  return new Map(found.flat());
}

/**
 * Why a folder can't be used, as far as its dataset tells. One that isn't open leaves an empty folder
 * in its place, and whatever is written there is hidden later.
 */
function problemOf(path: string, datasets: Dataset[]): string | undefined {
  const pool = path.split("/")[2]!;
  const home = datasetOf(path, datasets);
  if (!home || !datasets.some(({ name }) => name === pool)) {
    return `The pool ${pool} isn't open.`;
  }
  if (home.isMounted) return undefined;
  return home.isLocked
    ? `The folder ${home.name} is locked.`
    : `The folder ${home.name} isn't open.`;
}

/** In a process of its own, because a pool without its disks can stop whoever asks for good. */
async function lookInside(
  path: string,
  run: Run,
  { mnt }: Pick<Paths, "mnt">,
): Promise<string | undefined> {
  const place = mnt + path.slice("/mnt".length);
  const command = ["realpath", "--canonicalize-existing", "--"];
  const { out, error } = await run([...command, mnt, `${place}/.`], {
    timeoutMs: 20_000,
  }).catch((reason: unknown) => {
    console.error(`Couldn't look at ${path}:`, reason);
    throw new MachineProblem(silent);
  });
  // /mnt itself can be a link.
  const [base, real] = lines(out);
  if (real === undefined) {
    return error.includes("Not a directory")
      ? `${path} isn't a folder.`
      : (await isBehindLink(path, base ?? mnt, run, mnt))
        ? `The folder ${path} would be behind a link to another one. Name the real one.`
        : missingFolder(path);
  }
  return real === `${base}${path.slice("/mnt".length)}`
    ? undefined
    : `The folder ${path} is a link to another one. Name the real one.`;
}

/** Whether a folder that isn't there yet would land somewhere else than its path says. */
async function isBehindLink(
  path: string,
  base: string,
  run: Run,
  mnt: string,
): Promise<boolean> {
  const rest = path.slice("/mnt".length);
  const command = ["realpath", "--canonicalize-missing", "--", mnt + rest];
  const { code, out } = await run(command, { timeoutMs: 20_000 }).catch(() => ({
    ...{ code: 1, out: "" },
  }));
  return code !== 0 || out.trim() !== base + rest;
}

/** The dataset that a folder belongs to. */
export function datasetOf(
  path: string,
  datasets: Dataset[],
): Dataset | undefined {
  return datasets
    .filter(
      ({ mountpoint, mounts, isMounted }) =>
        mountpoint !== undefined &&
        (mounts !== "off" || isMounted) &&
        (path === mountpoint || path.startsWith(`${mountpoint}/`)),
    )
    .toSorted(
      (a, b) =>
        b.mountpoint!.length - a.mountpoint!.length ||
        // Two can have the same place, for example an old one that is kept.
        Number(b.isMounted) - Number(a.isMounted),
    )[0];
}

/**
 * Says that a dataset below a folder isn't there. In its place is an empty folder, and what somebody
 * saves in it can't be seen any more when the dataset is back.
 */
export function gapIn(path: string, datasets: Dataset[]): string | undefined {
  const isIn = ({ mountpoint = "" }: Dataset) =>
    mountpoint.startsWith(`${path}/`);
  const gap = datasets.find(
    (one) =>
      isIn(one) &&
      one.mounts !== "off" &&
      !one.isMounted &&
      !datasets.some(
        ({ mountpoint, isMounted }) =>
          isMounted && mountpoint === one.mountpoint,
      ),
  );
  if (!gap) return undefined;
  const state = gap.isLocked ? "is locked" : "isn't open";
  return `The folder ${gap.name} in it ${state}, so its folder ${gap.mountpoint} is empty. Save nothing there.`;
}
