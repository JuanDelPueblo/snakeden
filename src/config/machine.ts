import { isIPv4, isIPv6 } from "node:net";
import { posix } from "node:path";
import { clientKey } from "./addresses.ts";
import { type Backup, checkBackup, readBackup } from "./backup.ts";
import { diskSizes, readDiskSize, wholeGigabytes } from "./disk-size.ts";
import { isName, nameRule } from "./files.ts";
import { memorySizes, readMemory } from "./memory.ts";
import { openPortRule, type OpenPort, readOpenPort } from "./ports.ts";
import type { Report } from "./problem.ts";
import { scheduleRule } from "./schedule.ts";
import { findImage, vmImages } from "./vm-images.ts";
import { findRepeated, readToml, type Table } from "./toml.ts";

/**
 * Goes up when a file can have something that an older agent refuses. The den then doesn't write one for it.
 * 2: sizes of disks in GB, and a list in "writable". 3: a list in "client".
 * 4: the previous disk and backup of a restored VM.
 * 5: packages, updates, SSH and the firewall of a machine with Debian.
 * 6: older systems of a machine with Debian. Its pools, shares and VMs count now too.
 */
export const machineFormat = 6;

/** What machine.toml says. Whatever is missing stays as the system has it. */
export type Machine = {
  /** Apps that may control Docker, and with it the machine. */
  dockerSocket: string[];
  /** Apps that may reach out of their containers, for example into "/" or to a disk. */
  systemAccess: string[];
  /** Ports of the machine itself that the firewall lets in, besides the ones that SnakeDen opens. */
  ports: OpenPort[];
  /** ZFS pools that have to be open before apps start. They are at /mnt/<name>. */
  pools: string[];
  network?: {
    /** With the size of the network behind it, such as "192.0.2.10/24". */
    address: string;
    gateway: string;
    dns: string[];
    /** The bridge that holds the address. VMs connect to it. */
    bridge?: string;
    /** False when the network card must not cut and join packets itself, because it hangs then. */
    nicOffload: boolean;
  };
  ups?: { shutdownAfter: number };
  /** After how many days each disk tests itself again. 0 means never. */
  diskTests: { short: number; long: number };
  /** Places with images that need a sign-in, such as private ones on ghcr.io. */
  registries: { host: string; user: string }[];
  groups: { name: string; gid: number }[];
  users: {
    name: string;
    uid: number;
    /** The first group owns what the user makes. */
    groups: string[];
  }[];
  snapshots: {
    dataset: string;
    schedule: string;
    keep: number;
    /** Also of every dataset below it. */
    withChildren: boolean;
  }[];
  /** Folders for computers, over SMB. */
  shares: {
    name: string;
    path: string;
    users: string[];
    /** True and false are about all of them. A list has those who can change files, and the others only read. */
    writable: boolean | string[];
    /** Addresses and networks that may use it. Empty means the network that the machine is in. */
    clients: string[];
  }[];
  /** Folders over NFS. */
  exports: {
    path: string;
    /** An address, a network such as "192.0.2.0/24", or a list of these. */
    client: string | string[];
    /** Everything that a client does counts as done by this user. */
    user: string;
    isReadOnly?: true;
  }[];
  vms: {
    name: string;
    cpus: number;
    /** In MiB. */
    memory: number;
    /** A ZFS volume such as "tank/vms/dev", or the full path of a file. */
    disk: string;
    /** The disk that this VM had before a restore. Both previous fields go together. */
    previousDisk?: string;
    /** The dataset that held copies of the previous disk, in another pool. */
    previousBackup?: string;
    /**
     * The snapshot of a ZFS volume, such as "tank/vms/dev@move". When the disk isn't there yet, it's made
     * as a clone of it, so the old disk stays as it is.
     */
    from?: string;
    /** In bytes. A disk that isn't there yet is made with this size, and one that is smaller grows. */
    size?: number;
    /** What a new disk begins with, by its id in `vmImages`. */
    image?: string;
    /** The user that the image makes at its first start, and who may sign in as that. */
    login?: string;
    sshKeys?: string[];
    /** The full path of a file to install a system from. It starts while the disk is empty. */
    iso?: string;
    mac: string;
    /** Starts with the machine. */
    autostart: boolean;
  }[];
  /** Missing without any backups besides the snapshots. */
  backup?: Backup;

  // Only for a machine with its own Debian. What is missing is up to Debian.

  /** Must be installed. Whatever else is installed is nobody's business. */
  packages?: string[];
  /** What Debian installs by itself. */
  updates?: {
    automatic: "security" | "off";
    /** How many systems from before an update are kept. Only on Btrfs. */
    snapshots?: number;
  };
  ssh?: { passwordLogin?: boolean; rootLogin?: boolean };
  /** Closed except for apps, `ports`, SSH and Tailscale. */
  firewall?: { incoming: "closed" };
};

