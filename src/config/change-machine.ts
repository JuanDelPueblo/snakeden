import {
  addTable,
  addToList,
  changeTable,
  type Place,
  removeTable,
} from "./edit-toml.ts";
import { clientKey } from "./addresses.ts";
import { diskSizeText } from "./disk-size.ts";
import {
  exportClients,
  type Machine,
  readMachine,
  writersOf,
} from "./machine.ts";
import { hasErrors, type Problem as Mistake, reportTo } from "./problem.ts";

/** The mistake is a sentence for people, for when the machine wouldn't take it. */
export type Changed = { text: string } | { mistake: string };

export type NewVm = {
  name: string;
  cpus: number;
  /** In MiB. */
  memory: number;
  /** The ZFS volume, which isn't there yet. */
  disk: string;
  /** In bytes. machine.toml gets it in GB, rounded up. */
  size: number;
  image?: string;
  login?: string;
  sshKeys?: string[];
  iso?: string;
  mac: string;
  autostart: boolean;
};
export type VmChange = Partial<
  Pick<NewVm, "cpus" | "memory" | "size" | "autostart">
> & {
  /** The system is installed, so the ISO isn't needed any more. */
  withoutIso?: boolean;
};

export type NewShare =
  | {
      kind: "smb";
      name: string;
      path: string;
      users: string[];
      /** Those of them who can change files. */
      writers: string[];
    }
  | {
      kind: "nfs";
      path: string;
      /** Addresses and networks. */
      clients: string[];
      user: string;
      isWritable: boolean;
    };
/** Which one of machine.toml somebody means. */
export type ShareRef = { name: string } | { path: string; clients: string[] };

const strange = {
  mistake:
    "machine.toml is written in a way that SnakeDen can't change safely. Change it in Git yourself.",
};

const memoryText = (mebibytes: number) =>
  mebibytes % 1024 === 0 ? `${mebibytes / 1024}GiB` : `${mebibytes}MiB`;

export const addVm = (text: string, vm: NewVm): Changed =>
  change(text, (text, machine) => {
    const others = new Set([
      ...machine.vms.map(({ name }) => name),
      ...machine.vms.map(({ disk }) => disk),
    ]);
    if (others.has(vm.name)) {
      return { mistake: `Another VM is named ${vm.name}.` };
    }
    const next = addTable(text, "vm", {
      ...{ name: vm.name, cpus: vm.cpus, memory: memoryText(vm.memory) },
      ...{ disk: vm.disk, size: diskSizeText(vm.size), image: vm.image },
      login: vm.login,
      ssh_keys: vm.sshKeys?.length ? vm.sshKeys : undefined,
      ...{ iso: vm.iso, mac: vm.mac },
      autostart: vm.autostart ? undefined : false,
    });
    const pool = vm.disk.split("/")[0]!;
    return next && withPool(next, pool);
  });

export const changeVm = (
  text: string,
  name: string,
  { cpus, memory, size, autostart, withoutIso }: VmChange,
): Changed =>
  change(text, (text, { vms }) => {
    const now = vms.find((one) => one.name === name);
    if (!now) return gone(`the VM ${name}`);
    return changeTable(
      text,
      { key: "vm", by: { name } },
      {
        // Whoever has written "16384MiB" keeps that when nothing changes.
        ...(cpus !== undefined && cpus !== now.cpus && { cpus }),
        ...(memory !== undefined &&
          memory !== now.memory && { memory: memoryText(memory) }),
        ...(size !== undefined &&
          size !== now.size && { size: diskSizeText(size) }),
        ...(autostart !== undefined &&
          autostart !== now.autostart && { autostart }),
        ...(withoutIso && { iso: undefined }),
      },
    );
  });

export const removeVm = (text: string, name: string): Changed =>
  change(text, (text, { backup }) => {
    const copy = backup?.vms.find((one) => one.name === name);
    if (copy) {
      return {
        mistake: `The disk of ${name} is still copied to ${copy.to}. Take its [[backup.vm]] out of machine.toml in Git first. The copies stay.`,
      };
    }
    return removeTable(text, { key: "vm", by: { name } });
  });

/**
 * Adds a share, or changes the one that `before` means. Users that aren't in the file yet are added, with
 * a number and a group that nobody else has.
 */
export const saveShare = (
  text: string,
  share: NewShare,
  before?: ShareRef,
  /** The numbers of the users and groups that own something on the machine. */
  owners: number[] = [],
): Changed =>
  change(text, (text, machine) => {
    const now = before && findShare(machine, before);
    if (before && !now) return gone("this share");
    if (share.kind === "nfs") {
      // Two entries for one address can say different things.
      const taken = machine.exports
        .filter((one) => one !== now && one.path === share.path)
        .flatMap(exportClients)
        .find((client) =>
          share.clients.some((one) => isSameClient(one, client)),
        );
      if (taken) {
        return { mistake: `This folder is shared with ${taken} already.` };
      }
    }
    const people = share.kind === "smb" ? share.users : [share.user];
    const pool = share.path.split("/")[2] ?? "";
    let next = withPool(text, pool);
    for (const user of people) {
      if (next !== undefined) next = withUser(next, user, owners);
    }
    // An empty file is one too.
    if (next === undefined) return undefined;
    const values =
      share.kind === "smb"
        ? {
            ...{ name: share.name, path: share.path },
            users: inOrderOf(now && "users" in now && now.users, share.users),
            writable: writableOf(share, now),
          }
        : {
            ...{ path: share.path, user: share.user },
            client: clientOf(share.clients, now),
            // Without it, a client can write.
            writable: share.isWritable ? undefined : false,
          };
    const key = share.kind === "smb" ? "share" : "export";
    if (!before || !now) return addTable(next, key, values);
    const old: Record<string, unknown> =
      "users" in now
        ? { ...now }
        : { ...now, writable: now.isReadOnly ? false : undefined };
    const different = Object.fromEntries(
      Object.entries(values).filter(
        ([key, value]) => !isEqual(old[key], value),
      ),
    );
    return changeTable(next, placeOf(before, machine), different);
  });

