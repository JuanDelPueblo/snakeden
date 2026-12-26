import { expect, test } from "bun:test";
import {
  addVm,
  type Changed,
  changeVm,
  type NewVm,
  removeShare,
  removeVm,
  saveShare,
} from "./change-machine.ts";
import { writersOf } from "./machine.ts";
import { readMachine } from "./machine.ts";

const base = `# My server
pools = ["tank"] # the big one

[network]
address = "192.0.2.10/24" # the router knows it too
gateway = "192.0.2.1"
dns = []
bridge = "br0"

# For the children
[[share]]
name = "Films"
path = "/mnt/tank/films"
users = ["ada"]

[[group]]
name = "family"
gid = 1000

[[user]]
name = "ada"
uid = 1001
groups = ["family"]
`;
const textOf = (changed: Changed) => {
  if ("mistake" in changed) throw new Error(changed.mistake);
  return changed.text;
};
const mistakeOf = (changed: Changed) =>
  "mistake" in changed ? changed.mistake : "none";
const machineOf = (text: string) =>
  readMachine(text, (mistake) => {
    throw new Error(String(mistake));
  });

const dev: NewVm = {
  ...{ name: "dev", cpus: 2, memory: 2048, disk: "fast/vms/dev", size: 32e9 },
  ...{ image: "debian-13", login: "sam" },
  sshKeys: [`ssh-ed25519 ${"A".repeat(68)} sam@laptop`],
  ...{ mac: "02:00:00:12:34:56", autostart: true },
};

test("a VM is added, changed and removed, and the rest stays as it was", () => {
  const added = textOf(addVm(base, dev));
  // Its disk is on a pool that wasn't in the list.
  expect(added).toStartWith(
    base.replace('["tank"]', '["tank", "fast"]').trimEnd(),
  );
  expect(machineOf(added).vms).toEqual([
    { ...dev, sshKeys: dev.sshKeys!, memory: 2048 },
  ]);
  expect(mistakeOf(addVm(added, dev))).toBe("Another VM is named dev.");
  expect(mistakeOf(addVm(added, { ...dev, name: "other" }))).toContain(
    "MAC address",
  );

  const changed = textOf(
    changeVm(added, "dev", { cpus: 2, memory: 1536, size: 64e9 }),
  );
  expect(changed).toBe(
    added.replace('"2GiB"', '"1536MiB"').replace('"32GB"', '"64GB"'),
  );
  const [vm] = machineOf(
    textOf(changeVm(changed, "dev", { autostart: false })),
  ).vms;
  expect(vm?.autostart).toBe(false);
  expect(mistakeOf(changeVm(base, "dev", { cpus: 1 }))).toStartWith(
    "Git doesn't have the VM dev anymore.",
  );
  expect(textOf(removeVm(added, "dev"))).toBe(
    base.replace('["tank"]', '["tank", "fast"]'),
  );
});

test("an ISO goes once the system is installed", () => {
  const { image: _, login: __, sshKeys: ___, ...rest } = dev;
  const text = textOf(addVm(base, { ...rest, iso: "/mnt/tank/linux.iso" }));
  expect(machineOf(text).vms[0]?.iso).toBe("/mnt/tank/linux.iso");
  const without = textOf(changeVm(text, "dev", { withoutIso: true }));
  expect(machineOf(without).vms[0]).not.toHaveProperty("iso");
});

test("a share brings its new people, each with a number that is free", () => {
  const photos = {
    ...{ kind: "smb" as const, name: "Photos", path: "/mnt/tank/photos" },
    ...{ users: ["ada", "sam", "kim"], writers: ["ada", "sam", "kim"] },
  };
  const text = textOf(saveShare(base, photos));
  const { shares, users } = machineOf(text);
  expect(shares[1]).toMatchObject({ name: "Photos", writable: true });
  expect(users.slice(1)).toEqual([
    { name: "sam", uid: 20_000, groups: ["family"] },
    { name: "kim", uid: 20_001, groups: ["family"] },
  ]);
  expect(mistakeOf(saveShare(base, { ...photos, name: "films" }))).not.toBe(
    "none",
  );

  const changed = saveShare(
    base,
    {
      ...{ ...photos, name: "Films", path: "/mnt/tank/films" },
      ...{ users: ["ada"], writers: ["ada"] },
    },
    { name: "Films" },
  );
  expect(textOf(changed)).toBe(
    base.replace('users = ["ada"]\n', 'users = ["ada"]\nwritable = true\n'),
  );
  // The comment above it was about it.
  expect(textOf(removeShare(base, { name: "Films" }))).not.toContain(
    "children",
  );

  const [first] = machineOf(textOf(saveShare("", photos))).groups;
  expect(first).toEqual({ name: "shares", gid: 20_000 });
});

