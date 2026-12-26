import { expect, test } from "bun:test";
import {
  type BackupSelection,
  changeBackupSelection,
} from "./change-backup.ts";
import type { Changed } from "./change-machine.ts";
import { readMachine } from "./machine.ts";

const base = `# My server
pools = ["tank", "vault"] # both pools

[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = ["192.0.2.1"]
bridge = "br0"

[[vm]]
name = "dev"
cpus = 2
memory = "2GiB"
disk = "tank/vms/dev"
mac = "02:00:00:12:34:56"

# Where backups go
[[backup.target]]
name = "Vault"
kind = "folder"
path = "/mnt/vault/backups/home"
schedule = "0 2 * * *"

[[backup.target]]
name = "Other"
kind = "rest"
path = "https://backup.example.com/home/"
schedule = "0 4 * * *"

# The photos
[[backup.folder]]
path = "/mnt/tank/photos"
to = ["Vault"]

# The dev machine
[[backup.vm]]
name = "dev"
to = "vault/vms"
schedule = "30 3 * * *"
keep = 4
`;

const textOf = (changed: Changed) => {
  if ("mistake" in changed) throw new Error(changed.mistake);
  return changed.text;
};
const mistakeOf = (changed: Changed) =>
  "mistake" in changed ? changed.mistake : "none";
const selectionOf = (text: string): BackupSelection => {
  const backup = readMachine(text, (problem) => {
    throw new Error(String(problem));
  }).backup;
  return structuredClone({
    folders: backup?.folders ?? [],
    vms: backup?.vms ?? [],
  });
};
const withoutEntries = `${base.slice(0, base.indexOf("# The photos")).trimEnd()}\n`;

test("an unchanged selection leaves machine.toml exactly as it was", () => {
  const selection = selectionOf(base);
  expect(textOf(changeBackupSelection(base, selection))).toBe(base);

  const defaultKeep = base.replace("\nkeep = 4", "");
  const withDefault = selectionOf(defaultKeep);
  expect(withDefault.vms[0]?.keep).toBe(7);
  expect(textOf(changeBackupSelection(defaultKeep, withDefault))).toBe(
    defaultKeep,
  );
});

test("folders and VMs are added next to their own kind, with nothing else moved", () => {
  const selection: BackupSelection = {
    folders: [
      { path: "/mnt/tank/photos", to: ["Vault"] },
      { path: "/mnt/tank/docs", to: ["Vault", "Other"] },
    ],
    vms: [{ name: "dev", to: "vault/vms", schedule: "30 3 * * *", keep: 4 }],
  };
  const next = textOf(changeBackupSelection(withoutEntries, selection));
  expect(next).toStartWith(withoutEntries);
  expect(next).toContain(
    '# Where backups go\n[[backup.target]]\nname = "Vault"\nkind = "folder"\n',
  );
  expect(selectionOf(next)).toEqual(selection);

  const more = textOf(
    changeBackupSelection(base, {
      ...selectionOf(base),
      folders: [
        ...selectionOf(base).folders,
        { path: "/mnt/tank/docs", to: ["Vault"] },
      ],
    }),
  );
  expect(more).toContain("# The dev machine\n[[backup.vm]]");
  expect(more).toContain(
    '[[backup.folder]]\npath = "/mnt/tank/docs"\nto = ["Vault"]',
  );
});

