import { expect, test } from "bun:test";
import { changeBackupSelection } from "./change-backup.ts";
import type { Changed } from "./change-machine.ts";
import { readMachine } from "./machine.ts";
import { changeVmDisk, vmCopyDestination } from "./vm-recovery.ts";

test("only the restore names for this VM get separate backup datasets", () => {
  expect(
    vmCopyDestination("vault", "dev-restored", "tank/vms/dev-restored"),
  ).toBe("vault/vms");
  expect(vmCopyDestination("vault", "dev", "tank/vms/other-restored-2")).toBe(
    "vault/vms",
  );
  expect(vmCopyDestination("vault", "dev", "tank/vms/dev-restored-2")).toBe(
    "vault/vms-restored-2",
  );
});

const base = `# My server
pools = ["tank", "vault"] # both pools

[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = ["192.0.2.1"]
bridge = "br0"

[ups]
shutdown_after = 300

# Where backups go
[[backup.target]]
name = "Vault"
kind = "folder"
path = "/mnt/vault/backups/home"
schedule = "0 2 * * *"

# The dev machine
[[vm]]
name = "dev" # dev
cpus = 2
memory = "2GiB"
disk = "tank/vms/dev" # old disk
from = "tank/old/dev@move"
mac = "02:00:00:12:34:56"
autostart = false

# Copies of dev
[[backup.vm]]
name = "dev"
to = "vault/vms" # old place
schedule = "30 3 * * *"
keep = 4
`;

const imageBase = `pools = ["tank", "vault"]

[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = []
bridge = "br0"

[[vm]]
name = "dev"
cpus = 4
memory = "8GiB"
disk = "tank/vms/dev"
size = "64GB"
image = "debian-13"
login = "sam"
ssh_keys = ["ssh-ed25519 ${"A".repeat(68)} sam@laptop"]
iso = "/mnt/tank/isos/debian.iso"
mac = "02:00:00:12:34:56"

[[backup.vm]]
name = "dev"
to = "vault/vms"
schedule = "0 1 * * *"
keep = 7
`;

const textOf = (changed: Changed) => {
  if ("mistake" in changed) throw new Error(changed.mistake);
  return changed.text;
};
const mistakeOf = (changed: Changed) =>
  "mistake" in changed ? changed.mistake : "none";
const machineOf = (text: string) =>
  readMachine(text, (problem) => {
    throw new Error(String(problem));
  });

const withoutBackup = `${base.slice(0, base.indexOf("# Copies of dev")).trimEnd()}\n`;

test("switching to a restored disk keeps comments and other tables, and records both previous settings", () => {
  const activated = textOf(
    changeVmDisk(base, "dev", {
      disk: "tank/vms/dev-restored",
      to: "vault/vms-restored",
    }),
  );
  const machine = machineOf(activated);
  expect(machine.vms).toEqual([
    {
      name: "dev",
      cpus: 2,
      memory: 2048,
      disk: "tank/vms/dev-restored",
      previousDisk: "tank/vms/dev",
      previousBackup: "vault/vms",
      mac: "02:00:00:12:34:56",
      autostart: false,
    },
  ]);
  expect(machine.backup?.vms).toEqual([
    {
      name: "dev",
      to: "vault/vms-restored",
      schedule: "30 3 * * *",
      keep: 4,
    },
  ]);
  expect(activated).toContain("# My server");
  expect(activated).toContain("# Where backups go\n[[backup.target]]");
  expect(activated).toContain("# The dev machine\n[[vm]]");
  expect(activated).toContain('name = "dev" # dev');
  expect(activated).toContain("# Copies of dev\n[[backup.vm]]");
  expect(activated).not.toContain("from =");
  expect(activated).not.toContain("tank/old/dev@move");
  expect(activated).toContain('to = "vault/vms-restored" # old place');
  type Parsed = {
    network: unknown;
    ups: unknown;
    backup: { target: unknown };
    vm: { cpus: unknown; memory: unknown; mac: unknown; autostart: unknown }[];
  };
  const before = Bun.TOML.parse(base) as Parsed;
  const after = Bun.TOML.parse(activated) as Parsed;
  expect(after.network).toEqual(before.network);
  expect(after.ups).toEqual(before.ups);
  expect(after.backup.target).toEqual(before.backup.target);
  const [beforeVm] = before.vm;
  const [afterVm] = after.vm;
  expect(afterVm!.cpus).toBe(beforeVm!.cpus);
  expect(afterVm!.memory).toBe(beforeVm!.memory);
  expect(afterVm!.mac).toBe(beforeVm!.mac);
  expect(afterVm!.autostart).toBe(beforeVm!.autostart);
});

