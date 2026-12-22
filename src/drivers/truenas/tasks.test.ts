import { expect, test } from "bun:test";
import { openTestDatabase } from "../../core/test-database.ts";
import { createTaskWatch, type TaskReplies } from "./tasks.ts";

const now = Date.parse("2026-06-15T12:00:00Z");
const hours = 3_600_000;
const days = 24 * hours;
const ago = (ms: number) => ({ $date: now - ms });
const nightly = { minute: "0", hour: "3", dom: "*", month: "*", dow: "*" };

type Cloud = TaskReplies["cloudBackups"][number];
const cloud = (job: Cloud["job"], changes: Partial<Cloud> = {}): Cloud => ({
  id: 3,
  description: "Photos",
  enabled: true,
  locked: false,
  schedule: nightly,
  job,
  ...changes,
});
const replication = (
  state: TaskReplies["replications"][number]["state"],
): TaskReplies["replications"][number] => ({
  id: 4,
  name: "To the cellar",
  enabled: true,
  auto: true,
  direction: "PUSH",
  transport: "SSH",
  target_dataset: "cellar/copy",
  schedule: null,
  restrict_schedule: null,
  periodic_snapshot_tasks: [{ schedule: nightly }],
  state,
});
const snapshot = (
  changes: Partial<TaskReplies["snapshots"][number]>,
): TaskReplies["snapshots"][number] => ({
  id: 5,
  dataset: "fast/apps",
  enabled: true,
  allow_empty: true,
  schedule: nightly,
  state: { state: "FINISHED", datetime: ago(9 * hours) },
  ...changes,
});

const newWatch = (database = openTestDatabase()) =>
  createTaskWatch(database, "truenas:home-server");

function check(tasks: Partial<TaskReplies>, watch = newWatch(), at = now) {
  const replies = {
    snapshots: [],
    replications: [],
    cloudBackups: [],
    cloudSyncs: [],
    ...tasks,
  };
  return watch(replies, "Europe/Berlin", at);
}

test("a cloud backup that waits behind another one for two weeks is reported", () => {
  const waiting = cloud({ state: "WAITING", time_started: ago(14 * days) });
  expect(check({ cloudBackups: [waiting] })).toEqual([
    {
      id: "cloud_backup/3/waiting",
      level: "critical",
      title: 'Cloud backup "Photos" has been waiting to start for 14 days',
      text: "Stop the task that blocks it in TrueNAS, then run it again.",
      since: "2026-06-01T12:00:00.000Z",
    },
  ]);
});

test("a short wait is normal", () => {
  const waiting = cloud({ state: "WAITING", time_started: ago(2 * hours) });
  expect(check({ cloudBackups: [waiting] })).toEqual([]);
});

test("a running backup is stuck only when its progress stops", () => {
  const watch = newWatch();
  const at = (percent: number) => ({
    cloudBackups: [
      cloud({
        state: "RUNNING",
        time_started: ago(0),
        progress: { percent, description: "" },
      }),
    ],
  });
  expect(check(at(1), watch)).toEqual([]);
  expect(check(at(2), watch, now + 5 * hours)).toEqual([]);
  expect(check(at(2), watch, now + 10 * hours)).toEqual([]);
  const [alert] = check(at(2), watch, now + 12 * hours);
  expect(alert).toMatchObject({
    title: 'Cloud backup "Photos" has made no progress for 7 hours',
    level: "warning",
  });
  expect(alert?.text).toBe("Stop it in TrueNAS, then run it again.");
});

test("a backup that has run for two weeks is reported even right after a restart", () => {
  const running = cloud({ state: "RUNNING", time_started: ago(14 * days) });
  const [alert] = check({ cloudSyncs: [running] });
  expect(alert?.title).toContain("running for 14 days");
});

test("a failed backup says why, without the code", () => {
  const failed = cloud({
    state: "FAILED",
    time_started: ago(9 * hours),
    time_finished: ago(8 * hours),
    error: "[EFAULT] Wrong password for the repository\nmore",
  });
  expect(check({ cloudBackups: [failed] })).toEqual([
    {
      id: "cloud_backup/3/failed",
      level: "critical",
      title: 'Cloud backup "Photos" failed',
      text: "Wrong password for the repository.",
      since: "2026-06-15T04:00:00.000Z",
      sameAs: "CloudBackupTaskFailed/3",
      failedAt: now - 8 * hours,
    },
  ]);
});

test("a backup of a locked folder can't run", () => {
  const done = { state: "SUCCESS", time_started: ago(9 * hours) };
  const [alert] = check({ cloudBackups: [cloud(done, { locked: true })] });
  expect(alert?.title).toBe(
    'Cloud backup "Photos" can\'t run because its folder is locked',
  );
});

