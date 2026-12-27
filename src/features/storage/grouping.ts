import type {
  Alert,
  Disk,
  Machine,
  Pool,
  Share,
  SnapshotSchedule,
  SystemDisk,
} from "@/core/types.ts";
import { poolLevel } from "@/web/find-problems.ts";
import { fileSystemStorage } from "@/web/usage-parts.ts";
import { describeDisk, problemsFirst } from "./disks.ts";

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
  alerts: Alert[] = [],
) {
  const here = (item: { machineId: string }) => item.machineId === machine.id;
  const disks = machine.system?.disks ?? [];
  const localPools = pools.filter(here);
  const warnings = alerts.filter(
    (one) => one.machineId === machine.id && one.diskId,
  );
  const assigned = new Set<string>();
  const attach = (disk: SystemDisk | Disk, pool?: Pool) => {
    const primary = "id" in disk && !assigned.has(disk.id);
    if ("id" in disk) assigned.add(disk.id);
    return describeDisk(disk, primary, warnings, pool);
  };
  const systems = (machine.system?.fileSystems ?? []).map((fs) => ({
    ...emptyFolders(),
    path: fs.path,
    fsType: fs.fsType,
    device: fs.device,
    system: fileSystemStorage(fs),
    disks: disks
      .filter(({ id }) => fs.diskIds?.includes(id))
      .map((disk) => attach(disk))
      .sort(problemsFirst),
  }));
  const groups = localPools
    .toSorted((a, b) => Number(!poolLevel(a)) - Number(!poolLevel(b)))
    .map((pool) => ({
      ...emptyFolders(),
      // Older agents report dataset names without a mount path.
      path: pool.mountPath ?? `/mnt/${pool.name}`,
      pool,
      disks: pool.disks
        .map((member) =>
          attach(
            disks.find((disk) => disk.name === member.name) ?? member,
            pool,
          ),
        )
        .sort(problemsFirst),
    }));
  const unmatchedDisks = disks
    .filter(({ id }) => !assigned.has(id))
    .map((disk) => attach(disk))
    .sort(problemsFirst);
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
    const group = snapshot.folder.startsWith("/")
      ? location(snapshot.folder)
      : groups.find(({ pool }) => pool.name === snapshot.folder.split("/")[0]);
    (group ?? unmatched).snapshots.push(snapshot);
  }
  for (const parent of [...roots, unmatched]) {
    parent.shares.sort((a, b) => Number(!a.problem) - Number(!b.problem));
    parent.snapshots.sort((a, b) => Number(!a.problem) - Number(!b.problem));
  }
  return { systems, pools: groups, unmatched, unmatchedDisks };
}
export type StorageGroups = ReturnType<typeof groupStorage>;
