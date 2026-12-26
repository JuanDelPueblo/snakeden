import { parseFolder, listedDepth } from "./folder-path.ts";
import type { BackupSelection } from "../../config/change-backup.ts";
import { read } from "../../config/change-machine.ts";
import { contentId } from "../../core/content-id.ts";
import { type Places, Problem } from "../../core/drivers.ts";

export type SelectionOptions = {
  revision: string;
  targets: string[];
  pools: string[];
  folders: string[];
  isCut?: boolean;
  vmDisks: { name: string; disk: string }[];
  selected: {
    folders: { path: string; to: string[] }[];
    vms: { name: string; to: string; schedule: string; keep: number }[];
  };
};

export type SelectionRequest = {
  folders: { path: string; to: string[] }[];
  vms: { name: string; pool: string }[];
};

const strange = "machine.toml has a mistake. Correct it in Git first.";

function readMachine(text: string) {
  const found = read(text);
  if ("mistake" in found) throw new Problem(strange, 409);
  return found.machine;
}

function backupOf(text: string) {
  const machine = readMachine(text);
  return {
    machine,
    backup: machine.backup ?? { targets: [], folders: [], vms: [] },
  };
}

/** Whether a folder would put a local backup target inside itself, or be inside it. */
function touchesLocalTarget(path: string, targets: string[]): boolean {
  return targets.some(
    (target) =>
      target === path ||
      target.startsWith(`${path}/`) ||
      path.startsWith(`${target}/`),
  );
}

function localTargetsOf(
  backup: ReturnType<typeof backupOf>["backup"],
): string[] {
  return backup.targets.flatMap((target) =>
    target.kind === "folder" ? [target.path] : [],
  );
}

/** What the page may offer, and what machine.toml has selected now. */
export function selectionOptions(
  text: string,
  places: Places,
): SelectionOptions {
  const { machine, backup } = backupOf(text);
  const online = new Set(places.pools.map(({ name }) => name));
  const pools = machine.pools.filter((name) => online.has(name));
  const configured = new Set(pools);
  const localTargets = localTargetsOf(backup);
  const folders = [...new Set(places.folders)].filter((path) => {
    const parsed = parseFolder(path);
    return (
      parsed !== undefined &&
      configured.has(parsed.pool) &&
      !touchesLocalTarget(path, localTargets)
    );
  });
  return {
    revision: contentId(text),
    targets: backup.targets.map(({ name }) => name),
    pools,
    folders,
    ...(places.isCut && { isCut: true }),
    vmDisks: machine.vms.map(({ name, disk }) => ({ name, disk })),
    selected: structuredClone({
      folders: backup.folders,
      vms: backup.vms,
    }),
  };
}