const emptyMachine = (): Machine => ({
  dockerSocket: [],
  systemAccess: [],
  ports: [],
  pools: [],
  diskTests: { short: 7, long: 30 },
  registries: [],
  groups: [],
  users: [],
  snapshots: [],
  shares: [],
  exports: [],
  vms: [],
});

const names = { is: isName, hint: nameRule };
const accounts = {
  is: (name: string) => /^[a-z_][a-z0-9_-]{0,31}$/.test(name),
  hint: "Use lower case letters, digits and dashes, and begin with a letter.",
};
const pools = {
  is: (name: string) => /^[a-z][\w.-]*$/i.test(name),
  hint: "Write the name of the pool only, such as tank.",
};
const datasets = {
  is: (name: string) =>
    /^[a-z][\w.-]*(\/[\w.-]+)*$/i.test(name) && isPlain(name),
  hint: "Write the dataset with its pool, such as tank/photos.",
};
const folders = {
  // Samba and NFS give a meaning to these characters.
  is: (path: string) =>
    path.startsWith("/mnt/") && isPlain(path) && !/[\p{Cc}"\\%]/u.test(path),
  hint: 'Write a full path below /mnt without a slash at the end, such as /mnt/tank/photos. Leave out ", % and backslashes.',
};
const disks = {
  is: (text: string) =>
    text.startsWith("/")
      ? isPlain(text)
      : /^[^/]+\/./.test(text) && datasets.is(text),
  hint: "Write a ZFS volume with its pool, such as tank/vms/dev, or the full path of a file.",
};
const volumes = {
  is: (text: string) => text.includes("/") && datasets.is(text),
  hint: "Write a ZFS volume with its pool, such as tank/vms/dev.",
};
const backupDatasets = {
  is: (text: string) =>
    /^[a-z][\w.-]*(\/[\w.-]+)+$/i.test(text) && isPlain(text),
  hint: "Write a dataset with its pool, such as vault/vms.",
};
const snapshots = {
  is: (text: string) => {
    const [volume = "", name = "", ...rest] = text.split("@");
    return (
      volume.includes("/") &&
      datasets.is(volume) &&
      /^[\w.:-]+$/.test(name) &&
      rest.length === 0
    );
  },
  hint: "Write the snapshot of a ZFS volume, such as tank/vms/dev@move.",
};
const isos = {
  is: (path: string) => folders.is(path) && /\.iso$/i.test(path),
  hint: "Write the full path of an ISO file below /mnt, such as /mnt/tank/isos/debian.iso.",
};
export const sshKeys = {
  // The rest of the line is a comment, and options before it could run programs.
  is: (key: string) =>
    /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]{40,}={0,3}( [^\p{Cc}]{0,200})?$/u.test(
      key,
    ),
  hint: "Write a public key, such as ssh-ed25519 AAAA….",
};
const isPlain = (path: string) =>
  posix.normalize(path) === path && !path.endsWith("/");

/**
 * These end in files that root reads, so nothing else may pass. isIPv4 refuses a zero in front, which some
 * programs read as an octal number. isIPv6 takes the name of a network card behind a "%".
 */