test("each person of a share can write or only read, and the file changes no more than it has to", () => {
  const films = {
    kind: "smb" as const,
    name: "Films",
    path: "/mnt/tank/films",
  };
  const save = (text: string, users: string[], writers: string[]) =>
    textOf(saveShare(text, { ...films, users, writers }, { name: "Films" }));
  const line = (text: string) => /^writable = .*$/m.exec(text)?.[0];
  const people = (text: string) => {
    const [share] = machineOf(text).shares;
    return [share!.users, writersOf(share!)];
  };
  // Nothing in it means that nobody can write.
  expect(save(base, ["ada"], [])).toBe(base);

  const mixed = save(base, ["ada", "sam", "kim"], ["kim", "ada"]);
  expect(line(mixed)).toBe('writable = ["ada", "kim"]');
  const turned = save(mixed, ["ada", "sam", "kim"], ["sam"]);
  expect(line(turned)).toBe('writable = ["sam"]');
  expect(people(turned)).toEqual([["ada", "sam", "kim"], ["sam"]]);
  // Whoever goes also goes from the list.
  const without = save(mixed, ["ada", "sam"], ["ada"]);
  expect(people(without)).toEqual([["ada", "sam"], ["ada"]]);
  expect(line(save(mixed, ["ada", "kim"], ["ada", "kim"]))).toBe(
    'writable = ["ada", "kim"]',
  );
  expect(line(save(mixed, ["ada", "sam"], ["ada", "sam"]))).toBe(
    "writable = true",
  );
  expect(line(save(mixed, ["ada", "sam"], []))).toBe("writable = false");

  // Somebody new doesn't get more than was chosen, whichever way the file says it.
  const all = save(base, ["ada"], ["ada"]);
  expect(line(all)).toBe("writable = true");
  expect(people(save(all, ["ada", "sam"], ["ada"]))[1]).toEqual(["ada"]);
  const listed = all.replace("writable = true", 'writable = ["ada"]');
  expect(save(listed, ["ada"], ["ada"])).toBe(listed);
  expect(people(save(listed, ["ada", "sam"], ["ada", "sam"]))[1]).toEqual([
    "ada",
    "sam",
  ]);
});

test("a disk keeps its size in GiB until somebody wants a larger one", () => {
  const old = textOf(addVm(base, dev)).replace('"32GB"', '"32GiB"');
  const size = 32 * 2 ** 30;
  expect(machineOf(old).vms[0]?.size).toBe(size);
  expect(textOf(changeVm(old, "dev", { size, cpus: 2 }))).toBe(old);
  expect(textOf(changeVm(old, "dev", { size: 40e9 }))).toBe(
    old.replace("32GiB", "40GB"),
  );
  // Never less than what was asked for.
  expect(textOf(changeVm(old, "dev", { size: 64 * 2 ** 30 }))).toContain(
    'size = "69GB"',
  );
});

test("a folder for NFS is told apart by its client", () => {
  const nfs = {
    ...{ kind: "nfs" as const, path: "/mnt/tank/films", user: "ada" },
    ...{ clients: ["192.0.2.20"], isWritable: true },
  };
  const both = textOf(
    saveShare(textOf(saveShare(base, nfs)), {
      ...nfs,
      clients: ["192.0.2.21"],
    }),
  );
  const next = textOf(
    saveShare(both, { ...nfs, isWritable: false }, { ...nfs }),
  );
  expect(machineOf(next).exports).toEqual([
    {
      ...{ path: "/mnt/tank/films", client: "192.0.2.20", user: "ada" },
      isReadOnly: true,
    },
    { path: "/mnt/tank/films", client: "192.0.2.21", user: "ada" },
  ]);
  const left = textOf(removeShare(next, { ...nfs }));
  expect(machineOf(left).exports).toHaveLength(1);
});

