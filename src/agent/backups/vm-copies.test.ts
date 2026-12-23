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

test("a copy that nothing connects any more stays next to a new one", async () => {
  await copy();
  zfs.datasets.get(vm.disk)!.bookmarks = [];
  await nextDay("tuesday");
  expect(zfs.datasets.get(place)!.content).toBe("tuesday");
  const aside = [...zfs.datasets.keys()].find((name) =>
    name.startsWith(`${place}-before-`),
  );
  expect(zfs.datasets.get(aside!)!.content).toBe("monday");
});

test("a copy that somebody has written to says so", async () => {
  await copy();
  zfs.datasets.get(place)!.content = "changed";
  await expect(nextDay("tuesday")).rejects.toThrow("was changed, so nothing");
  expect(zfs.datasets.get(place)!.content).toBe("changed");
});

test("an interrupted copy goes on where it stopped", async () => {
  zfs.breaksOff = true;
  await expect(copy()).rejects.toThrow("ZFS says: cannot receive");
  await nextDay("tuesday");
  expect(zfs.datasets.get(place)!.content).toBe("tuesday");
  zfs.breaksOff = true;
  await expect(nextDay("wednesday")).rejects.toThrow("ZFS says");
  await nextDay("thursday");
  expect(zfs.datasets.get(place)!.content).toBe("thursday");
  expect(sends().filter((one) => one.includes("'-t'"))).toHaveLength(2);
  expect(sends().filter((one) => !/'-t'|'-i'/.test(one))).toHaveLength(1);
  expect(zfs.marksOf(vm.disk)).toEqual(["#snakeden-copy-20260108T030000Z"]);

  // Its snapshot can be gone. Then only what had arrived is thrown away.
  zfs.breaksOff = true;
  await expect(nextDay("friday")).rejects.toThrow("ZFS says");
  zfs.datasets.get(vm.disk)!.snapshots = [];
  await nextDay("saturday");
  expect(zfs.datasets.get(place)!.content).toBe("saturday");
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
  expect(sends().filter((one) => !/'-t'|'-i'/.test(one))).toHaveLength(1);
});

test("a full or missing pool is explained", async () => {
  zfs.isFull = true;
  await expect(copy()).rejects.toThrow("The pool with vault/vms is full.");
  zfs.datasets.delete(vm.disk);
  await expect(copy()).rejects.toThrow("Check that its pool is open.");
});