const isIp = (text: string) =>
  isIPv4(text) || (isIPv6(text) && !text.includes("%"));
const addresses = { is: isIp, hint: "Write an address such as 192.0.2.1." };
const withSize = (text: string) => {
  const [address = "", size = "", ...rest] = text.split("/");
  const isRight =
    rest.length === 0 &&
    /^[1-9]\d*$/.test(size) &&
    // A smaller number would mean half of the internet or more.
    Number(size) >= 8 &&
    Number(size) <= (address.includes(":") ? 128 : 32);
  return isIp(address) && isRight;
};
const networkAddress = {
  is: withSize,
  hint: "Write the address with the size of the network behind it, such as 192.0.2.10/24.",
};
const clients = {
  is: (text: string) => isIp(text) || withSize(text),
  hint: "Write an address such as 192.0.2.20, or a network such as 192.0.2.0/24.",
};
/** The den hears of no more. */
const mostClients = 100;
const ids = {
  is: (id: number) => id > 0 && id < 65534,
  hint: "Use a number from 1 to 65533.",
};
/** These become arguments of apt, which takes a "-" at the end of a name as the wish to remove it. */
const packages = {
  is: (name: string) => /^[a-z0-9][a-z0-9+.-]{0,98}[a-z0-9+]$/.test(name),
  hint: "Write the name of a Debian package, such as htop.",
};
const testDays = {
  is: (count: number) => count >= 0 && count <= 366,
  hint: "Write a number of days up to 366, or 0 for no tests of this kind.",
};
const amounts = {
  is: (amount: number) => amount > 0,
  hint: "Use a number above 0.",
};