test("a restored disk drops image settings and a rollback does not bring them back", () => {
  const activated = textOf(
    changeVmDisk(imageBase, "dev", {
      disk: "tank/vms/dev-restored",
      to: "vault/vms-restored",
    }),
  );
  const machine = machineOf(activated);
  const vm = machine.vms[0]!;
  expect(vm).toMatchObject({
    disk: "tank/vms/dev-restored",
    previousDisk: "tank/vms/dev",
    previousBackup: "vault/vms",
  });
  for (const key of ["size", "image", "login", "sshKeys", "iso", "from"]) {
    expect(vm).not.toHaveProperty(key);
  }
  for (const line of ["size =", "image =", "login =", "ssh_keys =", "iso ="]) {
    expect(activated).not.toContain(line);
  }
  const rolled = textOf(changeVmDisk(activated, "dev", { rollback: true }));
  const back = machineOf(rolled).vms[0]!;
  expect(back).toMatchObject({ disk: "tank/vms/dev" });
  expect(back).not.toHaveProperty("previousDisk");
  expect(back).not.toHaveProperty("previousBackup");
  for (const key of ["size", "image", "login", "sshKeys", "iso", "from"]) {
    expect(back).not.toHaveProperty(key);
  }
});

test("a second restore rolls back to the immediately previous active disk and backup", () => {
  const first = textOf(
    changeVmDisk(base, "dev", {
      disk: "tank/vms/dev-restored",
      to: "vault/vms-restored",
    }),
  );
  const second = textOf(
    changeVmDisk(first, "dev", {
      disk: "tank/vms/dev-restored-2",
      to: "vault/vms-restored-2",
    }),
  );
  expect(machineOf(second).vms[0]).toMatchObject({
    disk: "tank/vms/dev-restored-2",
    previousDisk: "tank/vms/dev-restored",
    previousBackup: "vault/vms-restored",
  });
  expect(machineOf(second).backup?.vms[0]?.to).toBe("vault/vms-restored-2");

  const rolled = textOf(changeVmDisk(second, "dev", { rollback: true }));
  const machine = machineOf(rolled);
  expect(machine.vms[0]).toMatchObject({ disk: "tank/vms/dev-restored" });
  expect(machine.vms[0]).not.toHaveProperty("previousDisk");
  expect(machine.vms[0]).not.toHaveProperty("previousBackup");
  expect(machine.backup?.vms[0]).toEqual({
    name: "dev",
    to: "vault/vms-restored",
    schedule: "30 3 * * *",
    keep: 4,
  });
  expect(rolled).toContain("# My server");
  expect(mistakeOf(changeVmDisk(rolled, "dev", { rollback: true }))).toContain(
    "no previous disk",
  );

  const firstBack = textOf(changeVmDisk(first, "dev", { rollback: true }));
  const original = machineOf(firstBack);
  expect(original.vms[0]?.disk).toBe("tank/vms/dev");
  expect(original.vms[0]).not.toHaveProperty("previousDisk");
  expect(original.vms[0]).not.toHaveProperty("previousBackup");
  expect(original.backup?.vms[0]?.to).toBe("vault/vms");
});

test("a backup can be unselected after a restore, and a rollback does not enable it again", () => {
  const activated = textOf(
    changeVmDisk(base, "dev", {
      disk: "tank/vms/dev-restored",
      to: "vault/vms-restored",
    }),
  );
  const unselected = textOf(
    changeBackupSelection(activated, { folders: [], vms: [] }),
  );
  expect(unselected).not.toContain("[[backup.vm]]");
  expect(machineOf(unselected).backup?.vms ?? []).toEqual([]);
  const rolled = textOf(changeVmDisk(unselected, "dev", { rollback: true }));
  const machine = machineOf(rolled);
  expect(machine.vms[0]?.disk).toBe("tank/vms/dev");
  expect(machine.vms[0]).not.toHaveProperty("previousDisk");
  expect(machine.vms[0]).not.toHaveProperty("previousBackup");
  expect(machine.backup?.vms ?? []).toEqual([]);
  expect(rolled).not.toContain("[[backup.vm]]");
});

test("a rollback restores the previous backup place without touching schedule or retention", () => {
  const activated = textOf(
    changeVmDisk(base, "dev", {
      disk: "tank/vms/dev-restored",
      to: "vault/vms-restored",
    }),
  );
  const rescheduled = textOf(
    changeBackupSelection(activated, {
      folders: [],
      vms: [
        {
          name: "dev",
          to: "vault/other",
          schedule: "0 5 * * *",
          keep: 9,
        },
      ],
    }),
  );
  const rolled = textOf(changeVmDisk(rescheduled, "dev", { rollback: true }));
  expect(machineOf(rolled).backup?.vms[0]).toEqual({
    name: "dev",
    to: "vault/vms",
    schedule: "0 5 * * *",
    keep: 9,
  });
});

