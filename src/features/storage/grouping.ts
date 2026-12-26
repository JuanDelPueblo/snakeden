import type { Machine, Pool, Share, SnapshotSchedule } from "@/core/types.ts";
import { poolLevel } from "@/web/find-problems.ts";
import { fileSystemStorage } from "@/web/usage-parts.ts";

export type Folders = {
  shares: Share[];
  snapshots: SnapshotSchedule[];
};

const emptyFolders = (): Folders => ({ shares: [], snapshots: [] });

export const hasFolders = ({ shares, snapshots }: Folders) =>
  shares.length > 0 || snapshots.length > 0;

/** Group the same way on the overview and in the machine's Storage tab. */
export function groupStorage(
  machine: Machine,
  pools: Pool[],
  shares: Share[],
  snapshots: SnapshotSchedule[],
) {
  const here = (item: { machineId: string }) => item.machineId === machine.id;
  const systems = (machine.system?.fileSystems ?? []).map((fs) => ({
    ...emptyFolders(),
    path: fs.path,
    system: fileSystemStorage(fs),
  }));
  const groups = pools
    .filter(here)
    .toSorted((a, b) => Number(!poolLevel(a)) - Number(!poolLevel(b)))
    .map((pool) => ({ ...emptyFolders(), path: `/mnt/${pool.name}`, pool }));
  const unmatched = emptyFolders();

  // Match a complete path component. A nested mount takes precedence over its parent.
  const roots = [...groups, ...systems].sort(
    (a, b) => b.path.length - a.path.length,
  );
  const location = (path: string): Folders =>
    roots.find((root) => {
      // A missing pool must never make its folders look like files on the system disk.
      if (root.path === "/")
        return path.startsWith("/") && !path.startsWith("/mnt/");
      return path === root.path || path.startsWith(root.path + "/");
    }) ?? unmatched;

  const byShare = new Map(
    groups.flatMap((group) =>
      group.pool.contents.flatMap((item) =>
        item.shareId ? [[item.shareId, group] as const] : [],
      ),
    ),
  );
  for (const share of shares.filter(here)) {
    (byShare.get(share.id) ?? location(share.path)).shares.push(share);
  }
  for (const snapshot of snapshots.filter(here)) {
    // ZFS reports a dataset name such as tank/photos. Shares use absolute paths.
    const path = snapshot.folder.startsWith("/")
      ? snapshot.folder
      : `/mnt/${snapshot.folder}`;
    location(path).snapshots.push(snapshot);
  }
  for (const parent of [...roots, unmatched]) {
    parent.shares.sort((a, b) => Number(!a.problem) - Number(!b.problem));
    parent.snapshots.sort((a, b) => Number(!a.problem) - Number(!b.problem));
  }
  return { systems, pools: groups, unmatched };
}
export type StorageGroups = ReturnType<typeof groupStorage>;
