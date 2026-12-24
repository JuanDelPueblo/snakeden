import { posix } from "node:path";
import type { Report } from "./problem.ts";
import { scheduleRule } from "./schedule.ts";
import { findRepeated, type Table } from "./toml.ts";

/** What [backup] in machine.toml says. */
export type Backup = {
  targets: BackupTarget[];
  /** Folders of pools. An app's own data needs no entry. */
  folders: {
    path: string;
    /** The names of the targets. A folder can be too large for some of them, so it says where it goes. */
    to: string[];
  }[];
  /** Disks of VMs that are copied to another pool. */
  vms: {
    name: string;
    /** The dataset that the copies are in, such as "vault/vms". */
    to: string;
    schedule: string;
    /** How many copies stay. */
    keep: number;
  }[];
};

export type BackupTarget = {
  name: string;
  keep: Keep;
  /** The apps that go there. Missing for all of them. */
  apps?: string[];
  /** In KiB per second. */
  uploadLimit?: number;
} & (
  | {
      kind: "rclone" | "rest" | "folder";
      /** Such as "remote:folder", "https://backup.example.com/home/" or "/mnt/vault/backups". */
      path: string;
      schedule: string;
    }
  | {
      /** A disk that somebody plugs in from time to time. */
      kind: "disk";
      /** Of its file system. */
      uuid: string;
      /** A folder on it. */
      path?: string;
      everyDays: number;
    }
);

/** The newest backup of each of the last days, weeks and months. */
export type Keep = { daily: number; weekly: number; monthly: number };

export const defaultKeep: Keep = { daily: 7, weekly: 5, monthly: 12 };

/** Next to machine.toml, encrypted. */
export const backupSecretsFile = "backup.env";
/** Not an app. */
export const backupFolder = "backup";
export const rcloneFile = `${backupFolder}/rclone.conf`;

const kinds = ["rclone", "rest", "folder", "disk"] as const;
const isPlain = (path: string) =>
  posix.normalize(path) === path &&
  !path.endsWith("/") &&
  !path.split("/").includes("..");

const pathRules = {
  rclone: {
    is: (path: string) => /^[\w.+@-][\w.+@ -]*:[^:]*$/.test(path),
    hint: "Write the name of the remote in rclone.conf and a folder, such as drive:backups/home.",
  },
  rest: {
    is: (path: string) =>
      URL.canParse(path) &&
      /^https?:$/.test(new URL(path).protocol) &&
      !new URL(path).username,
    hint: "Write an address such as https://backup.example.com/home/. The user and the password belong in backup.env.",
  },
  folder: {
    is: (path: string) => /^\/mnt\/[^/]+\/./.test(path) && isPlain(path),
    hint: "Write a full path below /mnt without a slash at the end, such as /mnt/vault/backups.",
  },
  disk: {
    is: (path: string) =>
      !path.startsWith("/") && !path.startsWith(".") && isPlain(path),
    hint: "Write a folder on the disk without a slash at the start or the end, such as backups/home.",
  },
};
const folderRule = {
  is: (path: string) => path.startsWith("/mnt/") && isPlain(path),
  hint: "Write a full path below /mnt without a slash at the end, such as /mnt/tank/photos.",
};
const nameRule = {
  is: (name: string) => /^[\p{L}\d][\p{L}\d ._-]{0,39}$/u.test(name),
  hint: "Use letters, digits, spaces and dashes, 40 at most.",
};
const datasetRule = {
  is: (name: string) => /^[a-z][\w.-]*(\/[\w.-]+)+$/i.test(name),
  hint: "Write a dataset with its pool, such as vault/vms.",
};
const amountRule = {
  is: (amount: number) => amount > 0,
  hint: "Use a number above 0.",
};
const countRule = {
  is: (count: number) => count >= 0 && count <= 1000,
  hint: "Use a number from 0 to 1000.",
};

export function readBackup(table: Table): Backup {
  const backup: Backup = { targets: [], folders: [], vms: [] };
  for (const one of table.tables("target")) {
    const target = readTarget(one);
    one.finish();
    if (target) backup.targets.push(target);
  }
  for (const one of table.tables("folder", "path")) {
    const path = one.need("path", one.text("path", folderRule));
    const to = one.need("to", one.texts("to"))!;
    if (one.has("to") && to.length === 0) {
      one.report('"to" is empty. Add the name of a target, or remove this.');
    }
    one.finish();
    if (path) backup.folders.push({ path, to });
  }
  for (const one of table.tables("vm")) {
    const name = one.need("name", one.text("name"));
    const to = one.need("to", one.text("to", datasetRule));
    const schedule = one.need("schedule", one.text("schedule", scheduleRule));
    const keep = one.number("keep", amountRule) ?? 7;
    one.finish();
    if (name && to && schedule) backup.vms.push({ name, to, schedule, keep });
  }
  table.finish();
  return backup;
}

