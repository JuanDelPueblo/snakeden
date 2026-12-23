import { expect, test } from "bun:test";
import {
  describePool,
  type KnownDisks,
  type PoolLayout,
  type Vdev,
} from "./pool-state.ts";

const terabyte = 1e12;
const known: KnownDisks = new Map([
  [
    "sda",
    {
      model: "Example Disk 1T",
      sizeBytes: terabyte,
      kind: "ssd",
      temperatureC: 35,
    },
  ],
]);
const describe = (layout: PoolLayout) => describePool(layout, known);

const leaf = (name: string, status = "ONLINE"): Vdev => ({
  guid: `guid-${name}`,
  type: "DISK",
  status,
  sizeBytes: terabyte,
  disk: status === "UNAVAIL" ? undefined : name,
  children: [],
});

function group(type: string, children: Vdev[]): Vdev {
  const whole = children.every((child) => child.status === "ONLINE");
  const names = children.map((child) => child.guid).join("+");
  return {
    guid: `${type}-${names}`,
    type,
    status: whole ? "ONLINE" : "DEGRADED",
    children,
  };
}

const mirror = (...names: string[]) =>
  group(
    "MIRROR",
    names.map((name) => leaf(name)),
  );

const pool = (
  name: string,
  data: Vdev[],
  changes: Partial<PoolLayout> = {},
): PoolLayout => ({
  name,
  status: "ONLINE",
  healthy: true,
  hasDamagedFiles: false,
  scan: {
    function: "SCRUB",
    state: "FINISHED",
    endedAt: Date.parse("2026-05-24T03:12:00Z"),
    percentage: 99.9,
  },
  groups: { data },
  ...changes,
});

const resilver = {
  function: "RESILVER",
  state: "SCANNING",
  percentage: 45.7,
};
const raidz = (type: string, bad: number, good: number) =>
  group(type, [
    ...Array.from({ length: bad }, (_, i) => leaf(`bad${i}`, "FAULTED")),
    ...Array.from({ length: good }, (_, i) => leaf(`good${i}`)),
  ]);

const layouts: [string, Vdev[], number][] = [
  ["a single disk", [leaf("sda")], 0],
  ["a mirror", [mirror("sda", "sdb")], 1],
  ["a mirror of three", [mirror("sda", "sdb", "sdc")], 2],
  ["RAIDZ1", [raidz("RAIDZ1", 0, 4)], 1],
  ["RAIDZ2", [raidz("RAIDZ2", 0, 6)], 2],
  ["RAIDZ3", [raidz("RAIDZ3", 0, 8)], 3],
  ["RAIDZ2 with a failed disk", [raidz("RAIDZ2", 1, 5)], 1],
  ["a mirror with a failed disk", [raidz("MIRROR", 1, 1)], 0],
  ["two mirrors", [mirror("sda", "sdb"), mirror("sdc", "sdd")], 1],
  [
    "two mirrors, one with a failed disk",
    [mirror("sda", "sdb"), raidz("MIRROR", 1, 1)],
    0,
  ],
  ["a mirror next to a single disk", [mirror("sda", "sdb"), leaf("sdc")], 0],
];
for (const [name, data, expected] of layouts) {
  test(`${name} tolerates ${expected} failures`, () => {
    const degraded = data.some((vdev) => vdev.status !== "ONLINE");
    const reply = pool("fast", data, {
      status: degraded ? "DEGRADED" : "ONLINE",
    });
    expect(describe(reply).toleratesFailures).toBe(expected);
  });
}

test("a special group without a copy puts the whole pool at risk", () => {
  const reply = pool("fast", [mirror("sda", "sdb")]);
  reply.groups.special = [leaf("nvme0n1")];
  expect(describe(reply).toleratesFailures).toBe(0);
});

test("a cache disk doesn't count", () => {
  const reply = pool("fast", [mirror("sda", "sdb")]);
  reply.groups.cache = [leaf("nvme0n1")];
  expect(describe(reply).toleratesFailures).toBe(1);
});

test("a healthy pool has no problem and shows its disks and last check", () => {
  const result = describe(pool("fast", [mirror("sda", "sdb")]));
  expect(result).toMatchObject({
    condition: "healthy",
    checkedAt: "2026-05-24T03:12:00.000Z",
  });
  expect(result.problem).toBeUndefined();
  expect(result.disks[0]).toEqual({
    name: "sda",
    model: "Example Disk 1T",
    sizeBytes: 1e12,
    kind: "ssd",
    condition: "healthy",
    temperatureC: 35,
  });
});

