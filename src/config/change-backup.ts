import type { Backup } from "./backup.ts";
import type { Changed } from "./change-machine.ts";
import {
  addTable,
  changeTable,
  removeTable,
  type Values,
} from "./edit-toml.ts";
import { readMachine } from "./machine.ts";
import { hasErrors, type Problem, reportTo } from "./problem.ts";

/** The folders and VMs that machine.toml should back up. */
export type BackupSelection = Pick<Backup, "folders" | "vms">;

const strange = {
  mistake:
    "machine.toml is written in a way that SnakeDen can't change safely. Change it in Git yourself.",
};

const folderKey = "backup.folder";
const vmKey = "backup.vm";

export function changeBackupSelection(
  text: string,
  selection: BackupSelection,
): Changed {
  const before: Problem[] = [];
  const machine = readMachine(text, reportTo(before, "machine.toml"));
  if (hasErrors(before)) {
    return { mistake: "machine.toml has a mistake. Correct it in Git first." };
  }

  const desiredFolders = new Set<string>();
  for (const { path } of selection.folders) {
    if (desiredFolders.has(path)) {
      return {
        mistake: `machine.toml backs up "${path}" twice. Change or remove one.`,
      };
    }
    desiredFolders.add(path);
  }
  const desiredVms = new Set<string>();
  for (const { name } of selection.vms) {
    if (desiredVms.has(name)) {
      return {
        mistake: `machine.toml backs up the VM "${name}" twice. Change or remove one.`,
      };
    }
    desiredVms.add(name);
  }

  const current = machine.backup ?? { folders: [], vms: [] };
  const currentFolders = new Map(
    current.folders.map((folder) => [folder.path, folder]),
  );
  const currentVms = new Map(current.vms.map((vm) => [vm.name, vm]));
  const edits: ((text: string) => string | undefined)[] = [];

  // From the bottom, so a comment about all entries goes with the last of them.
  for (const folder of current.folders.toReversed()) {
    if (!desiredFolders.has(folder.path)) {
      edits.push((text) =>
        removeTable(text, { key: folderKey, by: { path: folder.path } }),
      );
    }
  }
  for (const folder of selection.folders) {
    const now = currentFolders.get(folder.path);
    if (!now) {
      edits.push((text) =>
        addTable(text, folderKey, {
          path: folder.path,
          to: folder.to,
        }),
      );
    } else if (!Bun.deepEquals(now.to, folder.to)) {
      edits.push((text) =>
        changeTable(
          text,
          { key: folderKey, by: { path: folder.path } },
          { to: folder.to },
        ),
      );
    }
  }

  for (const vm of current.vms.toReversed()) {
    if (!desiredVms.has(vm.name)) {
      edits.push((text) =>
        removeTable(text, { key: vmKey, by: { name: vm.name } }),
      );
    }
  }
  for (const vm of selection.vms) {
    const now = currentVms.get(vm.name);
    if (!now) {
      edits.push((text) =>
        addTable(text, vmKey, {
          name: vm.name,
          to: vm.to,
          schedule: vm.schedule,
          keep: vm.keep,
        }),
      );
      continue;
    }
    const values: Values = {};
    if (now.to !== vm.to) values.to = vm.to;
    if (now.schedule !== vm.schedule) values.schedule = vm.schedule;
    if (now.keep !== vm.keep) values.keep = vm.keep;
    if (Object.keys(values).length > 0) {
      edits.push((text) =>
        changeTable(text, { key: vmKey, by: { name: vm.name } }, values),
      );
    }
  }

  if (edits.length === 0) return { text };
  let next = text;
  for (const edit of edits) {
    const changed = edit(next);
    if (changed === undefined) return strange;
    next = changed;
  }
  const after: Problem[] = [];
  readMachine(next, reportTo(after, "machine.toml"));
  return hasErrors(after) ? { mistake: after[0]!.text } : { text: next };
}
