import { expect, test } from "bun:test";
import { addBackupTarget, readRemoteName } from "./add-backup.ts";
import { readMachine } from "./machine.ts";

const vault = {
  ...{ kind: "folder" as const, name: "Vault", schedule: "0 3 * * *" },
  path: "/mnt/vault/backups/home",
};
const added = (...given: Parameters<typeof addBackupTarget>) => {
  const result = addBackupTarget(...given);
  if ("mistake" in result) throw new Error(result.mistake);
  return result.text;
};
const text = `# Mine
pools = ["tank", "vault"]

[ups]
shutdown_after = 300 # seconds
`;

test("a disk of Windows keeps the capital letters of its UUID", () => {
  const disk = { kind: "disk", uuid: "1234-ABCD", everyDays: 30 } as const;
  const next = added(text, { ...disk, name: "Films" });
  expect(next).toContain('uuid = "1234-ABCD"');
  expect(readMachine(next, () => {}).backup?.targets).toMatchObject([
    { name: "Films", kind: "disk", uuid: "1234-ABCD" },
  ]);
  expect(
    addBackupTarget(next, { ...disk, name: "Same", uuid: "1234-abcd" }),
  ).toEqual({ mistake: expect.stringContaining('"1234-abcd" twice') });
});

test("a place for backups goes to the end, and nothing else changes", () => {
  const first = added(text, vault);
  expect(first).toBe(`${text}
[[backup.target]]
name = "Vault"
kind = "folder"
path = "/mnt/vault/backups/home"
schedule = "0 3 * * *"
`);
  const next = added(first, {
    ...{ kind: "disk", name: "USB disk", uuid: "0b2a7a52-5d0c", everyDays: 14 },
  });
  expect(next).toStartWith(first);
  expect(readMachine(next, () => {}).backup?.targets).toMatchObject([
    { name: "Vault", kind: "folder" },
    { name: "USB disk", kind: "disk", everyDays: 14 },
  ]);
  expect(
    added("", {
      ...{ kind: "rclone", name: "Drive", path: "drive:backups/home" },
      schedule: "0 3 * * *",
    }),
  ).toStartWith("[[backup.target]]\n");
});

test("what the machine wouldn't take is refused, and says why", () => {
  const add = (change: object) => () => added(text, { ...vault, ...change });
  expect(add({ path: "/mnt/usb/a" })).toThrow('Add "usb" to pools');
  expect(add({ path: "/srv/backups" })).toThrow("below /mnt");
  expect(add({ name: 'a"\nb' })).toThrow("Use letters");
  expect(add({ schedule: "never" })).toThrow("Write five fields");
  expect(() => added("pools = 1", vault)).toThrow("has a mistake");
  expect(() => added(added(text, vault), vault)).toThrow(
    "nearly the same name",
  );
});

test("the name of a service is read from what rclone shows", () => {
  expect(readRemoteName("[drive]\ntype = drive\ntoken = {}\n")).toEqual({
    name: "drive",
  });
  expect(readRemoteName("type = drive")).toEqual({
    mistake: expect.stringContaining("such as"),
  });
  expect(readRemoteName("[a]\n[b]\n")).toEqual({
    mistake: expect.stringContaining("more than one"),
  });
  expect(readRemoteName("[a:b]\n")).toEqual({
    mistake: expect.stringContaining("simpler name"),
  });
});
