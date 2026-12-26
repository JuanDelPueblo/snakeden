import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { FakeZfs } from "./fake-zfs.ts";
import { copyProperty, VmCopies, type VmCopy } from "./vm-copies.ts";

const vm: VmCopy = {
  ...{ name: "dev", disk: "tank/vms/dev", to: "vault/vms", keep: 2 },
};
const place = "vault/vms/dev";

let zfs: FakeZfs;
let copies: VmCopies;
beforeEach(() => {
  zfs = new FakeZfs();
  zfs.add("tank", "filesystem");
  zfs.add("tank/vms", "filesystem");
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
  const before = [...zfs.datasets.keys()];
  zfs.datasets.get(vm.disk)!.bookmarks = [];
  await expect(nextDay("tuesday")).rejects.toThrow(
    'Rename the copy with "zfs rename"',
  );
  expect(zfs.datasets.get(place)!.content).toBe("monday");
  expect([...zfs.datasets.keys()]).toEqual(before);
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

test("the list has recognized snapshots newest first and leaves out bookmarks", async () => {
  await copy();
  await nextDay("tuesday");
  await zfs.run(["zfs", "snapshot", `${place}@someone-else`]);
  await zfs.run([
    "zfs",
    "bookmark",
    `${place}@someone-else`,
    `${place}#snakeden-copy-20260104T030000Z`,
  ]);
  const points = await copies.list(vm);
  expect(points.map(({ name, at }) => ({ name, at }))).toEqual([
    {
      name: "snakeden-copy-20260106T030000Z",
      at: "2026-01-06T03:00:00Z",
    },
    {
      name: "snakeden-copy-20260105T030000Z",
      at: "2026-01-05T03:00:00Z",
    },
  ]);
  const saved = zfs.datasets
    .get(place)!
    .snapshots.filter(({ name }) => /^snakeden-copy-\d{8}T\d{6}Z$/.test(name));
  expect(points.map(({ guid }) => guid)).toEqual(
    saved.toReversed().map(({ guid }) => guid),
  );
});

test("a snapshot restores to a new sibling and leaves the original and copy as they were", async () => {
  await copy();
  await nextDay("tuesday");
  const oldest = (await copies.list(vm)).at(-1)!;
  const beforeDisk = zfs.marksOf(vm.disk);
  const beforeCopy = zfs.marksOf(place);
  const restored = "tank/vms/dev-restored";
  const said: string[] = [];
  zfs.commands.length = 0;
  await copies.restore(
    vm,
    { snapshot: oldest.name, guid: oldest.guid, disk: restored },
    (title) => said.push(title),
  );
  expect(said).toEqual(["Restoring the disk of dev"]);
  const target = zfs.datasets.get(restored)!;
  expect(target.content).toBe("monday");
  expect(target.type).toBe("volume");
  expect(target.properties.readonly).toBe("off");
  expect(target.properties[copyProperty]).toBeUndefined();
  expect(target.snapshots).toHaveLength(1);
  expect(target.snapshots[0]).toMatchObject({
    name: oldest.name,
    guid: oldest.guid,
  });
  expect(zfs.datasets.get(vm.disk)!.content).toBe("tuesday");
  expect(zfs.marksOf(vm.disk)).toEqual(beforeDisk);
  expect(zfs.datasets.get(place)!.content).toBe("tuesday");
  expect(zfs.marksOf(place)).toEqual(beforeCopy);
  const commands = zfs.commands.join("\n");
  expect(commands).toContain("'-o' 'readonly=off'");
  expect(commands).not.toMatch(/'-F'|\bdestroy\b|\brename\b|rollback/);
});

test("the VM cannot switch until the device for the new disk is ready", async () => {
  await copy();
  const [point] = await copies.list(vm);
  let attempts = 0;
  const slow = new VmCopies(async (command, options) => {
    if (command[0] === "test") {
      expect(command.slice(1)).toEqual(["-b", "/dev/zvol/tank/vms/restored"]);
      if (++attempts === 1) return { code: 1, out: "", error: "" };
    }
    return zfs.run(command, options);
  });
  await slow.restore(
    vm,
    { disk: "tank/vms/restored", snapshot: point!.name, guid: point!.guid },
    () => {},
  );
  expect(attempts).toBe(2);
});

test("a copy restores when the original disk is gone", async () => {
  await copy();
  const point = (await copies.list(vm))[0]!;
  const beforeCopy = zfs.marksOf(place);
  zfs.datasets.delete(vm.disk);
  zfs.datasets.delete("tank/vms");
  const restored = "tank/vms/dev-recovered";
  await copies.restore(
    vm,
    { snapshot: point.name, guid: point.guid, disk: restored },
    () => {},
  );
  expect(zfs.datasets.get(restored)!.content).toBe("monday");
  expect(zfs.datasets.has("tank/vms")).toBe(true);
  expect(zfs.datasets.has(vm.disk)).toBe(false);
  expect(zfs.marksOf(place)).toEqual(beforeCopy);
  expect((await copies.list(vm)).map(({ name }) => name)).toEqual([point.name]);
});

test("a missing, changed, foreign, or bookmarked snapshot isn't restored", async () => {
  await copy();
  const point = (await copies.list(vm))[0]!;
  const target = "tank/vms/dev-restored";
  zfs.commands.length = 0;
  await expect(
    copies.restore(
      vm,
      {
        snapshot: "snakeden-copy-20260101T000000Z",
        guid: point.guid,
        disk: target,
      },
      () => {},
    ),
  ).rejects.toThrow("doesn't have the snapshot");
  await expect(
    copies.restore(
      vm,
      { snapshot: point.name, guid: "another-guid", disk: target },
      () => {},
    ),
  ).rejects.toThrow("has changed");
  await expect(
    copies.restore(
      vm,
      { snapshot: "by-hand", guid: point.guid, disk: target },
      () => {},
    ),
  ).rejects.toThrow("isn't a snapshot that SnakeDen made");
  await zfs.run([
    "zfs",
    "bookmark",
    `${place}@${point.name}`,
    `${place}#${point.name}`,
  ]);
  zfs.datasets.get(place)!.snapshots = [];
  await expect(
    copies.restore(
      vm,
      { snapshot: point.name, guid: point.guid, disk: target },
      () => {},
    ),
  ).rejects.toThrow("doesn't have the snapshot");
  expect((await copies.list(vm)).some(({ name }) => name === point.name)).toBe(
    false,
  );
  expect(zfs.datasets.has(target)).toBe(false);
  expect(zfs.commands.join("\n")).not.toContain("'receive'");
});

test("an existing or invalid path isn't restored to", async () => {
  await copy();
  const point = (await copies.list(vm))[0]!;
  zfs.add("tank/vms/other", "volume", "precious");
  const before = [...zfs.datasets.keys()];
  zfs.commands.length = 0;
  const request = (disk: string) =>
    copies.restore(
      vm,
      { snapshot: point.name, guid: point.guid, disk },
      () => {},
    );
  await expect(request("tank/vms/other")).rejects.toThrow("is already there");
  expect(zfs.datasets.get("tank/vms/other")!.content).toBe("precious");
  await expect(request(vm.disk)).rejects.toThrow(
    "Choose a new name next to it",
  );
  await expect(request("tank/other/dev-restored")).rejects.toThrow(
    "has to be next to",
  );
  await expect(request("tank/vms/deeper/dev-restored")).rejects.toThrow(
    "has to be next to",
  );
  for (const bad of [
    "tank/vms/Dev-Restored",
    "tank/vms/dev_restored",
    "tank/vms/dev.restored",
    "tank/vms/dev restored",
    "tank/vms/dev@snap",
    "tank/vms/",
  ]) {
    await expect(request(bad)).rejects.toThrow(
      "lowercase letters, numbers, and hyphens",
    );
  }
  expect([...zfs.datasets.keys()]).toEqual(before);
  expect(zfs.commands.join("\n")).not.toContain("'receive'");
});

test("a copy dataset with another source is never listed or restored from", async () => {
  await copy();
  const point = (await copies.list(vm))[0]!;
  const other: VmCopy = { ...vm, disk: "tank/vms/other" };
  await expect(copies.list(other)).rejects.toThrow(
    `isn't a copy of the disk of dev in tank/vms/other`,
  );
  await expect(
    copies.restore(
      other,
      { snapshot: point.name, guid: point.guid, disk: "tank/vms/dev-other" },
      () => {},
    ),
  ).rejects.toThrow("isn't a copy");
  expect(zfs.datasets.has("tank/vms/dev-other")).toBe(false);
  zfs.add("vault/vms/other", "volume", "precious");
  const untagged: VmCopy = { ...vm, name: "other" };
  await expect(copies.list(untagged)).rejects.toThrow("isn't a copy");
  await expect(
    copies.restore(
      untagged,
      { snapshot: point.name, guid: point.guid, disk: "tank/vms/dev-other" },
      () => {},
    ),
  ).rejects.toThrow("isn't a copy");
  expect(zfs.datasets.get("vault/vms/other")!.content).toBe("precious");
});

test("a missing copy has nothing to list and can't restore", async () => {
  const absent: VmCopy = { ...vm, name: "absent" };
  expect(await copies.list(absent)).toEqual([]);
  await expect(
    copies.restore(
      absent,
      {
        snapshot: "snakeden-copy-20260105T030000Z",
        guid: "1",
        disk: "tank/vms/absent-restored",
      },
      () => {},
    ),
  ).rejects.toThrow("isn't there yet");
});

test("a disk that appears while restoring isn't overwritten or removed", async () => {
  await copy();
  const point = (await copies.list(vm))[0]!;
  const target = "tank/vms/dev-restored";
  zfs.commands.length = 0;
  let raced = false;
  const racing = new VmCopies(async (command, options) => {
    if (
      !raced &&
      command[0] === "nice" &&
      command.at(-1)!.includes("'receive'")
    ) {
      raced = true;
      zfs.add(target, "volume", "precious");
    }
    return await zfs.run(command, options);
  });
  await expect(
    racing.restore(
      vm,
      { snapshot: point.name, guid: point.guid, disk: target },
      () => {},
    ),
  ).rejects.toThrow("is already there");
  expect(raced).toBe(true);
  expect(zfs.datasets.get(target)!.content).toBe("precious");
  expect(zfs.marksOf(target)).toEqual([]);
  expect(zfs.commands.join("\n")).not.toMatch(
    /'-F'|\bdestroy\b|\brename\b|rollback/,
  );
});

test("a restore whose received snapshot doesn't match is reported and kept", async () => {
  await copy();
  const point = (await copies.list(vm))[0]!;
  const target = "tank/vms/dev-restored";
  zfs.commands.length = 0;
  let changed = false;
  const checking = new VmCopies(async (command, options) => {
    const answer = await zfs.run(command, options);
    if (
      !changed &&
      answer.code === 0 &&
      command[0] === "nice" &&
      command.at(-1)!.includes("'receive'")
    ) {
      changed = true;
      zfs.datasets.get(target)!.snapshots[0]!.guid = "different";
    }
    return answer;
  });
  await expect(
    checking.restore(
      vm,
      { snapshot: point.name, guid: point.guid, disk: target },
      () => {},
    ),
  ).rejects.toThrow("didn't get the snapshot");
  expect(changed).toBe(true);
  expect(zfs.datasets.has(target)).toBe(true);
  expect(zfs.commands.join("\n")).not.toMatch(
    /'-F'|\bdestroy\b|\brename\b|rollback/,
  );
});

test("a restored disk that isn't a writable, unmarked volume is reported", async () => {
  await copy();
  const point = (await copies.list(vm))[0]!;
  const change = async (
    name: string,
    after: (dataset: NonNullable<ReturnType<typeof zfs.datasets.get>>) => void,
    words: string,
  ) => {
    const target = `tank/vms/${name}`;
    zfs.commands.length = 0;
    let changed = false;
    const checking = new VmCopies(async (command, options) => {
      const answer = await zfs.run(command, options);
      if (
        !changed &&
        answer.code === 0 &&
        command[0] === "nice" &&
        command.at(-1)!.includes("'receive'")
      ) {
        changed = true;
        after(zfs.datasets.get(target)!);
      }
      return answer;
    });
    await expect(
      checking.restore(
        vm,
        { snapshot: point.name, guid: point.guid, disk: target },
        () => {},
      ),
    ).rejects.toThrow(words);
  };
  await change(
    "dev-readonly",
    (dataset) => {
      dataset.properties.readonly = "on";
    },
    "read-only",
  );
  await change(
    "dev-filesystem",
    (dataset) => {
      dataset.type = "filesystem";
    },
    "isn't a usable volume",
  );
  await change(
    "dev-marked",
    (dataset) => {
      dataset.properties[copyProperty] = vm.disk;
    },
    "still marked as a backup copy",
  );
});
