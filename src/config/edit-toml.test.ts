import { expect, test } from "bun:test";
import { addTable, addToList, changeTable, removeTable } from "./edit-toml.ts";

const file = `# The machine in the cellar
pools = ["tank"] # Only one

[network]
address = "192.0.2.10/24"

# For everybody
[[share]]
name = "Media"     # as on the TV
path = '/mnt/tank/media'
users = [
  "sam", # me
  "ada",
]

# Only for me
[[share]]
name = "Scans"
path = "/mnt/tank/scans"
users = ["sam"]
writable = true
# until the new scanner is here

[[vm]]
name = "dev"
cpus = 4
`;
const media = { key: "share", by: { name: "Media" } };
const scans = { key: "share", by: { name: "Scans" } };

test("a new table goes next to its like, and nothing else moves", () => {
  const added = addTable(file, "share", { name: "Films", users: ["ada"] })!;
  expect(added).toBe(
    file.replace(
      "# until the new scanner is here\n",
      '# until the new scanner is here\n\n[[share]]\nname = "Films"\nusers = ["ada"]\n',
    ),
  );
  expect(addTable(file, "user", { name: "sam", uid: 1000 })).toBe(
    `${file}\n[[user]]\nname = "sam"\nuid = 1000\n`,
  );
  expect(addTable("", "vm", { name: "a", autostart: false })).toBe(
    '[[vm]]\nname = "a"\nautostart = false\n',
  );
  // A comment alone is a file too.
  expect(addTable("# Hi\n\n", "vm", { name: "a" })).toBe(
    '# Hi\n\n[[vm]]\nname = "a"\n',
  );
});

test("only the values that differ change, with their comments and spelling", () => {
  expect(
    changeTable(file, media, { name: "Films", path: "/mnt/tank/media" }),
  ).toBe(file.replace('"Media"     # as', '"Films"     # as'));
  // A list over several lines loses only the line of the one who goes.
  expect(changeTable(file, media, { users: ["ada"] })).toContain(
    'users = [\n  "ada",\n]\n',
  );
  expect(changeTable(file, media, { users: ["sam", "ada"] })).toBe(file);
  expect(
    changeTable(file, scans, { writable: undefined, clients: ["a"] }),
  ).toBe(file.replace("writable = true\n", 'clients = ["a"]\n'));
  expect(changeTable(file, { key: "vm", by: { name: "dev" } }, { cpus: 8 })) //
    .toBe(file.replace("cpus = 4", "cpus = 8"));
});