/** `true` when all can write and `false` when nobody can, unless the file already says the same in its way. */
function writableOf(
  { users, writers }: { users: string[]; writers: string[] },
  now?: object,
): boolean | string[] {
  const wanted = users.filter((user) => writers.includes(user));
  const old =
    now && "writable" in now ? (now.writable as boolean | string[]) : undefined;
  const isSame =
    old !== undefined &&
    writersOf({ users, writable: old }).length === wanted.length &&
    writersOf({ users, writable: old }).every((user) =>
      wanted.includes(user),
    ) &&
    (typeof old === "boolean" || old.every((user) => users.includes(user)));
  if (isSame) return old;
  if (wanted.length === 0) return false;
  return wanted.length === users.length || wanted;
}

export const removeShare = (text: string, share: ShareRef): Changed =>
  change(text, (text, machine) => removeTable(text, placeOf(share, machine)));

export const findShare = (
  { shares, exports }: Pick<Machine, "shares" | "exports">,
  share: ShareRef,
) =>
  "name" in share
    ? shares.find(({ name }) => name === share.name)
    : exports.find(
        (one) =>
          one.path === share.path && isEqual(exportClients(one), share.clients),
      );

function placeOf(share: ShareRef, machine: Machine): Place {
  if ("name" in share) return { key: "share", by: { name: share.name } };
  const { path, clients } = share;
  const now = findShare(machine, share);
  // As the file has it, which can be a list with only one.
  const client = now && "client" in now ? now.client : clients;
  return { key: "export", by: { path, client } };
}

/** One address is a text, unless the file already has the same as a list. */
function clientOf(given: string[], now?: object): string | string[] {
  const old =
    now && "client" in now ? (now.client as string | string[]) : undefined;
  const clients = inOrderOf(old, given);
  if (old !== undefined && isEqual(exportClients({ client: old }), clients)) {
    return old;
  }
  return clients.length === 1 ? clients[0]! : clients;
}

/** Two texts can only be compared once both are addresses, and the reader says so when they aren't. */
function isSameClient(one: string, other: string): boolean {
  try {
    return clientKey(one) === clientKey(other);
  } catch {
    return one === other;
  }
}

/** Nothing depends on the order, so what is in the file already stays in its place, with its comment. */
function inOrderOf(before: unknown, next: string[]): string[] {
  if (!Array.isArray(before)) return next;
  const kept = (before as string[]).filter((one) => next.includes(one));
  return [...kept, ...next.filter((one) => !kept.includes(one))];
}

const isEqual = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

const gone = (what: string) => ({
  mistake: `Git doesn't have ${what} anymore. Look again.`,
});

/** For its folders and disks, a pool has to be in the list. */
function withPool(text: string, pool: string): string | undefined {
  const { pools } = readMachine(text, () => {});
  return pools.includes(pool) ? text : addToList(text, "pools", pool);
}

/**
 * Numbers from here on are neither those of the system, nor those that installers and TrueNAS give. A disk
 * from there can have files of people that machine.toml doesn't know.
 */
const firstId = 20_000;
const usualGroup = "shares";

function withUser(
  text: string,
  user: string,
  owners: number[],
): string | undefined {
  const { users, groups } = readMachine(text, () => {});
  if (users.some(({ name }) => name === user)) return text;
  const free = (taken: number[]) => {
    let id = firstId;
    while (taken.includes(id) || owners.includes(id)) id++;
    return id;
  };
  // Whoever shares a folder with others needs their group to change what they have made.
  const group = users.at(0)?.groups[0] ?? groups.at(0)?.name ?? usualGroup;
  let next: string | undefined = text;
  if (!groups.some(({ name }) => name === group)) {
    const gid = free(groups.map((one) => one.gid));
    next = addTable(next, "group", { name: group, gid });
  }
  const uid = free(users.map((one) => one.uid));
  return next && addTable(next, "user", { name: user, uid, groups: [group] });
}

function change(
  text: string,
  edit: (
    text: string,
    machine: Machine,
  ) => string | undefined | { mistake: string },
): Changed {
  const before = read(text);
  if ("mistake" in before) {
    return { mistake: "machine.toml has a mistake. Correct it in Git first." };
  }
  const next = edit(text, before.machine);
  if (next === undefined) return strange;
  if (typeof next !== "string") return next;
  const after = read(next);
  return "mistake" in after ? after : { text: next };
}

export function read(text: string): { machine: Machine } | { mistake: string } {
  const mistakes: Mistake[] = [];
  const machine = readMachine(text, reportTo(mistakes, "machine.toml"));
  return hasErrors(mistakes) ? { mistake: mistakes[0]!.text } : { machine };
}