export function readMachine(text: string, report: Report): Machine {
  const machine = emptyMachine();
  const file = readToml(text, report);
  if (!file) return machine;

  machine.dockerSocket = file.texts("docker_socket", names);
  machine.systemAccess = file.texts("system_access", names);
  machine.ports = file
    .texts("ports", openPortRule)
    .map((port) => readOpenPort(port)!);
  machine.pools = file.texts("pools", pools);
  const network = file.table("network");
  if (network) machine.network = readNetwork(network);
  const ups = file.table("ups");
  if (ups) {
    const shutdownAfter = ups.need(
      "shutdown_after",
      ups.number("shutdown_after", amounts),
    );
    ups.finish();
    if (shutdownAfter) machine.ups = { shutdownAfter };
  }

  readDebian(file, machine);

  const diskTests = file.table("disk_tests");
  if (diskTests) {
    const { short, long } = machine.diskTests;
    machine.diskTests = {
      short: diskTests.number("short_every", testDays) ?? short,
      long: diskTests.number("long_every", testDays) ?? long,
    };
    diskTests.finish();
  }

  readAll(file, "registry", "host", machine.registries, (table) => {
    const host = table.need(
      "host",
      table.text("host", {
        is: (value) => /^[a-z0-9.-]+(:\d+)?$/.test(value),
        hint: "Write the host only, such as ghcr.io.",
      }),
    );
    const user = table.need("user", table.text("user"));
    return host && user ? { host, user } : undefined;
  });
  readAll(file, "group", "name", machine.groups, (table) => {
    const name = table.need("name", table.text("name", accounts));
    const gid = table.need("gid", table.number("gid", ids));
    return name && gid ? { name, gid } : undefined;
  });
  readAll(file, "user", "name", machine.users, (table) => {
    const name = table.need("name", table.text("name", accounts));
    const uid = table.need("uid", table.number("uid", ids));
    const groups = table.need("groups", table.texts("groups", accounts))!;
    if (table.has("groups") && groups.length === 0) {
      table.report(
        '"groups" is empty. Add the group that owns the files of this user.',
      );
    }
    return name && uid ? { name, uid, groups } : undefined;
  });
  readAll(file, "snapshots", "dataset", machine.snapshots, (table) => {
    const dataset = table.need("dataset", table.text("dataset", datasets));
    const schedule = table.need(
      "schedule",
      table.text("schedule", scheduleRule),
    );
    const keep = table.need("keep", table.number("keep", amounts));
    const withChildren = table.boolean("children") ?? false;
    return dataset && schedule && keep
      ? { dataset, schedule, keep, withChildren }
      : undefined;
  });
  readAll(file, "share", "name", machine.shares, (table) => {
    const name = table.need(
      "name",
      table.text("name", {
        is: (value) =>
          /^[\w-]([\w -]{0,38}[\w-])?$/.test(value) &&
          !/^(global|homes|printers)$/i.test(value),
        hint: "Use letters, digits, spaces and dashes, 40 at most. Samba keeps global, homes and printers for itself.",
      }),
    );
    const path = table.need("path", table.text("path", folders));
    const users = table.need("users", table.texts("users", accounts))!;
    const writable = table.isList("writable")
      ? table.texts("writable", accounts)
      : (table.boolean(
          "writable",
          'true, false or a list of users, such as ["sam"]',
        ) ?? false);
    const stranger =
      typeof writable !== "boolean" &&
      writable.find((user) => !users.includes(user));
    if (stranger) {
      table.report(
        `"writable" has ${stranger}, and "users" doesn't. Add ${stranger} there too.`,
      );
    }
    const allowed = table.texts("clients", clients);
    return name && path
      ? { name, path, users, writable, clients: allowed }
      : undefined;
  });
  readAll(file, "export", "path", machine.exports, (table) => {
    const path = table.need("path", table.text("path", folders));
    const client = table.need(
      "client",
      table.isList("client")
        ? table.texts("client", clients)
        : table.text("client", clients),
    );
    if (client?.length === 0) {
      table.report('"client" is empty. Add an address, or remove the export.');
    }
    if (Array.isArray(client) && client.length > mostClients) {
      table.report(
        `"client" has more than ${mostClients} addresses. Name networks in their place.`,
      );
    }
    const user = table.need("user", table.text("user", accounts));
    // Most of those that want NFS are programs with a place for their files.
    const isWritable = table.boolean("writable") ?? true;
    return path && client && user
      ? { path, client, user, ...(!isWritable && { isReadOnly: true }) }
      : undefined;
  });
  readAll(file, "vm", "name", machine.vms, readVm);
  const backup = file.table("backup");
  if (backup) machine.backup = readBackup(backup);
  file.finish();
  // After the others, because those say what belongs there instead.
  file.refuseHidden();
  checkTogether(machine, report);
  return machine;
}

function readAll<T>(
  file: Table,
  key: string,
  name: string,
  into: T[],
  read: (table: Table) => T | undefined,
) {
  for (const table of file.tables(key, name)) {
    const entry = read(table);
    table.finish();
    if (entry) into.push(entry);
  }
}

/** What SnakeDen looks after on a machine with its own Debian. */
function readDebian(file: Table, machine: Machine) {
  const wanted = file.texts("packages", packages);
  if (file.has("packages")) machine.packages = wanted;
  const updates = file.table("updates");
  if (updates) {
    const automatic = updates.need(
      "automatic",
      updates.text("automatic", {
        is: (value) => value === "security" || value === "off",
        hint: 'Write "security" or "off".',
      }),
    );
    const snapshots = updates.number("snapshots", {
      is: (value) => Number.isInteger(value) && value >= 1 && value <= 50,
      hint: "Write how many systems are kept, from 1 to 50.",
    });
    updates.finish();
    if (automatic) {
      machine.updates = {
        automatic: automatic as "security" | "off",
        ...(snapshots !== undefined && { snapshots }),
      };
    }
  }
  const ssh = file.table("ssh");
  if (ssh) {
    const passwordLogin = ssh.boolean("password_login");
    const rootLogin = ssh.boolean("root_login");
    ssh.finish();
    machine.ssh = {
      ...(passwordLogin !== undefined && { passwordLogin }),
      ...(rootLogin !== undefined && { rootLogin }),
    };
  }
  const firewall = file.table("firewall");
  if (firewall) {
    const incoming = firewall.need(
      "incoming",
      firewall.text("incoming", {
        is: (value) => value === "closed",
        hint: 'Write "closed", or remove [firewall].',
      }),
    );
    firewall.finish();
    if (incoming) machine.firewall = { incoming: "closed" };
  }
}