test("only changed folder and VM settings are rewritten, with their comments", () => {
  const changed = textOf(
    changeBackupSelection(base, {
      folders: [{ path: "/mnt/tank/photos", to: ["Vault", "Other"] }],
      vms: [
        {
          name: "dev",
          to: "vault/copies",
          schedule: "0 4 * * *",
          keep: 9,
        },
      ],
    }),
  );
  expect(changed).toBe(
    base
      .replace('to = ["Vault"]', 'to = ["Vault", "Other"]')
      .replace('to = "vault/vms"', 'to = "vault/copies"')
      .replace('schedule = "30 3 * * *"', 'schedule = "0 4 * * *"')
      .replace("keep = 4", "keep = 9"),
  );

  const commented = base.replace(
    'to = ["Vault"]',
    'to = [ # where\n  "Vault", # offsite\n  "Other",\n]',
  );
  const kept = textOf(
    changeBackupSelection(commented, {
      ...selectionOf(commented),
      folders: [{ path: "/mnt/tank/photos", to: ["Vault"] }],
    }),
  );
  expect(kept).toContain('  "Vault", # offsite\n');
  expect(selectionOf(kept).folders).toEqual([
    { path: "/mnt/tank/photos", to: ["Vault"] },
  ]);

  const defaultKeep = base.replace("\nkeep = 4", "");
  const rescheduled = textOf(
    changeBackupSelection(defaultKeep, {
      ...selectionOf(defaultKeep),
      vms: [
        {
          name: "dev",
          to: "vault/vms",
          schedule: "0 4 * * *",
          keep: 7,
        },
      ],
    }),
  );
  expect(rescheduled).toBe(
    defaultKeep.replace('schedule = "30 3 * * *"', 'schedule = "0 4 * * *"'),
  );
});

test("entries that are not selected are removed, and targets stay", () => {
  const onlyFolder = textOf(
    changeBackupSelection(base, {
      folders: selectionOf(base).folders,
      vms: [],
    }),
  );
  expect(onlyFolder).not.toContain("[[backup.vm]]");
  expect(onlyFolder).not.toContain("# The dev machine");
  expect(onlyFolder).toContain("# The photos");
  expect(selectionOf(onlyFolder)).toEqual({
    folders: [{ path: "/mnt/tank/photos", to: ["Vault"] }],
    vms: [],
  });

  const empty = textOf(changeBackupSelection(base, { folders: [], vms: [] }));
  expect(empty).not.toContain("[[backup.folder]]");
  expect(empty).not.toContain("[[backup.vm]]");
  expect(empty).toContain("# Where backups go");
  expect(empty).toContain(
    '[[backup.target]]\nname = "Vault"\nkind = "folder"\npath = "/mnt/vault/backups/home"\nschedule = "0 2 * * *"',
  );
  expect(selectionOf(empty)).toEqual({ folders: [], vms: [] });
  expect(readMachine(empty, () => {}).backup?.targets).toHaveLength(2);

  const singleFolder = base.replace(
    /# The photos\n\[\[backup\.folder\]\]\n[\s\S]*?# The dev machine/,
    "# The dev machine",
  );
  const removed = textOf(
    changeBackupSelection(singleFolder, {
      folders: [],
      vms: selectionOf(singleFolder).vms,
    }),
  );
  expect(removed).not.toContain("[[backup.folder]]");
  expect(removed).not.toContain("# The photos");
  expect(removed).toContain("# The dev machine");

  const twoFolders = base.replace(
    '# The photos\n[[backup.folder]]\npath = "/mnt/tank/photos"\nto = ["Vault"]\n',
    '# Photos and docs\n[[backup.folder]]\npath = "/mnt/tank/photos"\nto = ["Vault"]\n\n[[backup.folder]]\npath = "/mnt/tank/docs"\nto = ["Vault"]\n',
  );
  const oneLeft = textOf(
    changeBackupSelection(twoFolders, {
      folders: [{ path: "/mnt/tank/docs", to: ["Vault"] }],
      vms: selectionOf(twoFolders).vms,
    }),
  );
  expect(oneLeft).toContain("# Photos and docs");
  expect(oneLeft).not.toContain("/mnt/tank/photos");
  const noneLeft = textOf(
    changeBackupSelection(twoFolders, {
      folders: [],
      vms: selectionOf(twoFolders).vms,
    }),
  );
  expect(noneLeft).not.toContain("# Photos and docs");
  expect(noneLeft).not.toContain("[[backup.folder]]");
});

