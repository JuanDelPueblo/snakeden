import { expect, test } from "bun:test";
import { disk, group, leaf, mirror, pool } from "./fake-truenas.ts";
import { type PoolReply, translatePool, type Vdev } from "../../zfs/pools.ts";
import { poolAdvice } from "./reader.ts";

const translate = (reply: PoolReply) =>
  translatePool(
    reply,
    new Map([["sda", disk("sda")]]),
    { sda: 34.6 },
    poolAdvice,
  );

const resilver = {
  function: "RESILVER",
  state: "SCANNING",
  end_time: null,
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
    expect(translate(reply).toleratesFailures).toBe(expected);
  });
}

test("a special group without a copy puts the whole pool at risk", () => {
  const reply = pool("fast", [mirror("sda", "sdb")]);
  reply.topology!.special = [leaf("nvme0n1")];
  expect(translate(reply).toleratesFailures).toBe(0);
});

test("a cache disk doesn't count", () => {
  const reply = pool("fast", [mirror("sda", "sdb")]);
  reply.topology!.cache = [leaf("nvme0n1")];
  expect(translate(reply).toleratesFailures).toBe(1);
});

test("a healthy pool has no problem and shows its disks and last check", () => {
  const result = translate(pool("fast", [mirror("sda", "sdb")]));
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
    status_code: "FAULTED_DEV_R",
  });
  const result = translate(reply);
  expect(result.condition).toBe("degraded");
  expect(result.problem).toBe("Disk sdb in pool fast has failed");
  expect(result.advice).toBe("Replace the disk.");
  expect(result.toleratesFailures).toBe(0);
  expect(result.disks.map((entry) => entry.condition)).toEqual([
    "healthy",
    "failed",
  ]);
});

test("a missing disk doesn't take the name of the disk that now has its letter", () => {
  const missing = { ...leaf("sda", "UNAVAIL"), guid: "guid-old" };
  const reply = pool("fast", [group("MIRROR", [leaf("sda"), missing])], {
    status: "DEGRADED",
  });
  const names = translate(reply).disks.map((entry) => entry.name);
  expect(names).toEqual(["sda", "Missing disk"]);
});

// TrueNAS calls a pool "healthy" while it rebuilds: `__warning_statuses` in py-libzfs.
test("a rebuild is not healthy, and the new disk doesn't count until it is done", () => {
  const replacing = group("REPLACING", [leaf("sdb", "UNAVAIL"), leaf("sdc")]);
  const data = [group("MIRROR", [leaf("sda"), replacing])];
  const during = translate(
    pool("fast", data, {
      status: "DEGRADED",
      status_code: "RESILVERING",
      scan: resilver,
    }),
  );
  expect(during.toleratesFailures).toBe(0);
  expect(during.condition).toBe("degraded");
  expect(during.problem).toContain("45% done");
  expect(during.checkedAt).toBeUndefined();

  const attached = pool("fast", [mirror("sda", "sdb")], { scan: resilver });
  expect(translate(attached).toleratesFailures).toBe(0);
});

test("another disk that fails during a rebuild is named", () => {
  const replacing = group("REPLACING", [leaf("sdb", "UNAVAIL"), leaf("sdf")]);
  const others = [leaf("sda"), leaf("sdc", "FAULTED"), leaf("sdd")];
  const result = translate(
    pool("fast", [group("RAIDZ2", [replacing, ...others])], {
      status: "DEGRADED",
      status_code: "RESILVERING",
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
  const checkedAt = (scan: PoolReply["scan"]) =>
    translate(pool("fast", [leaf("sda")], { scan })).checkedAt;
  const none = { state: null, end_time: null, percentage: null };
  expect(checkedAt({ ...none, function: null })).toBeNull();
  expect(checkedAt({ ...resilver, state: "FINISHED" })).toBeUndefined();
});

test("a disk with errors is named although the pool still works", () => {
  const suspect = leaf("sda");
  suspect.stats = { size: 1e12, checksum_errors: 12 };
  const reply = pool("fast", [group("MIRROR", [suspect, leaf("sdb")])], {
    healthy: false,
    status_code: "FAILING_DEV",
  });
  const result = translate(reply);
  expect(result.condition).toBe("degraded");
  expect(result.problem).toContain("Disk sda in pool fast had read");
  expect(result.advice).toBe(
    "Check the cable of sda. Replace the disk if the errors come back.",
  );

  const other = leaf("sdb");
  other.stats = { size: 1e12, read_errors: 3 };
  const both = pool("fast", [group("MIRROR", [suspect, other])], {
    healthy: false,
    status_code: "FAILING_DEV",
  });
  expect(translate(both).advice).toBe(
    "Check the cables of sda and sdb. Replace a disk if its errors come back.",
  );
});

test("a pool that isn't there has failed", () => {
  const reply = pool("fast", [], {
    status: "OFFLINE",
    healthy: false,
    status_code: null,
    scan: null,
    topology: null,
  });
  expect(translate(reply)).toMatchObject({
    condition: "failed",
    toleratesFailures: 0,
    disks: [],
  });
});