function readNetwork(table: Table): Machine["network"] {
  const address = table.need("address", table.text("address", networkAddress));
  const gateway = table.need("gateway", table.text("gateway", addresses));
  const dns = table.need("dns", table.texts("dns", addresses))!;
  const bridge = table.text("bridge", {
    is: (value) =>
      /^[a-z][a-z0-9-]{0,14}$/.test(value) &&
      // The firewall lets in everything from networks with the first names, and the others are taken.
      !/^(br-|docker|tailscale|veth|tap|lo$)/.test(value),
    hint: "Use lower case letters and digits, 15 at most, such as br0. Names of Docker and Tailscale, such as br-1 and docker0, are taken.",
  });
  const nicOffload = table.boolean("nic_offload") ?? true;
  table.finish();
  if (!address || !gateway) return undefined;
  if (address.includes(":") !== gateway.includes(":")) {
    table.report(
      '"address" and "gateway" are of different kinds. Use IPv4 or IPv6 for both.',
    );
  }
  return { address, gateway, dns, ...(bridge && { bridge }), nicOffload };
}

function readVm(table: Table): Machine["vms"][number] | undefined {
  const name = table.need("name", table.text("name", names));
  if (name && /^\d+$/.test(name)) {
    table.report("Incus doesn't take a name with digits only. Add a letter.");
  }
  const cpus = table.need("cpus", table.number("cpus", amounts));
  const memory = table.need("memory", table.text("memory", memorySizes));
  const disk = table.need("disk", table.text("disk", disks));
  const previousDisk = table.text("previous_disk", volumes);
  const previousBackup = table.text("previous_backup", backupDatasets);
  if (table.has("previous_disk") !== table.has("previous_backup")) {
    table.report(
      '"previous_disk" and "previous_backup" go together. Add or remove both.',
    );
  }
  const from = table.text("from", snapshots);
  const sizeText = table.text("size", diskSizes);
  const size = sizeText && readDiskSize(sizeText);
  const image = table.text("image", {
    is: (value) => findImage(value) !== undefined,
    hint: `Write one of these: ${vmImages.map(({ id }) => id).join(", ")}.`,
  });
  const login = table.text("login", accounts);
  const keys = table.texts("ssh_keys", sshKeys);
  const iso = table.text("iso", isos);
  const mac = table.need(
    "mac",
    table.text("mac", {
      is: (value) => /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(value),
      hint: "Write it like 02:00:00:12:34:56.",
    }),
  );
  const autostart = table.boolean("autostart") ?? true;
  if (image && !size) {
    table.report('"size" is missing. A disk from an image needs one.');
  }
  const needed = findImage(image)?.minBytes ?? 0;
  if (size && size < needed) {
    table.report(
      `This image needs a disk with at least ${wholeGigabytes(needed)} GB.`,
    );
  }
  if (image && (!login || keys.length === 0)) {
    table.report(
      'Nobody could sign in. Add "login" with a name, and "ssh_keys" with a public key.',
    );
  }
  if (from && (image || iso)) {
    table.report('"from" doesn\'t go together with "image" and "iso".');
  }
  if (disk?.startsWith("/") && (size || image)) {
    table.report(
      '"size" and "image" are only for a ZFS volume. Name one in "disk".',
    );
  }
  if (!name || !cpus || !memory || !disk || !mac) return undefined;
  return {
    name,
    cpus,
    memory: readMemory(memory),
    disk,
    ...(previousDisk && previousBackup && { previousDisk, previousBackup }),
    ...(from && { from }),
    ...(size && { size }),
    ...(image && { image }),
    ...(login && { login }),
    ...(keys.length > 0 && { sshKeys: keys }),
    ...(iso && { iso }),
    mac: mac.toLowerCase(),
    autostart,
  };
}