function readTarget(table: Table): BackupTarget | undefined {
  const name = table.need("name", table.text("name", nameRule));
  const kind = table.need(
    "kind",
    table.text("kind", {
      is: (value) => (kinds as readonly string[]).includes(value),
      hint: `Write one of ${kinds.map((one) => `"${one}"`).join(", ")}.`,
    }),
  ) as (typeof kinds)[number] | undefined;
  const keep = readKeep(table);
  const apps = table.has("apps") ? table.texts("apps") : undefined;
  const uploadLimit = table.number("upload_limit", amountRule);
  const common = { ...(apps && { apps }), ...(uploadLimit && { uploadLimit }) };
  // Without the kind, nobody can say which of these belong here.
  const path = table.text("path", kind && pathRules[kind]);
  if (!kind) {
    for (const key of ["schedule", "uuid", "every"]) table.text(key);
    return undefined;
  }
  if (kind === "disk") {
    const uuid = table.need(
      "uuid",
      table.text("uuid", {
        is: (value) => /^[\da-f]{4,}(-[\da-f]{4,})*$/i.test(value),
        hint: "Write the UUID of the file system on the disk. lsblk --fs shows it.",
      }),
    );
    const every = table.text("every", {
      is: (value) => /^[1-9]\d{0,2}d$/.test(value),
      hint: 'Write a number of days, such as "30d".',
    });
    const everyDays = Number.parseInt(every ?? "30");
    return name && uuid
      ? { name, kind, uuid, ...(path && { path }), everyDays, keep, ...common }
      : undefined;
  }
  table.need("path", path);
  const schedule = table.need("schedule", table.text("schedule", scheduleRule));
  return name && path && schedule
    ? { name, kind, path, schedule, keep, ...common }
    : undefined;
}

function readKeep(table: Table): Keep {
  const keep = { ...defaultKeep };
  const own = table.table("keep");
  if (!own) return keep;
  for (const key of ["daily", "weekly", "monthly"] as const) {
    keep[key] = own.number(key, countRule) ?? 0;
  }
  if (!keep.daily && !keep.weekly && !keep.monthly) {
    own.report(
      "With these numbers, no backup stays. Use a number above 0 for one of them.",
    );
    return { ...defaultKeep };
  }
  own.finish();
  return keep;
}

/** What only shows when [backup] is compared with the rest of machine.toml. */
export function checkBackup(
  { targets, folders, vms }: Backup,
  machine: {
    pools: string[];
    vms: { name: string; disk: string }[];
    snapshots: { dataset: string }[];
  },
  report: Report,
) {
  const twice = (what: string) => (value: string | number) =>
    report(`${what} "${value}" twice. Change or remove one.`);
  findRepeated(
    targets,
    // A folder on the machine is named after it.
    ({ name }) => slugOf(name),
    () => report("Two backup targets have nearly the same name. Rename one."),
  );
  findRepeated(
    targets,
    (one) => (one.kind === "disk" ? one.uuid.toLowerCase() : one.path),
    twice("Two backup targets use"),
  );
  findRepeated(folders, ({ path }) => path, twice("machine.toml backs up"));
  findRepeated(vms, ({ name }) => name, twice("machine.toml backs up the VM"));

  const needPool = (what: string, pool = "") => {
    if (machine.pools.includes(pool)) return;
    report(`${what} is in the pool ${pool}. Add "${pool}" to pools.`);
  };
  const poolOf = (path: string) => path.split("/")[2];
  for (const target of targets) {
    if (target.kind !== "folder") continue;
    needPool(`The backup target "${target.name}"`, poolOf(target.path));
    for (const { path } of folders) {
      if (!`${target.path}/`.startsWith(`${path}/`)) continue;
      report(
        `The backup target "${target.name}" is inside ${path}, which has a backup itself. Move one of them.`,
      );
    }
  }
  for (const { path, to } of folders) {
    needPool(`The backup of ${path}`, poolOf(path));
    for (const name of to) {
      if (targets.some((target) => target.name === name)) continue;
      report(
        `The backup of ${path} goes to "${name}". Add a [[backup.target]] with that name.`,
      );
    }
  }
  for (const { name, to } of vms) {
    const pool = to.split("/")[0]!;
    needPool(`The backup of the VM ${name}`, pool);
    if (machine.snapshots.some(({ dataset }) => dataset === `${to}/${name}`)) {
      report(
        `[[snapshots]] has ${to}/${name}, which is the backup of the VM ${name}. Nothing new would fit to it then. Remove it there.`,
      );
    }
    const vm = machine.vms.find((one) => one.name === name);
    if (!vm) {
      report(
        `machine.toml backs up the VM ${name}, but has no [[vm]] with that name.`,
      );
    } else if (vm.disk.startsWith("/")) {
      report(
        `The disk of the VM ${name} is a file. Only a ZFS volume can be copied to another pool.`,
      );
    } else if (vm.disk.split("/")[0] === pool) {
      report(
        `The backup of the VM ${name} is in the same pool as its disk, so both would be lost together. Use another pool.`,
      );
    }
  }
}

/** The name of a target as a part of a path. */
export const slugOf = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^\p{L}\d]+/gu, "-")
    .replace(/^-|-$/g, "") || "target";

/** The names of the values in backup.env, and what each is for. */
export function backupSecretsOf({ targets }: Pick<Backup, "targets">) {
  if (targets.length === 0) return [];
  return [
    {
      name: "BACKUP_PASSWORD",
      about: "the password that encrypts the backups",
    },
  ];
}
