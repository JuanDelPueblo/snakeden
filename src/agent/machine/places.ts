import type { Run } from "../run.ts";
import { type Dataset, readDatasets } from "./datasets.ts";
import type { Paths } from "./files.ts";
import { ask, lines } from "./programs.ts";

export type Places = {
  pools: { name: string; freeBytes: number }[];
  /** Folders on the pools, such as "/mnt/tank/photos". */
  folders: string[];
  /** Files to install a system from. */
  isos: { path: string; bytes: number }[];
  /** The names of the disks of VMs, such as "tank/vms/dev". */
  disks: string[];
  /** There are more folders. */
  isCut?: true;
};

const mostFolders = 1000;
/** All of it has to fit into one message. */
const mostLetters = 100_000;
const mostIsos = 100;
const longestPath = 300;

/** What there is on the pools, for whoever chooses a place for something new. */
export async function findPlaces(
  run: Run,
  paths: Pick<Paths, "mnt">,
): Promise<Places> {
  const datasets = await readDatasets(run);
  const open = datasets.filter(
    ({ isMounted, mountpoint }) => isMounted && mountpoint?.startsWith("/mnt/"),
  );
  const isPool = ({ name }: Dataset) => !name.includes("/");
  const command = ["zfs", "list", "-H", "-p", "-d", "0"];
  const free = new Map(
    lines(await ask(run, [...command, "-o", "name,available"])).map((line) => {
      const [name = "", bytes] = line.split("\t");
      return [name, Number(bytes) || 0] as const;
    }),
  );
  const found = await Promise.all(
    open.filter(isPool).map((pool) => lookThrough(pool, run, paths)),
  );
  // The ones near the top are what somebody looks for first.
  const depth = (path: string) => path.split("/").length;
  const all = [
    ...new Set([
      ...open.map(({ mountpoint }) => mountpoint!),
      ...found.flatMap((one) => one.folders),
    ]),
  ].sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));
  let letters = 0;
  const folders = all
    .slice(0, mostFolders)
    .filter((path) => (letters += path.length) <= mostLetters);
  return {
    pools: datasets
      .filter(isPool)
      .map(({ name }) => ({ name, freeBytes: free.get(name) ?? 0 }))
      .slice(0, 50),
    folders: folders.sort((a, b) => a.localeCompare(b)),
    isos: found.flatMap((one) => one.isos).slice(0, mostIsos),
    disks: datasets
      .filter(({ isVolume }) => isVolume)
      .map(({ name }) => name)
      .slice(0, 500),
    ...(folders.length < all.length && { isCut: true }),
  };
}

async function lookThrough(
  { mountpoint = "" }: Dataset,
  run: Run,
  { mnt }: Pick<Paths, "mnt">,
) {
  const place = mnt + mountpoint.slice("/mnt".length);
  const out = await ask(
    run,
    [
      ...["find", place, "-mindepth", "1", "-maxdepth", "3"],
      // What a share can't have, and what isn't for people.
      ...["(", "-name", ".*", "-o", "-name", '*[%"\\\\]*', ")", "-prune"],
      ...["-o", "-type", "d", "-printf", "d\\t0\\t%p\\n"],
      ...["-o", "-type", "f", "-iname", "*.iso", "-printf", "f\\t%s\\t%p\\n"],
    ],
    { timeoutMs: 20_000 },
  );
  const folders: string[] = [];
  const isos: Places["isos"] = [];
  for (const line of lines(out)) {
    const [kind, size, path = ""] = line.split("\t");
    const inside = `/mnt${path.slice(mnt.length)}`;
    if (!path.startsWith(`${mnt}/`) || inside.length > longestPath) continue;
    if (kind === "d") folders.push(inside);
    else isos.push({ path: inside, bytes: Number(size) || 0 });
  }
  return { folders, isos };
}