test("several computers can have the same folder over NFS", () => {
  const nfs = {
    ...{ kind: "nfs" as const, path: "/mnt/tank/films", user: "ada" },
    ...{ clients: ["192.0.2.20"], isWritable: true },
  };
  const line = (text: string) => /^client = .*$/m.exec(text)?.[0];
  const one = textOf(saveShare(base, nfs));
  expect(line(one)).toBe('client = "192.0.2.20"');
  const clients = ["192.0.2.20", "100.64.0.7", "198.51.100.0/24"];
  const several = textOf(saveShare(one, { ...nfs, clients }, nfs));
  expect(line(several)).toBe(
    'client = ["192.0.2.20", "100.64.0.7", "198.51.100.0/24"]',
  );
  expect(machineOf(several).exports).toHaveLength(1);
  // The same folder is there over SMB too.
  expect(machineOf(several).shares[0]?.path).toBe("/mnt/tank/films");
  const read = textOf(
    saveShare(
      several,
      { ...nfs, clients, isWritable: false },
      { ...nfs, clients },
    ),
  );
  expect(read).toBe(several.trimEnd() + "\nwritable = false\n");
  // Somebody has written a line for each, and why.
  const rows = one.replace(
    '"192.0.2.20"',
    '[\n  "192.0.2.20", # The desktop\n  "192.0.2.21", # The laptop\n]',
  );
  const both = { ...nfs, clients: ["192.0.2.20", "192.0.2.21"] };
  const more = ["192.0.2.30", "192.0.2.21"];
  expect(textOf(saveShare(rows, { ...nfs, clients: more }, both))).toBe(
    rows.replace(
      '  "192.0.2.20", # The desktop\n  "192.0.2.21", # The laptop\n',
      '  "192.0.2.21", # The laptop\n  "192.0.2.30",\n',
    ),
  );
  const listed = one.replace('"192.0.2.20"', '["192.0.2.20"]');
  expect(textOf(saveShare(listed, nfs, nfs))).toBe(listed);
  expect(machineOf(textOf(removeShare(listed, nfs))).exports).toEqual([]);
  expect(
    mistakeOf(saveShare(several, { ...nfs, clients: ["100.64.0.7"] })),
  ).toBe("This folder is shared with 100.64.0.7 already.");
  // NFS refuses a folder that names one network twice, however it's written.
  for (const twice of [
    ["192.0.2.10/24", "192.0.2.20/24"],
    ["2001:db8:0::7", "2001:db8::7"],
  ]) {
    expect(mistakeOf(saveShare(base, { ...nfs, clients: twice }))).toBe(
      `The folder /mnt/tank/films is shared with ${twice.join(" and ")}, which are the same. Remove one.`,
    );
  }
  const other = { ...nfs, clients: ["198.51.100.9/24"], isWritable: false };
  expect(mistakeOf(saveShare(several, other))).toBe(
    "This folder is shared with 198.51.100.0/24 already.",
  );
});

test("a number that owns files already isn't given to a new person", () => {
  const share = {
    ...{ kind: "smb" as const, name: "Photos", path: "/mnt/tank/photos" },
    ...{ users: ["sam"], writers: ["sam"] },
  };
  const text = textOf(saveShare("", share, undefined, [20_000, 20_002]));
  expect(machineOf(text).users[0]?.uid).toBe(20_001);
});

test("a folder is shared only once with the same address", () => {
  const nfs = {
    ...{ kind: "nfs" as const, path: "/mnt/tank/films", user: "ada" },
    ...{ clients: ["192.0.2.20"], isWritable: true },
  };
  const one = textOf(saveShare(base, nfs));
  const twice = "This folder is shared with 192.0.2.20 already.";
  expect(mistakeOf(saveShare(one, { ...nfs, isWritable: false }))).toBe(twice);
  const other = { ...nfs, clients: ["192.0.2.21"] };
  const both = textOf(saveShare(one, other));
  expect(mistakeOf(saveShare(both, nfs, other))).toBe(twice);
  expect(mistakeOf(saveShare(both, nfs, nfs))).toBe("none");
});

test("a comment about all shares stays when the first one goes", () => {
  const second = `${base}
[[share]]
name = "Photos"
path = "/mnt/tank/photos"
users = ["ada"]
`;
  const text = textOf(removeShare(second, { name: "Films" }));
  expect(text).toContain("# For the children\n");
  expect(machineOf(text).shares.map(({ name }) => name)).toEqual(["Photos"]);
});

test("a VM that is still copied to another pool says what to do", () => {
  const copied = `${textOf(addVm(base.replace('["tank"]', '["tank", "vault"]'), dev))}
[[backup.vm]]
name = "dev"
to = "vault/vms"
schedule = "0 1 * * *"
`;
  expect(mistakeOf(removeVm(copied, "dev"))).toStartWith(
    "The disk of dev is still copied to vault/vms. Deselect the VM in Backups first.",
  );
  expect(mistakeOf(addVm(base, { ...dev, name: "42" }))).toContain(
    "Add a letter.",
  );
});

test("what can't be changed safely stays", () => {
  expect(mistakeOf(removeVm("cpus = 1", "dev"))).toBe(
    "machine.toml has a mistake. Correct it in Git first.",
  );
  const { name, users, path } = { ...machineOf(base).shares[0]! };
  const inline = base.replace(
    /# For the children\n(.+\n){4}/,
    `[share]\nx = 1\n`,
  );
  expect(inline).toContain("x = 1");
  const share = { kind: "smb" as const, name, users, path, writers: users };
  expect(mistakeOf(saveShare(inline, share))).not.toBe("none");
  // The machine wouldn't take it.
  const noBridge = base.replace('bridge = "br0"\n', "");
  expect(mistakeOf(addVm(noBridge, dev))).toContain("bridge");
});