/** The whole selection that a request asks for, or a `Problem` that says why not. */
export function buildSelection(
  text: string,
  places: Places,
  request: SelectionRequest,
): BackupSelection {
  const { machine, backup } = backupOf(text);
  const targetNames = new Set(backup.targets.map(({ name }) => name));
  const localTargets = localTargetsOf(backup);
  const online = new Set(places.pools.map(({ name }) => name));
  const configuredOnline = new Set(
    machine.pools.filter((name) => online.has(name)),
  );
  const available = new Set(places.folders);
  const existingFolders = new Set(backup.folders.map(({ path }) => path));
  const existingVms = new Map(backup.vms.map((vm) => [vm.name, vm]));

  const folders: BackupSelection["folders"] = [];
  const seenFolders = new Set<string>();
  for (const { path, to } of request.folders) {
    if (seenFolders.has(path)) {
      throw new Problem(`The folder ${path} is selected twice.`, 409);
    }
    seenFolders.add(path);
    const parsed = parseFolder(path);
    if (!parsed) {
      throw new Problem(
        `Choose a folder below /mnt on one of this machine's pools, such as /mnt/tank/photos.`,
        409,
      );
    }
    if (!machine.pools.includes(parsed.pool)) {
      throw new Problem(
        `The pool ${parsed.pool} isn't configured on this machine.`,
        409,
      );
    }
    if (to.length === 0) {
      throw new Problem(`Choose where ${path} should be backed up.`, 409);
    }
    const seenTargets = new Set<string>();
    for (const name of to) {
      if (seenTargets.has(name)) {
        throw new Problem(
          `The backup of ${path} goes to "${name}" twice.`,
          409,
        );
      }
      seenTargets.add(name);
      if (!targetNames.has(name)) {
        throw new Problem(
          `"${name}" isn't a backup destination. Choose a destination from the list.`,
          409,
        );
      }
    }
    const isExisting = existingFolders.has(path);
    if (!isExisting) {
      if (!configuredOnline.has(parsed.pool)) {
        throw new Problem(
          `The pool ${parsed.pool} isn't open on this machine right now.`,
          409,
        );
      }
      if (touchesLocalTarget(path, localTargets)) {
        throw new Problem(
          `The local backup target is inside ${path}, so it can't be backed up there.`,
          409,
        );
      }
      const canBeUnlisted = places.isCut === true || parsed.depth > listedDepth;
      if (!available.has(path) && !canBeUnlisted) {
        throw new Problem(
          `The folder ${path} doesn't exist on this machine.`,
          409,
        );
      }
    }
    folders.push({ path, to: [...to] });
  }

  const vms: BackupSelection["vms"] = [];
  const seenVms = new Set<string>();
  for (const { name, pool } of request.vms) {
    if (seenVms.has(name)) {
      throw new Problem(`The VM ${name} is selected twice.`, 409);
    }
    seenVms.add(name);
    const vm = machine.vms.find((one) => one.name === name);
    if (!vm) {
      throw new Problem(
        `The VM ${name} isn't on this machine. Reload the page.`,
        409,
      );
    }
    if (vm.disk.startsWith("/")) {
      throw new Problem(
        `The disk of ${name} is a file. Only a ZFS volume can be copied to another pool.`,
        409,
      );
    }
    if (!machine.pools.includes(pool)) {
      throw new Problem(
        `The pool ${pool} isn't configured on this machine.`,
        409,
      );
    }
    const diskPool = vm.disk.split("/")[0];
    if (pool === diskPool) {
      throw new Problem(
        `The backup of the VM ${name} is in the same pool as its disk, so both would be lost together. Use another pool.`,
        409,
      );
    }
    const existing = existingVms.get(name);
    const samePool = existing?.to.split("/")[0] === pool;
    if (!samePool && !configuredOnline.has(pool)) {
      throw new Problem(
        `The pool ${pool} isn't open on this machine right now.`,
        409,
      );
    }
    // Selecting a restored VM again must not point its new disk at the original copies.
    const restored =
      vm.previousDisk && vm.disk.match(/-(restored(?:-\d+)?)$/)?.[1];
    const dataset = restored ? `vms-${restored}` : "vms";
    vms.push({
      name,
      to: samePool && existing ? existing.to : `${pool}/${dataset}`,
      schedule: existing?.schedule ?? "0 4 * * *",
      keep: existing?.keep ?? 7,
    });
  }

  return { folders, vms };
}

/** Reads the folders and VMs of a POST body, or throws a `Problem` for a malformed one. */
export function readSelectionRequest(
  body: Record<string, unknown>,
): SelectionRequest {
  const refuse = () =>
    new Problem("The request isn't valid. Reload the page.", 400);
  const text = (value: unknown) => {
    if (typeof value !== "string" || value === "" || value.length > 1000) {
      throw refuse();
    }
    return value;
  };
  const { folders, vms } = body;
  if (
    !Array.isArray(folders) ||
    !Array.isArray(vms) ||
    folders.length > 1000 ||
    vms.length > 1000
  ) {
    throw refuse();
  }
  const readFolders = folders.map((one: unknown) => {
    if (typeof one !== "object" || one === null || Array.isArray(one)) {
      throw refuse();
    }
    const { path, to } = one as Record<string, unknown>;
    if (!Array.isArray(to) || to.length > 100) throw refuse();
    return { path: text(path), to: to.map((name) => text(name)) };
  });
  const readVms = vms.map((one: unknown) => {
    if (typeof one !== "object" || one === null || Array.isArray(one)) {
      throw refuse();
    }
    const { name, pool } = one as Record<string, unknown>;
    return { name: text(name), pool: text(pool) };
  });
  return { folders: readFolders, vms: readVms };
}