test("a table goes with the comment above it, and leaves no gap", () => {
  const without = removeTable(file, scans)!;
  expect(without).toBe(
    file.replace(/# Only for me[\s\S]*scanner is here\n\n/, ""),
  );
  expect(removeTable(file, { key: "vm", by: { name: "dev" } })).toBe(
    file.replace(/\n\[\[vm\]\][\s\S]*$/, ""),
  );
  expect(removeTable('[[vm]]\nname = "a"\n', { key: "vm", by: { name: "a" } })) //
    .toBe("");
  // The heading of the next table stays with that one.
  const next = '[[vm]]\nname = "a"\n# About b\n[[vm]]\nname = "b"\n';
  expect(removeTable(next, { key: "vm", by: { name: "a" } })).toBe(
    '# About b\n[[vm]]\nname = "b"\n',
  );
  const inner = '[[vm]]\nname = "a"\n[vm.x]\ny = 1\n\n[ups]\nz = 1\n';
  expect(removeTable(inner, { key: "vm", by: { name: "a" } })).toBe(
    "[ups]\nz = 1\n",
  );
});

test("a list at the top gets one more", () => {
  expect(addToList(file, "pools", "fast")).toBe(
    file.replace('["tank"] # Only', '["tank", "fast"] # Only'),
  );
  expect(addToList(file, "pools", "tank")).toBe(file);
  expect(addToList("[ups]\na = 1\n", "pools", "tank")).toBe(
    'pools = ["tank"]\n\n[ups]\na = 1\n',
  );
  expect(addToList("", "pools", "tank")).toBe('pools = ["tank"]\n');
  expect(addToList("pools = []\n", "pools", "a")).toBe('pools = ["a"]\n');
  expect(addToList('pools = [\n  "a"\n]\n', "pools", "b")).toBe(
    'pools = [\n  "a",\n  "b",\n]\n',
  );
  expect(addToList('pools = [\n  "a", # One\n]\n', "pools", "b")).toBe(
    'pools = [\n  "a", # One\n  "b",\n]\n',
  );
  expect(addToList("x = 1\n\n# T\n[ups]\na = 1\n", "pools", "b")).toBe(
    'x = 1\npools = ["b"]\n\n# T\n[ups]\na = 1\n',
  );
});

test("Windows' line ends stay", () => {
  const windows = file.replaceAll("\n", "\r\n");
  expect(changeTable(windows, scans, { writable: false })).toBe(
    windows.replace("writable = true", "writable = false"),
  );
  expect(changeTable(`${windows}\n`, scans, { writable: false })) //
    .toBeUndefined();
});

test("a value with quotes and odd characters comes back as it was", () => {
  for (const name of ['a "b" \\ c', "tab\there", "ü 雪 🐍", "\u007f\u0001"]) {
    const added = addTable(file, "share", { name })!;
    const { share } = Bun.TOML.parse(added) as { share: { name: string }[] };
    expect(share.at(-1)!.name).toBe(name);
  }
});

test("keys in quotes are keys like all others", () => {
  // Names of files have a dot, so nobody can write them without.
  const secrets = `[secret_files]\n# Only for the app\n"push.json" = "1000:1000"\n'a b' = "1:1"\n`;
  const added = addTable(secrets, "job", { name: "Tidy up" });
  expect(added).toBe(`${secrets}\n[[job]]\nname = "Tidy up"\n`);
  const quoted = '[[share]]\n"name" = "Media" # as before\n';
  const changed = changeTable(quoted, media, { name: "Films" });
  expect(changed).toBe('[[share]]\n"name" = "Films" # as before\n');
  expect(removeTable(quoted, media)).toBe("");
});

test.each([
  ["tables in one line", 'share = [{ name = "Media" }]\n'],
  ["a key that needs a backslash", '[[share]]\nname = "Media"\n"a\\tb" = 1\n'],
  ["a key with a dot", '[[share]]\nname = "Media"\na.b = 1\n'],
  [
    "a text over several lines",
    '[[share]]\nname = "Media"\na = """\n[[x]]\n"""\n',
  ],
  [
    "two with one name",
    '[[share]]\nname = "Media"\n[[share]]\nname = "Media"\n',
  ],
  ["a mistake", '[[share]]\nname = "Media"\nname = "x"\n'],
  ["nothing like it", "[[vm]]\nname = 1\n"],
])("a file with %s isn't touched", (_, text) => {
  expect(changeTable(text, media, { name: "Films" })).toBeUndefined();
  expect(removeTable(text, media)).toBeUndefined();
});

test("a list with a line for each entry keeps the comments of those that stay", () => {
  const list = (rows: string) =>
    `[[export]]\npath = "/a"\nclient = [ # Who\n${rows}]\nuser = "sam"\n`;
  const text = list(
    '  "192.0.2.20", # The laptop\n  # Upstairs\n  "192.0.2.21", # The desktop\n  "192.0.2.22" # The box\n',
  );
  const change = (client: string[]) =>
    changeTable(text, { key: "export", by: { path: "/a" } }, { client });
  expect(change(["192.0.2.20", "192.0.2.22", "192.0.2.30"])).toBe(
    list(
      '  "192.0.2.20", # The laptop\n  # Upstairs\n  "192.0.2.22", # The box\n  "192.0.2.30",\n',
    ),
  );
  expect(change(["192.0.2.21"])).toBe(
    list('  # Upstairs\n  "192.0.2.21", # The desktop\n'),
  );
  expect(change(["192.0.2.30"])).toBe(list('  # Upstairs\n  "192.0.2.30",\n'));
  // In another order, the whole list is written anew.
  expect(change(["192.0.2.22", "192.0.2.20"])).toContain(
    'client = ["192.0.2.22", "192.0.2.20"]\n',
  );
});

test("tables below another are changed and removed without their neighbours", () => {
  const nested = `pools = ["tank", "vault"]

# Backups
[backup]

[[backup.target]]
name = "Vault"
kind = "folder"
path = "/mnt/vault/backups"
schedule = "0 2 * * *"

# The photos
[[backup.folder]]
"path" = "/mnt/tank/photos"
'to' = ["Vault"]
[backup.folder.meta]
note = "photo"

[[backup.folders]]
path = "/mnt/tank/other"
to = ["Vault"]

# The dev machine
[[backup.vm]]
name = "dev"
to = "vault/vms"
schedule = "30 3 * * *"
keep = 4

# Unrelated
[network]
address = "192.0.2.10/24"
`;
  const folder = {
    key: "backup.folder",
    by: { path: "/mnt/tank/photos" },
  };
  expect(changeTable(nested, folder, { to: ["Vault", "Other"] })).toBe(
    nested.replace(`'to' = ["Vault"]`, `'to' = ["Vault", "Other"]`),
  );
  expect(
    changeTable(nested, { key: "backup.vm", by: { name: "dev" } }, { keep: 9 }),
  ) //
    .toBe(nested.replace("keep = 4", "keep = 9"));

  const withoutFolder = removeTable(nested, folder)!;
  expect(withoutFolder).not.toContain("backup.folder]]");
  expect(withoutFolder).not.toContain("/mnt/tank/photos");
  expect(withoutFolder).not.toContain('note = "photo"');
  expect(withoutFolder).not.toContain("# The photos");
  expect(withoutFolder).toContain("[backup]\n");
  expect(withoutFolder).toContain('[[backup.target]]\nname = "Vault"');
  expect(withoutFolder).toContain(
    '[[backup.folders]]\npath = "/mnt/tank/other"',
  );
  expect(withoutFolder).toContain(
    '# The dev machine\n[[backup.vm]]\nname = "dev"',
  );
  expect(withoutFolder).toContain(
    '# Unrelated\n[network]\naddress = "192.0.2.10/24"',
  );

  const added = addTable(nested, "backup.folder", {
    path: "/mnt/tank/docs",
    to: ["Vault"],
  })!;
  expect(added).toContain(
    '[[backup.folder]]\npath = "/mnt/tank/docs"\nto = ["Vault"]\n\n[[backup.folders]]',
  );
  expect(added).toContain(
    '[[backup.folder]]\n"path" = "/mnt/tank/photos"\n\'to\' = ["Vault"]\n[backup.folder.meta]\nnote = "photo"',
  );
});

test("an explicit empty parent stays, and a last implicit one goes", () => {
  const explicit = `pools = ["tank"]

# No entries yet
[backup]

[network]
address = "192.0.2.10/24"
`;
  const added = addTable(explicit, "backup.folder", {
    path: "/mnt/tank/photos",
    to: ["Vault"],
  })!;
  expect(added).toBe(
    `${explicit}\n[[backup.folder]]\npath = "/mnt/tank/photos"\nto = ["Vault"]\n`,
  );
  expect(
    removeTable(added, {
      key: "backup.folder",
      by: { path: "/mnt/tank/photos" },
    }),
  ).toBe(explicit);

  const implicit = `pools = ["tank"]

[[backup.folder]]
path = "/mnt/tank/photos"
to = ["Vault"]
`;
  const removed = removeTable(implicit, {
    key: "backup.folder",
    by: { path: "/mnt/tank/photos" },
  })!;
  expect(removed).toBe('pools = ["tank"]\n');
  expect(addTable("", "backup.folder", { path: "/mnt/tank/photos" })).toBe(
    '[[backup.folder]]\npath = "/mnt/tank/photos"\n',
  );
});

test("quoted sections that are named like nested ones are not changed", () => {
  const quoted = `[[backup.folder]]
path = "/mnt/tank/photos"
to = ["Vault"]

["backup.folder"]
path = "/mnt/tank/other"
to = ["Other"]
`;
  const folder = {
    key: "backup.folder",
    by: { path: "/mnt/tank/photos" },
  };
  expect(changeTable(quoted, folder, { to: ["Other"] })).toBeUndefined();
  expect(removeTable(quoted, folder)).toBeUndefined();
  expect(addTable(quoted, "backup.folder", { path: "/mnt/tank/docs" })) //
    .toBeUndefined();
  const quotedPart = `[[backup."folder"]]
path = "/mnt/tank/photos"
to = ["Vault"]
`;
  expect(changeTable(quotedPart, folder, { to: ["Other"] })).toBeUndefined();
});
