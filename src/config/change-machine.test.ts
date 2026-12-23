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
  ...{ name: "dev", cpus: 2, memory: 2048, disk: "fast/vms/dev", size: 32 },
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
  expect(mistakeOf(addVm(added, dev))).toBe("There already is a VM named dev.");
  expect(mistakeOf(addVm(added, { ...dev, name: "other" }))).toContain(
    "MAC address",
  );

  const changed = textOf(
    changeVm(added, "dev", { cpus: 2, memory: 1536, size: 64 }),
  );
  expect(changed).toBe(
    added.replace('"2GiB"', '"1536MiB"').replace('"32GiB"', '"64GiB"'),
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
    ...{ users: ["ada", "sam", "kim"], isWritable: true },
  };
  const text = textOf(saveShare(base, photos));
  const { shares, users } = machineOf(text);
  expect(shares[1]).toMatchObject({ name: "Photos", isWritable: true });
  expect(users.slice(1)).toEqual([
    { name: "sam", uid: 20_000, groups: ["family"] },
    { name: "kim", uid: 20_001, groups: ["family"] },
  ]);
  expect(mistakeOf(saveShare(base, { ...photos, name: "films" }))).not.toBe(
    "none",
  );

  const changed = saveShare(
    base,
    { ...photos, name: "Films", path: "/mnt/tank/films", users: ["ada"] },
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

test("a folder for NFS is told apart by its client", () => {
  const nfs = {
    ...{ kind: "nfs" as const, path: "/mnt/tank/films", user: "ada" },
    ...{ client: "192.0.2.20", isWritable: true },
  };
  const both = textOf(
    saveShare(textOf(saveShare(base, nfs)), { ...nfs, client: "192.0.2.21" }),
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

test("a number that owns files already isn't given to a new person", () => {
  const share = {
    ...{ kind: "smb" as const, name: "Photos", path: "/mnt/tank/photos" },
    ...{ users: ["sam"], isWritable: true },
  };
  const text = textOf(saveShare("", share, undefined, [20_000, 20_002]));
  expect(machineOf(text).users[0]?.uid).toBe(20_001);
});

test("a folder is shared only once with the same address", () => {
  const nfs = {
    ...{ kind: "nfs" as const, path: "/mnt/tank/films", user: "ada" },
    ...{ client: "192.0.2.20", isWritable: true },
  };
  const one = textOf(saveShare(base, nfs));
  const twice = "This folder is shared with this address already.";
  expect(mistakeOf(saveShare(one, { ...nfs, isWritable: false }))).toBe(twice);
  const other = { ...nfs, client: "192.0.2.21" };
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
    "The disk of dev is still copied to vault/vms.",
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
  const share = { kind: "smb" as const, name, users, path, isWritable: true };
  expect(mistakeOf(saveShare(inline, share))).not.toBe("none");
  // The machine wouldn't take it.
  const noBridge = base.replace('bridge = "br0"\n', "");
  expect(mistakeOf(addVm(noBridge, dev))).toContain("bridge");
});