test("switching a disk requires a selected backup and a fresh sibling disk", () => {
  expect(
    mistakeOf(
      changeVmDisk(withoutBackup, "dev", {
        disk: "tank/vms/dev-restored",
        to: "vault/vms-restored",
      }),
    ),
  ).toContain("has no backup selected");
  expect(
    mistakeOf(
      changeVmDisk(base, "missing", {
        disk: "tank/vms/dev-restored",
        to: "vault/vms-restored",
      }),
    ),
  ).toContain("Git doesn't have the VM missing anymore");
  expect(mistakeOf(changeVmDisk(base, "dev", { rollback: true }))).toContain(
    "no previous disk",
  );

  const withDisk = (disk: string) =>
    mistakeOf(changeVmDisk(base, "dev", { disk, to: "vault/vms-restored" }));
  expect(withDisk("/mnt/tank/vms/dev-restored")).toContain(
    "ZFS volume next to tank/vms/dev",
  );
  expect(withDisk("tank/other/dev-restored")).toContain(
    "next to tank/vms/dev, in tank/vms",
  );
  expect(withDisk("tank/vms/dev")).toContain("is the disk of dev");
  expect(withDisk("tank/vms/../dev-restored")).toContain(
    "ZFS volume next to tank/vms/dev",
  );
  expect(withDisk("tank/vms/dev_restored")).toContain("lowercase letters");
});

test("a new disk cannot collide with another VM, its previous disk, or a copy", () => {
  const otherVm = `${base}
[[vm]]
name = "db"
cpus = 1
memory = "1GiB"
disk = "tank/vms/db"
mac = "02:00:00:12:34:57"
`;
  expect(
    mistakeOf(
      changeVmDisk(otherVm, "dev", {
        disk: "tank/vms/db",
        to: "vault/vms-restored",
      }),
    ),
  ).toContain("used by the VM db");

  const copy = `pools = ["tank", "vault", "other"]

[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = []
bridge = "br0"

[[vm]]
name = "dev"
cpus = 2
memory = "2GiB"
disk = "tank/vms/dev"
mac = "02:00:00:12:34:56"

[[vm]]
name = "db"
cpus = 1
memory = "1GiB"
disk = "other/vms/db"
mac = "02:00:00:12:34:57"

[[backup.vm]]
name = "dev"
to = "vault/vms"
schedule = "0 1 * * *"
keep = 7

[[backup.vm]]
name = "db"
to = "tank/vms"
schedule = "0 1 * * *"
keep = 7
`;
  expect(
    mistakeOf(
      changeVmDisk(copy, "dev", {
        disk: "tank/vms/db",
        to: "vault/vms-restored",
      }),
    ),
  ).toContain("the copy of the VM db");

  const first = textOf(
    changeVmDisk(base, "dev", {
      disk: "tank/vms/dev-restored",
      to: "vault/vms-restored",
    }),
  );
  expect(
    mistakeOf(
      changeVmDisk(first, "dev", {
        disk: "tank/vms/dev",
        to: "vault/vms-restored-2",
      }),
    ),
  ).toContain("was the disk of dev before");
});

test("a new backup place has to be new, safe and in another configured pool", () => {
  const withTo = (to: string) =>
    mistakeOf(
      changeVmDisk(base, "dev", {
        disk: "tank/vms/dev-restored",
        to,
      }),
    );
  expect(withTo("vault/vms")).toContain("already in vault/vms");
  expect(withTo("tank/copies")).toContain("same pool as its disk");
  expect(withTo("missing/vms")).toContain('Add "missing" to pools');
  expect(withTo("vault")).toContain("isn't right");
  expect(withTo("/mnt/vault/vms")).toContain("isn't right");

  const first = textOf(
    changeVmDisk(base, "dev", {
      disk: "tank/vms/dev-restored",
      to: "vault/vms-restored",
    }),
  );
  expect(
    mistakeOf(
      changeVmDisk(first, "dev", {
        disk: "tank/vms/dev-restored-2",
        to: "vault/vms",
      }),
    ),
  ).toContain("was used for the copies of dev before");
});

test("a file that cannot be changed safely is refused", () => {
  expect(mistakeOf(changeVmDisk("cpus = 1", "dev", { rollback: true }))).toBe(
    "machine.toml has a mistake. Correct it in Git first.",
  );
  const unknown = base.replace(
    'pools = ["tank", "vault"] # both pools',
    'pools = ["tank", "vault"]\nextra = 1',
  );
  expect(
    mistakeOf(
      changeVmDisk(unknown, "dev", {
        disk: "tank/vms/dev-restored",
        to: "vault/vms-restored",
      }),
    ),
  ).toBe("machine.toml has a mistake. Correct it in Git first.");
});