test("nested backup entries change around an explicit section and unrelated settings", () => {
  const normal = `# My server
pools = ["tank", "vault"] # both pools

# All backups
[backup] # kept

# Where the backups go
[[backup.target]]
"name" = "Vault"
kind = "folder"
path = "/mnt/vault/backups/home"
schedule = "0 2 * * *"

[backup.target.keep]
daily = 3
weekly = 0
monthly = 0

[[backup.target]]
name = "Other"
kind = "rest"
path = "https://backup.example.com/home/"
schedule = "0 4 * * *"

# The photos
[[backup.folder]]
"path" = "/mnt/tank/photos"
'to' = ["Vault"]

# The dev machine
[[backup.vm]]
name = "dev"
to = "vault/vms"
schedule = "30 3 * * *"
keep = 4

# The network
[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = ["192.0.2.1"]
bridge = "br0"

[[vm]]
name = "dev"
cpus = 2
memory = "2GiB"
disk = "tank/vms/dev"
mac = "02:00:00:12:34:56"

[ups]
shutdown_after = 300
`;
  const selection: BackupSelection = {
    folders: [
      { path: "/mnt/tank/photos", to: ["Vault", "Other"] },
      { path: "/mnt/tank/docs", to: ["Vault"] },
    ],
    vms: [{ name: "dev", to: "vault/copies", schedule: "0 4 * * *", keep: 9 }],
  };
  expect(textOf(changeBackupSelection(normal, selectionOf(normal)))).toBe(
    normal,
  );
  const next = textOf(changeBackupSelection(normal, selection));
  expect(next).toContain(
    '# All backups\n[backup] # kept\n\n# Where the backups go\n[[backup.target]]\n"name" = "Vault"',
  );
  expect(next).toContain(
    '[backup.target.keep]\ndaily = 3\nweekly = 0\nmonthly = 0\n\n[[backup.target]]\nname = "Other"',
  );
  expect(next).toContain(
    '# The photos\n[[backup.folder]]\n"path" = "/mnt/tank/photos"\n\'to\' = ["Vault", "Other"]',
  );
  expect(next).toContain(
    '[[backup.folder]]\npath = "/mnt/tank/docs"\nto = ["Vault"]\n\n# The dev machine',
  );
  expect(next).toContain(
    '# The dev machine\n[[backup.vm]]\nname = "dev"\nto = "vault/copies"\nschedule = "0 4 * * *"\nkeep = 9',
  );
  expect(next).toContain('# The network\n[network]\naddress = "192.0.2.10/24"');
  expect(next).toContain('[[vm]]\nname = "dev"');
  expect(next).toContain("[ups]\nshutdown_after = 300\n");
  expect(selectionOf(next)).toEqual(selection);

  const beforeData = Bun.TOML.parse(normal) as Record<string, unknown>;
  const afterData = Bun.TOML.parse(next) as Record<string, unknown>;
  for (const key of Object.keys(beforeData)) {
    if (key === "backup") continue;
    expect(afterData[key]).toEqual(beforeData[key]);
  }
  const beforeBackup = beforeData.backup as Record<string, unknown>;
  const afterBackup = afterData.backup as Record<string, unknown>;
  expect(afterBackup.target).toEqual(beforeBackup.target);

  const cleared = textOf(changeBackupSelection(next, { folders: [], vms: [] }));
  expect(cleared).toContain("# All backups\n[backup] # kept\n");
  expect(cleared).toContain("[backup.target.keep]\ndaily = 3");
  expect(cleared).toContain(
    '# The network\n[network]\naddress = "192.0.2.10/24"',
  );
  expect(cleared).not.toContain("[[backup.folder]]");
  expect(cleared).not.toContain("[[backup.vm]]");
  expect(selectionOf(cleared)).toEqual({ folders: [], vms: [] });
});

