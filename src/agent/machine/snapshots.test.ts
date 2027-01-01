import { afterEach, beforeEach, expect, test } from "bun:test";
import { TestMachine } from "./test-machine.ts";

let machine: TestMachine;
const entry = (more = "", schedule = "0 * * * *") => `
[[snapshots]]
dataset = "tank/photos"
schedule = "${schedule}"
keep = 2
${more}`;

beforeEach(() => {
  machine = new TestMachine();
  machine.addPool("tank", { "tank/photos": {}, "tank/photos/raw": {} });
  machine.toml = `pools = ["tank"]\n${entry()}`;
});
afterEach(() => machine.remove());

const agree = async () => {
  const settings = machine.settings();
  await settings.apply((await settings.look()).id);
  return settings;
};
const names = () => [...machine.snapshots.keys()];
const goTo = (time: string) => {
  machine.time = new Date(`2026-03-01T${time}Z`);
};

test("they are taken on time, and the oldest go", async () => {
  const settings = await agree();
  await settings.tend();
  expect(names()).toEqual(["tank/photos@snakeden-2026-03-01T12-00-00Z"]);
  goTo("12:59:00");
  await settings.tend();
  expect(names()).toHaveLength(1);
  goTo("13:00:20");
  await settings.tend();
  goTo("18:30:00");
  await settings.tend();
  await settings.tend();
  expect(names()).toEqual([
    "tank/photos@snakeden-2026-03-01T13-00-20Z",
    // Once for all the hours in which the machine was off.
    "tank/photos@snakeden-2026-03-01T18-30-00Z",
  ]);
  expect((await settings.state()).snapshots).toEqual([
    {
      dataset: "tank/photos",
      schedule: "0 * * * *",
      keep: 2,
      lastAt: "2026-03-01T18:30:00.000Z",
      nextAt: "2026-03-01T19:00:00.000Z",
    },
  ]);
});

test("nothing is deleted that isn't from this schedule, or that something needs", async () => {
  const schedule = "tank/photos 0 * * * *";
  const old = (hour: string) =>
    `tank/photos@snakeden-2025-01-01T${hour}-00-00Z`;
  const kept: Record<string, object> = {
    "tank/photos@mine": {},
    "tank/photos@auto-2025-01-01": { schedule },
    "tank/photos/raw@snakeden-2025-01-01T00-00-00Z": { schedule },
    [old("01")]: {},
    [old("02")]: { schedule: "tank/photos 0 0 * * *" },
    [old("03")]: { schedule, source: "received" },
    [old("04")]: { schedule, clones: "tank/vms/dev" },
    [old("05")]: { schedule, holds: "1" },
  };
  machine.snapshots = new Map(Object.entries(kept));
  machine.snapshots.set(old("06"), { schedule });
  machine.snapshots.set(old("07"), { schedule });
  const settings = await agree();
  await settings.tend();
  expect(names()).toEqual([
    ...Object.keys(kept),
    old("07"),
    "tank/photos@snakeden-2026-03-01T12-00-00Z",
  ]);
});

test("two schedules of one dataset can be due at once", async () => {
  machine.toml += entry("children = true", "0 12 * * *");
  const settings = await agree();
  await settings.tend();
  expect(names()).toEqual([
    "tank/photos@snakeden-2026-03-01T12-00-00Z",
    "tank/photos@snakeden-2026-03-01T12-00-01Z",
    "tank/photos/raw@snakeden-2026-03-01T12-00-01Z",
  ]);
});

test("a smaller number deletes only when somebody has agreed", async () => {
  const settings = await agree();
  for (const time of ["12:00:00", "13:00:00"]) {
    goTo(time);
    await settings.tend();
  }
  machine.toml = machine.toml.replace("keep = 2", "keep = 1");
  goTo("14:00:00");
  await settings.tend();
  expect(names()).toHaveLength(2);
  const { id, changes } = await settings.look();
  expect(changes[0]?.warning).toBe("Older ones than the newest 1 are deleted.");
  await settings.apply(id);
  goTo("15:00:00");
  await settings.tend();
  expect(names()).toEqual(["tank/photos@snakeden-2026-03-01T15-00-00Z"]);
});

test("one that fails says why", async () => {
  const settings = await agree();
  machine.broken.set("zfs snapshot", "cannot create snapshot: out of space");
  await settings.tend();
  const [state] = (await settings.state()).snapshots;
  expect(state?.lastAt).toBeUndefined();
  expect(state?.problem).toBe(
    "Couldn't take a snapshot of tank/photos. zfs says: cannot create snapshot: out of space",
  );
});

test("one whose pool isn't open is taken as soon as it is", async () => {
  const settings = await agree();
  const { pools, datasets } = machine;
  const closed = [new Map(pools), new Map(datasets)] as const;
  pools.clear();
  datasets.clear();
  await settings.tend();
  expect((await settings.state()).snapshots).toMatchObject([
    { problem: "tank/photos isn't there." },
  ]);
  for (const [name, one] of closed[0]) pools.set(name, one);
  for (const [name, one] of closed[1]) datasets.set(name, one);
  goTo("12:05:00");
  await settings.tend();
  const [state] = (await settings.state()).snapshots;
  expect(state?.problem).toBeUndefined();
  expect(names()).toEqual(["tank/photos@snakeden-2026-03-01T12-05-00Z"]);
});

test("an entry with everything below it leaves the snapshots of the others", async () => {
  machine.toml = `pools = ["tank"]
[[snapshots]]
dataset = "tank"
schedule = "0 3 * * *"
keep = 3
children = true
[[snapshots]]
dataset = "tank/photos"
schedule = "0 3 * * *"
keep = 10
`;
  const settings = await agree();
  for (let day = 2; day < 22; day++) {
    machine.time = new Date(Date.UTC(2026, 2, day, 3, 0, 5));
    await settings.tend();
  }
  const count = (start: string) =>
    names().filter((name) => name.startsWith(start)).length;
  expect(count("tank@")).toBe(3);
  expect(count("tank/photos@")).toBe(3 + 10);
  expect(count("tank/photos/raw@")).toBe(3);
});

test("the copy of a VM's disk gets no snapshot, or the next copy wouldn't fit", async () => {
  machine.toml = `pools = ["tank"]
[[snapshots]]
dataset = "tank"
schedule = "0 3 * * *"
keep = 3
children = true
`;
  machine.datasets.set("tank/copies/dev", {
    type: "volume",
    copyOf: "fast/vms/dev",
  });
  const settings = await agree();
  await settings.tend();
  expect(names().some((name) => name.startsWith("tank/photos@"))).toBe(true);
  expect(names().some((name) => name.startsWith("tank/copies/"))).toBe(false);
});

test("a clock that was wrong stops nothing", async () => {
  const settings = await agree();
  await settings.tend();
  machine.time = new Date("2036-01-01T00:00:00Z");
  await settings.tend();
  for (let hour = 13; hour < 20; hour++) {
    goTo(`${hour}:00:00`);
    await settings.tend();
  }
  expect(names().sort()).toEqual([
    "tank/photos@snakeden-2026-03-01T18-00-00Z",
    "tank/photos@snakeden-2026-03-01T19-00-00Z",
    "tank/photos@snakeden-2036-01-01T00-00-00Z",
  ]);
});