test("a failed disk is named, with what to do", () => {
  const data = [group("MIRROR", [leaf("sda"), leaf("sdb", "FAULTED")])];
  const reply = pool("fast", data, {
    status: "DEGRADED",
    healthy: false,
  });
  const result = describe(reply);
  expect(result.condition).toBe("degraded");
  expect(result.problem).toBe("Disk sdb in pool fast has failed");
  expect(result.advice).toBe("Replace the disk.");
  expect(result.toleratesFailures).toBe(0);
  expect(result.disks.map((entry) => entry.condition)).toEqual([
    "healthy",
    "failed",
  ]);
});

test("a disk with many errors hasn't failed as long as ZFS uses it", () => {
  const data = [group("MIRROR", [leaf("sda"), leaf("sdb", "DEGRADED")])];
  const result = describe(
    pool("fast", data, { status: "DEGRADED", healthy: false }),
  );
  expect(result).toMatchObject({
    condition: "degraded",
    problem: "Disk sdb in pool fast had read or write errors",
    // Nobody should count on it, though.
    toleratesFailures: 0,
  });
  expect(result.disks.map(({ condition }) => condition)).toEqual([
    "healthy",
    "unknown",
  ]);
});

test("a missing disk doesn't take the name of the disk that now has its letter", () => {
  const missing = { ...leaf("sda", "UNAVAIL"), guid: "guid-old" };
  const reply = pool("fast", [group("MIRROR", [leaf("sda"), missing])], {
    status: "DEGRADED",
  });
  const names = describe(reply).disks.map((entry) => entry.name);
  expect(names).toEqual(["sda", "Missing disk"]);
});

test("a rebuild is not healthy, and the new disk doesn't count until it is done", () => {
  const replacing = group("REPLACING", [leaf("sdb", "UNAVAIL"), leaf("sdc")]);
  const data = [group("MIRROR", [leaf("sda"), replacing])];
  const during = describe(
    pool("fast", data, {
      status: "DEGRADED",
      scan: resilver,
    }),
  );
  expect(during.toleratesFailures).toBe(0);
  expect(during.condition).toBe("degraded");
  expect(during.problem).toContain("45% done");
  expect(during.checkedAt).toBeUndefined();

  const attached = pool("fast", [mirror("sda", "sdb")], { scan: resilver });
  expect(describe(attached).toleratesFailures).toBe(0);
});

test("another disk that fails during a rebuild is named", () => {
  const replacing = group("REPLACING", [leaf("sdb", "UNAVAIL"), leaf("sdf")]);
  const others = [leaf("sda"), leaf("sdc", "FAULTED"), leaf("sdd")];
  const result = describe(
    pool("fast", [group("RAIDZ2", [replacing, ...others])], {
      status: "DEGRADED",
      scan: resilver,
    }),
  );
  expect(result).toMatchObject({
    toleratesFailures: 0,
    problem: "Disk sdc in pool fast has failed",
    advice:
      "Leave the machine running until the new disk is ready (45% done). Then replace the disk.",
  });
});

test("only a pool without any check or rebuild was never checked", () => {
  const checkedAt = (scan: PoolLayout["scan"]) =>
    describe(pool("fast", [leaf("sda")], { scan })).checkedAt;
  expect(checkedAt(null)).toBeNull();
  expect(checkedAt({ ...resilver, state: "FINISHED" })).toBeUndefined();
});

test("a disk with errors is named although the pool still works", () => {
  const suspect = leaf("sda");
  suspect.errors = 12;
  const reply = pool("fast", [group("MIRROR", [suspect, leaf("sdb")])], {
    healthy: false,
  });
  const result = describe(reply);
  expect(result.condition).toBe("degraded");
  expect(result.problem).toContain("Disk sda in pool fast had read");
  expect(result.advice).toBe(
    "Check the cable of sda. Replace the disk if the errors come back.",
  );

  const other = leaf("sdb");
  other.errors = 3;
  const both = pool("fast", [group("MIRROR", [suspect, other])], {
    healthy: false,
  });
  expect(describe(both).advice).toBe(
    "Check the cables of sda and sdb. Replace a disk if its errors come back.",
  );
});

test("a pool that isn't there has failed", () => {
  const reply = pool("fast", [], {
    status: "OFFLINE",
    healthy: false,
    scan: null,
    groups: {},
  });
  expect(describe(reply)).toMatchObject({
    condition: "failed",
    toleratesFailures: 0,
    disks: [],
  });
});