test("no backup entries leaves absent or empty explicit backup tables as they are", () => {
  const settings = `pools = ["tank", "vault"]

[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = ["192.0.2.1"]
bridge = "br0"
`;
  expect(
    textOf(changeBackupSelection(settings, { folders: [], vms: [] })),
  ).toBe(settings);
  const explicit = `${settings}
# No entries yet
[backup]
`;
  expect(
    textOf(changeBackupSelection(explicit, { folders: [], vms: [] })),
  ).toBe(explicit);
  expect(selectionOf(explicit)).toEqual({ folders: [], vms: [] });
});

test("a selection that machine.toml cannot keep is refused with the reason", () => {
  const selection = selectionOf(base);
  const withFolder = (folder: BackupSelection["folders"][number]) =>
    changeBackupSelection(base, {
      ...selection,
      folders: [...selection.folders, folder],
    });
  expect(mistakeOf(withFolder({ path: "/srv/docs", to: ["Vault"] }))).toContain(
    "below /mnt",
  );
  expect(
    mistakeOf(withFolder({ path: "/mnt/media/docs", to: ["Vault"] })),
  ).toContain('Add "media" to pools');
  expect(
    mistakeOf(withFolder({ path: "/mnt/vault/docs", to: ["Missing"] })),
  ).toContain('goes to "Missing"');
  expect(mistakeOf(withFolder({ path: "/mnt/vault/docs", to: [] }))).toContain(
    '"to" is empty',
  );
  expect(
    mistakeOf(withFolder({ path: "/mnt/vault/docs", to: ["Vault", "Vault"] })),
  ).toContain('"Vault" is in to twice');
  expect(
    mistakeOf(withFolder({ path: "/mnt/tank/photos", to: ["Vault"] })),
  ).toContain('backs up "/mnt/tank/photos" twice');
  expect(
    mistakeOf(
      changeBackupSelection(base, {
        ...selection,
        vms: [
          ...selection.vms,
          {
            name: "other",
            to: "vault/vms",
            schedule: "0 1 * * *",
            keep: 3,
          },
        ],
      }),
    ),
  ).toContain("has no [[vm]]");
  expect(
    mistakeOf(
      changeBackupSelection(base, {
        ...selection,
        vms: [{ name: "dev", to: "vault/vms", schedule: "never", keep: 4 }],
      }),
    ),
  ).toContain("Write five fields");
  expect(
    mistakeOf(
      changeBackupSelection(base, {
        ...selection,
        vms: [
          { name: "dev", to: "vault/vms", schedule: "30 3 * * *", keep: 0 },
        ],
      }),
    ),
  ).toContain("Use a number above 0");
  expect(
    mistakeOf(
      changeBackupSelection(base, {
        ...selection,
        vms: [
          ...selection.vms,
          {
            name: "dev",
            to: "vault/vms",
            schedule: "0 1 * * *",
            keep: 3,
          },
        ],
      }),
    ),
  ).toContain('backs up the VM "dev" twice');
});

test("files that cannot be changed safely are refused instead of ignored", () => {
  const selection = selectionOf(base);
  expect(mistakeOf(changeBackupSelection("cpus = 1", selection))).toBe(
    "machine.toml has a mistake. Correct it in Git first.",
  );
  const unknown = base.replace(
    'pools = ["tank", "vault"] # both pools',
    'pools = ["tank", "vault"]\nextra = 1',
  );
  expect(mistakeOf(changeBackupSelection(unknown, selection))).toBe(
    "machine.toml has a mistake. Correct it in Git first.",
  );

  const inline = `pools = ["tank", "vault"]
backup.folder = [{ path = "/mnt/tank/photos", to = ["Vault"] }]

[[backup.target]]
name = "Vault"
kind = "folder"
path = "/mnt/vault/backups/home"
schedule = "0 2 * * *"
`;
  expect(selectionOf(inline).folders).toHaveLength(1);
  expect(
    mistakeOf(changeBackupSelection(inline, { folders: [], vms: [] })),
  ).toBe(
    "machine.toml is written in a way that SnakeDen can't change safely. Change it in Git yourself.",
  );
});