/** Who can change the files of a share. */
export const writersOf = ({
  users,
  writable,
}: Pick<Machine["shares"][number], "users" | "writable">): string[] =>
  users.filter((user) =>
    typeof writable === "boolean" ? writable : writable.includes(user),
  );

/** Everybody who may open a folder over NFS. */
export const exportClients = ({
  client,
}: Pick<Machine["exports"][number], "client">): string[] =>
  typeof client === "string" ? [client] : client;

/** The name of the value in secrets.env that holds the password of a user for shares. */
export const sharePasswordName = (user: string) =>
  `SHARE_PASSWORD_${user.toUpperCase().replaceAll("-", "_")}`;

/** The name of the value in secrets.env next to machine.toml with the password for a registry. */
export const registrySecretOf = (host: string) =>
  `REGISTRY_PASSWORD_${host.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;

/** What an app may do on the machine that others may not. */
export const rightsOf = (
  { dockerSocket, systemAccess, registries }: Machine,
  app: string,
) => ({
  registries: registries.map(({ host }) => host),
  mayUseDocker: dockerSocket.includes(app),
  mayUseSystem: systemAccess.includes(app) || dockerSocket.includes(app),
});

/** The names of the values in secrets.env next to machine.toml, and what each is for. */
export function secretsOf({ registries, shares }: Machine) {
  const users = new Set(shares.flatMap(({ users }) => users));
  return [
    ...registries.map(({ host, user }) => ({
      name: registrySecretOf(host),
      about: `the password or token of ${user} for ${host}`,
    })),
    ...[...users].map((user) => ({
      name: sharePasswordName(user),
      about: `the password that ${user} opens shares with`,
    })),
  ];
}

/** What only shows when the parts are compared with each other. */
function checkTogether(machine: Machine, report: Report) {
  const { pools, network, registries, groups, users } = machine;
  const { snapshots, shares, exports, vms } = machine;
  const repeated = <T>(
    entries: T[],
    valueOf: (entry: T) => string | number,
    sentence: (value: string | number) => string,
  ) =>
    findRepeated(entries, valueOf, (value) =>
      report(`${sentence(value)} Change or remove one.`),
    );
  const named = <T extends { name: string }>(entries: T[], what: string) =>
    repeated(
      entries,
      ({ name }) => name.toLowerCase(),
      (name) => `Two ${what} have the name "${name}".`,
    );
  named(groups, "groups");
  named(users, "users");
  named(shares, "shares");
  named(vms, "VMs");
  repeated(
    groups,
    ({ gid }) => gid,
    (gid) => `Two groups have the number ${gid}.`,
  );
  repeated(
    users,
    ({ uid }) => uid,
    (uid) => `Two users have the number ${uid}.`,
  );
  repeated(
    vms,
    ({ mac }) => mac,
    (mac) => `Two VMs have the MAC address ${mac}.`,
  );
  repeated(
    vms,
    ({ disk }) => disk,
    (disk) => `Two VMs use the disk ${disk}.`,
  );
  repeated(
    snapshots,
    ({ dataset, schedule }) =>
      `${dataset} at "${schedule.trim().split(/\s+/).join(" ")}"`,
    (entry) => `Two [[snapshots]] are of ${entry}.`,
  );
  repeated(
    registries,
    ({ host }) => host,
    (host) => `The registry ${host} is here twice.`,
  );

  const needPool = (what: string, pool: string | undefined) => {
    if (!pool || pools.includes(pool)) return;
    report(`${what} is in the pool ${pool}. Add "${pool}" to pools.`);
  };
  const poolOf = (path: string) => /^\/mnt\/([^/]+)/.exec(path)?.[1];
  const diskParent = (disk: string) => disk.slice(0, disk.lastIndexOf("/"));
  const copies = [
    ...(machine.backup?.vms ?? []).map(({ name, to }) => ({
      path: `${to}/${name}`,
      name,
    })),
    ...vms.flatMap(({ name, previousBackup }) =>
      previousBackup ? [{ path: `${previousBackup}/${name}`, name }] : [],
    ),
  ];
  for (const { dataset } of snapshots) {
    needPool(`The dataset ${dataset}`, dataset.split("/")[0]);
  }
  for (const { path } of [...shares, ...exports]) {
    needPool(`The folder ${path}`, poolOf(path));
  }
  for (const { name, disk, previousDisk, previousBackup, from, iso } of vms) {
    if (from) {
      const [volume = ""] = from.split("@");
      if (disk.startsWith("/") || disk.split("/")[0] !== from.split("/")[0]) {
        report(
          `The disk of the VM ${name} can't be made from ${from}. Both have to be ZFS volumes in the same pool.`,
        );
      } else if (disk === volume) {
        report(
          `The disk of the VM ${name} is made from itself. Give "disk" another name than ${volume}.`,
        );
      }
    }
    if (iso) needPool(`The ISO of the VM ${name}`, poolOf(iso));
    needPool(
      `The disk of the VM ${name}`,
      disk.startsWith("/") ? poolOf(disk) : disk.split("/")[0],
    );
    if (previousDisk) {
      const parent = diskParent(disk);
      if (disk.startsWith("/")) {
        report(
          `The VM ${name} has a previous disk, so its disk has to be a ZFS volume.`,
        );
      } else if (previousDisk === disk) {
        report(
          `The previous disk of the VM ${name} is the same as its disk. Give "previous_disk" another name.`,
        );
      } else if (diskParent(previousDisk) !== parent) {
        report(
          `The previous disk of the VM ${name} has to be next to ${disk}, in ${parent}.`,
        );
      }
      const other = vms.find(
        (one) =>
          one.name !== name &&
          (one.disk === previousDisk ||
            (one.previousDisk === previousDisk && one.name > name)),
      );
      if (other) {
        report(
          `The previous disk of the VM ${name}, ${previousDisk}, is used by the VM ${other.name}. Change or remove one.`,
        );
      }
      const copy = copies.find((one) => one.path === previousDisk);
      if (copy) {
        report(
          `The previous disk of the VM ${name}, ${previousDisk}, is the copy of the VM ${copy.name}. Change or remove one.`,
        );
      }
    }
    if (previousBackup) {
      needPool(
        `The previous backup of the VM ${name}`,
        previousBackup.split("/")[0],
      );
      if (
        !disk.startsWith("/") &&
        previousBackup.split("/")[0] === disk.split("/")[0]
      ) {
        report(
          `The previous backup of the VM ${name} is in the same pool as its disk. Use another pool.`,
        );
      }
    }
  }

  const needUser = (what: string, name: string) => {
    if (users.some((user) => user.name === name)) return;
    report(`${what} names the user ${name}. Add a [[user]] with that name.`);
  };
  for (const { name, users } of shares) {
    for (const user of users) needUser(`The share "${name}"`, user);
  }
  for (const [path, all] of Map.groupBy(exports, ({ path }) => path)) {
    const known = new Map<string, string>();
    for (const client of all.flatMap(exportClients)) {
      const before = known.get(clientKey(client));
      if (before === undefined) known.set(clientKey(client), client);
      else {
        report(
          before === client
            ? `The folder ${path} is shared with ${client} twice. Remove one.`
            : `The folder ${path} is shared with ${before} and ${client}, which are the same. Remove one.`,
        );
      }
    }
  }
  for (const { path, user } of exports) {
    needUser(`The export of ${path}`, user);
  }
  for (const user of users) {
    for (const group of user.groups) {
      if (groups.some(({ name }) => name === group)) continue;
      report(
        `The user ${user.name} is in the group ${group}. Add a [[group]] with that name.`,
      );
    }
  }
  if (vms.length > 0 && !network?.bridge) {
    report("VMs need a bridge to reach the network. Add bridge to [network].");
  }
  if (machine.backup) checkBackup(machine.backup, machine, report);
}
