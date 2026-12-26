import { posix } from "node:path";
import { type Changed, read } from "./change-machine.ts";
import { changeTable } from "./edit-toml.ts";
import type { Machine } from "./machine.ts";

const strange = {
  mistake:
    "machine.toml is written in a way that SnakeDen can't change safely. Change it in Git yourself.",
};

const isPlain = (path: string) =>
  posix.normalize(path) === path && !path.endsWith("/");
const isVolume = (path: string) =>
  /^[a-z][\w.-]*(\/[\w.-]+)+$/i.test(path) && isPlain(path);
const parentOf = (volume: string) => volume.slice(0, volume.lastIndexOf("/"));
const leafOf = (volume: string) => volume.slice(volume.lastIndexOf("/") + 1);

/** After a second restore and rollback, only the disk name identifies the first restored copy. */
export function vmCopyDestination(
  pool: string,
  name: string,
  disk: string,
): string {
  const leaf = leafOf(disk);
  const suffix = leaf.match(/-(restored(?:-\d+)?)$/)?.[1];
  return suffix && leaf === `${name}-${suffix}`
    ? `${pool}/vms-${suffix}`
    : `${pool}/vms`;
}

/**
 * Switches a VM to a restored disk that is already there, keeping the old disk and its copy place for
 * one rollback. A rollback switches back and clears both, and only changes the backup place when the VM
 * is still selected for backup.
 */
export function changeVmDisk(
  text: string,
  name: string,
  change: { disk: string; to: string } | { rollback: true },
): Changed {
  const before = read(text);
  if ("mistake" in before) {
    return { mistake: "machine.toml has a mistake. Correct it in Git first." };
  }
  const now = before.machine.vms.find((one) => one.name === name);
  if (!now) {
    return { mistake: `Git doesn't have the VM ${name} anymore. Look again.` };
  }
  const next =
    "rollback" in change
      ? rollback(text, before.machine, now)
      : activate(text, before.machine, now, change);
  if (next === undefined) return strange;
  if (typeof next !== "string") return next;
  const after = read(next);
  return "mistake" in after ? after : { text: next };
}

type Vm = Machine["vms"][number];

function activate(
  text: string,
  machine: Machine,
  now: Vm,
  change: { disk: string; to: string },
): string | undefined | { mistake: string } {
  const backup = machine.backup?.vms.find((one) => one.name === now.name);
  if (!backup) {
    return {
      mistake: `The VM ${now.name} has no backup selected. Select it in Backups first.`,
    };
  }
  const problem = newDiskProblem(machine, now, change.disk);
  if (problem) return { mistake: problem };
  if (change.to === backup.to) {
    return {
      mistake: `The copies of ${now.name} are already in ${change.to}. Choose a new dataset for the restored disk.`,
    };
  }
  if (now.previousBackup && change.to === now.previousBackup) {
    return {
      mistake: `${change.to} was used for the copies of ${now.name} before. Choose a new dataset for the restored disk.`,
    };
  }
  // A restored disk is already there, so nothing may create, clone or resize it.
  let next: string | undefined = changeTable(
    text,
    { key: "vm", by: { name: now.name } },
    {
      disk: change.disk,
      previous_disk: now.disk,
      previous_backup: backup.to,
      from: undefined,
      size: undefined,
      image: undefined,
      login: undefined,
      ssh_keys: undefined,
      iso: undefined,
    },
  );
  if (next === undefined) return undefined;
  next = changeTable(
    next,
    { key: "backup.vm", by: { name: now.name } },
    { to: change.to },
  );
  return next;
}

function rollback(
  text: string,
  machine: Machine,
  now: Vm,
): string | undefined | { mistake: string } {
  if (!now.previousDisk || !now.previousBackup) {
    return {
      mistake: `The VM ${now.name} has no previous disk to roll back to.`,
    };
  }
  let next: string | undefined = changeTable(
    text,
    { key: "vm", by: { name: now.name } },
    {
      disk: now.previousDisk,
      previous_disk: undefined,
      previous_backup: undefined,
      from: undefined,
      size: undefined,
      image: undefined,
      login: undefined,
      ssh_keys: undefined,
      iso: undefined,
    },
  );
  if (next === undefined) return undefined;
  const backup = machine.backup?.vms.find((one) => one.name === now.name);
  if (backup) {
    next = changeTable(
      next,
      { key: "backup.vm", by: { name: now.name } },
      { to: now.previousBackup },
    );
  }
  return next;
}

function newDiskProblem(
  machine: Machine,
  now: Vm,
  disk: string,
): string | undefined {
  if (now.disk.startsWith("/") || !isVolume(disk)) {
    return `The restored disk has to be a ZFS volume next to ${now.disk}.`;
  }
  const parent = parentOf(now.disk);
  if (!parent || parentOf(disk) !== parent) {
    return `The restored disk has to be next to ${now.disk}, in ${parent || "the same dataset"}.`;
  }
  const leaf = leafOf(disk);
  if (!/^[a-z0-9-]+$/.test(leaf)) {
    return `The name "${leaf}" for the restored disk can only use lowercase letters, numbers, and hyphens.`;
  }
  if (disk === now.disk) {
    return `${disk} is the disk of ${now.name}. Choose a new name next to it for the restored disk.`;
  }
  if (disk === now.previousDisk) {
    return `${disk} was the disk of ${now.name} before. Choose a new name next to it for the restored disk.`;
  }
  const other = machine.vms.find(
    (one) =>
      one.name !== now.name && (one.disk === disk || one.previousDisk === disk),
  );
  if (other) {
    return `${disk} is used by the VM ${other.name}. Choose a name that isn't in use.`;
  }
  const copies = [
    ...(machine.backup?.vms ?? []).map(({ name, to }) => ({
      path: `${to}/${name}`,
      what: `the copy of the VM ${name}`,
    })),
    ...machine.vms.flatMap(({ name, previousBackup }) =>
      previousBackup
        ? [
            {
              path: `${previousBackup}/${name}`,
              what: `the previous copy of the VM ${name}`,
            },
          ]
        : [],
    ),
  ];
  const copy = copies.find((one) => one.path === disk);
  if (copy) {
    return `${disk} is ${copy.what}. Choose a name that isn't in use.`;
  }
  return undefined;
}
