import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { FakeZfs } from "./fake-zfs.ts";
import { VmCopies, type VmCopy } from "./vm-copies.ts";

const vm: VmCopy = {
  ...{ name: "dev", disk: "tank/vms/dev", to: "vault/vms", keep: 2 },
};
const place = "vault/vms/dev";

let zfs: FakeZfs;
let copies: VmCopies;
beforeEach(() => {
  zfs = new FakeZfs();
  zfs.add("tank/vms/dev", "volume", "monday");
  zfs.add("vault", "filesystem");
  copies = new VmCopies(zfs.run);
  setSystemTime(new Date("2026-01-05T03:00:00Z"));
});
afterEach(() => setSystemTime());

const copy = () => copies.copy(vm, () => {});
async function nextDay(content: string) {
  setSystemTime(Date.now() + 24 * 3_600_000);
  zfs.datasets.get(vm.disk)!.content = content;
  await copy();
}
const sends = () => zfs.commands.filter((one) => one.includes("'send'"));

test("the first copy is whole, and the next ones only have what is new", async () => {
  await copy();
  expect(zfs.datasets.get(place)).toMatchObject({
    content: "monday",
    properties: { readonly: "on", "snakeden:copy-of": vm.disk },
  });
  // A bookmark keeps no old blocks on the fast disk.
  expect(zfs.marksOf(vm.disk)).toEqual(["#snakeden-copy-20260105T030000Z"]);
  await nextDay("tuesday");
  await nextDay("wednesday");
  expect(zfs.datasets.get(place)!.content).toBe("wednesday");
  expect(zfs.marksOf(place)).toEqual([
    "@snakeden-copy-20260106T030000Z",
    "@snakeden-copy-20260107T030000Z",
  ]);
  expect(zfs.marksOf(vm.disk)).toEqual(["#snakeden-copy-20260107T030000Z"]);
  expect(sends().map((one) => one.includes("'-i'"))).toEqual([
    false,
    true,
    true,
  ]);
  expect(zfs.commands.join("\n")).not.toContain("-F");
});

test("snapshots of somebody else stay on both sides", async () => {
  await zfs.run(["zfs", "snapshot", `${vm.disk}@by-hand`]);
  await copy();
  await zfs.run(["zfs", "snapshot", `${vm.disk}@later`]);
  await nextDay("tuesday");
  expect(zfs.marksOf(vm.disk)).toEqual([
    ...["@by-hand", "@later", "#snakeden-copy-20260106T030000Z"],
  ]);
});

test("a dataset that isn't a copy is never touched", async () => {
  await zfs.run(["zfs", "create", "vault/vms"]);
  zfs.add(place, "volume", "something precious");
  await expect(copy()).rejects.toThrow(`${place} is there already`);
  expect(zfs.datasets.get(place)!.content).toBe("something precious");
  expect(zfs.marksOf(vm.disk)).toEqual([]);
});

test("a copy that nothing connects any more is left alone", async () => {
  await copy();
  zfs.datasets.get(vm.disk)!.bookmarks = [];
  await expect(nextDay("tuesday")).rejects.toThrow(
    'Rename the copy with "zfs rename"',
  );
  expect(zfs.datasets.get(place)!.content).toBe("monday");
  expect([...zfs.datasets.keys()]).toHaveLength(4);
});

test("a newer snapshot of the copy is named, and nothing is copied anew", async () => {
  await copy();
  await nextDay("tuesday");
  await zfs.run(["zfs", "snapshot", "-r", "vault@nightly-1"]);
  for (const day of ["wednesday", "thursday"]) {
    await expect(nextDay(day)).rejects.toThrow(`${place}@nightly-1. Delete`);
  }
  expect(zfs.marksOf(vm.disk)).toHaveLength(1);
  expect(sends().filter((one) => !one.includes("'-i'"))).toHaveLength(1);
  // An older one is in nobody's way.
  await zfs.run(["zfs", "destroy", `${place}@nightly-1`]);
  await nextDay("friday");
  expect(zfs.datasets.get(place)!.content).toBe("friday");
});

test("a copy that somebody has written to says so", async () => {
  await copy();
  zfs.datasets.get(place)!.content = "changed";
  await expect(nextDay("tuesday")).rejects.toThrow("was changed, so nothing");
  expect(zfs.datasets.get(place)!.content).toBe("changed");
});

test("a copy that breaks off begins again and leaves nothing", async () => {
  zfs.breaksOff = true;
  await expect(copy()).rejects.toThrow("ZFS says: cannot receive");
  expect(zfs.marksOf(vm.disk)).toEqual([]);
  expect(zfs.datasets.has(place)).toBe(false);
  await nextDay("tuesday");
  zfs.breaksOff = true;
  await expect(nextDay("wednesday")).rejects.toThrow("ZFS says");
  await nextDay("thursday");
  expect(zfs.datasets.get(place)!.content).toBe("thursday");
  expect(zfs.marksOf(vm.disk)).toEqual(["#snakeden-copy-20260108T030000Z"]);
  expect(zfs.commands.join("\n")).not.toMatch(/'-s'|'-A'|'-F'| rename /);
});

test("a full pool doesn't fill the other one with snapshots", async () => {
  await copy();
  zfs.isFull = true;
  for (let i = 0; i < 3; i++) {
    await expect(nextDay(`day ${i}`)).rejects.toThrow("is full");
  }
  expect(zfs.marksOf(vm.disk)).toEqual(["#snakeden-copy-20260105T030000Z"]);
});

test("a kill between two steps is no problem", async () => {
  await copy();
  await nextDay("tuesday");
  const commands = zfs.commands.length;
  for (let at = 1; ; at++) {
    let left = at;
    const dying = new VmCopies(async (command, options) => {
      if (left-- === 0) throw new Error("killed");
      return await zfs.run(command, options);
    });
    setSystemTime(Date.now() + 3_600_000);
    zfs.datasets.get(vm.disk)!.content = `after ${at}`;
    const isKilled = await dying
      .copy(vm, () => {})
      .then(
        () => false,
        (error) => {
          expect(String(error)).toContain("killed");
          return true;
        },
      );
    await nextDay(`and then ${at}`);
    expect(zfs.datasets.get(place)!.content).toBe(`and then ${at}`);
    expect(zfs.marksOf(vm.disk)).toHaveLength(1);
    expect(zfs.marksOf(place)).toHaveLength(2);
    if (!isKilled) break;
  }
  expect(zfs.commands.length).toBeGreaterThan(commands);
  expect(sends().filter((one) => !one.includes("'-i'"))).toHaveLength(1);
});

test("a full or missing pool is explained", async () => {
  zfs.isFull = true;
  await expect(copy()).rejects.toThrow("The pool with vault/vms is full.");
  zfs.datasets.delete(vm.disk);
  await expect(copy()).rejects.toThrow("Check that its pool is open.");
});

test("a disk that is only half of what it was isn't copied", async () => {
  await copy();
  const { properties } = zfs.datasets.get(vm.disk)!;
  properties["snakeden:half"] = "yes";
  setSystemTime(new Date("2026-01-06T03:00:00Z"));
  const before = zfs.marksOf(vm.disk);
  await expect(copy()).rejects.toThrow("so its disk is incomplete");
  expect(zfs.marksOf(vm.disk)).toEqual(before);
  delete properties["snakeden:half"];
  await copy();
});