test("a task that missed two scheduled runs is reported", () => {
  const at = (age: number) =>
    check({
      cloudBackups: [cloud({ state: "SUCCESS", time_started: ago(age) })],
    });
  // The last one was at 03:00 in Berlin, 11 hours ago.
  expect(at(11 * hours)).toEqual([]);
  expect(at(35 * hours)).toEqual([]);
  expect(at(59 * hours)[0]).toMatchObject({
    title: 'Cloud backup "Photos" hasn\'t run for 2 days',
    level: "warning",
  });
});

test("a task that never runs is reported once two runs should have happened", () => {
  const watch = newWatch();
  const never = { cloudBackups: [cloud(null)] };
  expect(check(never, watch)).toEqual([]);
  expect(check(never, watch, now + 20 * hours)).toEqual([]);
  expect(check(never, watch, now + 41 * hours)[0]?.title).toBe(
    'Cloud backup "Photos" never ran',
  );
});

test("a task that was off, or had another schedule, missed nothing during that time", () => {
  const job = { state: "SUCCESS", time_started: ago(40 * days) };
  const monthly = { ...nightly, dom: "1", month: "1" };
  for (const changes of [{ enabled: false }, { schedule: monthly }]) {
    const watch = newWatch();
    expect(check({ cloudBackups: [cloud(job, changes)] }, watch)).toEqual([]);
    const on = { cloudBackups: [cloud(job)] };
    expect(check(on, watch)).toEqual([]);
    expect(check(on, watch, now + 20 * hours)).toEqual([]);
    expect(check(on, watch, now + 41 * hours)[0]?.title).toBe(
      'Cloud backup "Photos" hasn\'t run for 41 days',
    );
  }
});

test("a schedule that Bun can't read doesn't end the watch on the other tasks", () => {
  const lastDay = snapshot({ schedule: { ...nightly, dom: "L" } });
  const running = cloud({ state: "RUNNING", time_started: ago(14 * days) });
  expect(check({ snapshots: [lastDay], cloudBackups: [running] })).toHaveLength(
    1,
  );
});

test("disabled tasks are left alone", () => {
  const job = { state: "FAILED", time_started: ago(90 * days), error: "x" };
  expect(check({ cloudBackups: [cloud(job, { enabled: false })] })).toEqual([]);
});

test("a replication that is on hold or waits is reported", () => {
  const held = replication({
    state: "HOLD",
    datetime: ago(hours),
    reason: "Source dataset is locked.",
  });
  expect(check({ replications: [held] })[0]).toMatchObject({
    title: 'Backup copy "To the cellar" is on hold',
    text: "Source folder is locked.",
  });

  // TrueNAS renews the date of a waiting replication each time its schedule comes around.
  const watch = newWatch();
  const waiting = (at: number) =>
    check(
      {
        replications: [
          replication({ state: "WAITING", datetime: { $date: at } }),
        ],
      },
      watch,
      at,
    );
  expect(waiting(now)).toEqual([]);
  expect(waiting(now + 7 * hours)[0]?.title).toContain("has been waiting");
});

test("snapshots outside their time window are not missing", () => {
  const officeHours = {
    ...nightly,
    minute: "0",
    hour: "*",
    begin: "08:00",
    end: "12:00",
  };
  // 14:00 in Berlin. The last snapshot was at 12:00, and the next one is due tomorrow.
  const fine = snapshot({
    schedule: officeHours,
    state: { state: "FINISHED", datetime: ago(2 * hours) },
  });
  expect(check({ snapshots: [fine] })).toEqual([]);

  const old = { state: "FINISHED", datetime: ago(26 * hours) };
  const late = snapshot({ schedule: officeHours, state: old });
  expect(check({ snapshots: [late] })[0]?.title).toBe(
    'Snapshot task "fast/apps" hasn\'t run for 26 hours',
  );
  // Without empty snapshots, an old date only means that nothing changed.
  expect(check({ snapshots: [{ ...late, allow_empty: false }] })).toEqual([]);
});

test("a restart of the den doesn't forget since when a backup is stuck", () => {
  const database = openTestDatabase();
  const at = (time: number) => ({
    cloudBackups: [
      cloud({
        state: "RUNNING",
        time_started: ago(0),
        progress: { percent: 2 },
      }),
    ],
    replications: [
      replication({ state: "WAITING", datetime: { $date: time } }),
    ],
  });
  expect(check(at(now), newWatch(database))).toEqual([]);
  const later = now + 7 * hours;
  const found = check(at(later), newWatch(database), later);
  expect(found.map(({ title }) => title)).toEqual([
    'Backup copy "To the cellar" has been waiting to start for 7 hours',
    'Cloud backup "Photos" has made no progress for 7 hours',
  ]);
});
