import { afterEach, beforeEach, expect, test } from "bun:test";
import { TestMachine } from "./test-machine.ts";

let machine: TestMachine;
beforeEach(() => {
  machine = new TestMachine();
  machine.toml = `
[[group]]
name = "family"
gid = 1000

[[group]]
name = "media"
gid = 1100

[[user]]
name = "sam"
uid = 1000
groups = ["family", "media"]
`;
});
afterEach(() => machine.remove());

const problems = async () =>
  (await machine.settings().look()).problems.map(({ text }) => text);
const titles = async () =>
  (await machine.settings().look()).changes.map(({ title }) => title);

test("numbers that belong to somebody else are never taken", async () => {
  machine.users.push("pi:x:1000:1000:A person:/home/pi:/bin/bash");
  machine.groups.push("pi:x:1000:", "media:x:1200:");
  expect(await titles()).toEqual([]);
  expect(await problems()).toEqual([
    "The group family can't have the number 1000, because it belongs to the group pi on this machine. Use another number.",
    "The group media has the number 1200 on this machine and 1100 in machine.toml. Write 1200 there, or use another name.",
    "The user sam can't have the number 1000, because it belongs to the user pi on this machine. Use another number.",
  ]);
});

test("a user that a person has made is used, but not changed", async () => {
  machine.groups.push("family:x:1000:", "media:x:1100:sam", "wheel:x:10:sam");
  machine.users.push("sam:x:1000:1000:Sam:/home/sam:/bin/bash");
  expect([await titles(), await problems()]).toEqual([[], []]);
  machine.groups[2] = "media:x:1100:";
  expect(await titles()).toEqual([]);
  expect((await problems())[0]).toContain("was here before SnakeDen");
});

test("a user of SnakeDen gets exactly the groups from the file", async () => {
  machine.groups.push("family:x:1000:", "media:x:1100:", "old:x:1200:sam");
  machine.users.push("sam:x:1000:1000:SnakeDen:/:/usr/sbin/nologin");
  const settings = machine.settings();
  const { id, changes } = await settings.look();
  expect(changes.map(({ title }) => title)).toEqual([
    "Change the groups of the user sam",
  ]);
  await settings.apply(id);
  expect(machine.groups).toEqual([
    "root:x:0:",
    "family:x:1000:",
    "media:x:1100:sam",
    "old:x:1200:",
  ]);
  expect(await titles()).toEqual([]);
});
