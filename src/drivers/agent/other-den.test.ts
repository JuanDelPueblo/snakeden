import { expect, test } from "bun:test";
import { Operations } from "../../core/operations.ts";
import { LiveState } from "../../core/state.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import type { Job } from "../../agent/protocol.ts";
import type { Link } from "./link.ts";
import { adoptJobs } from "./other-den.ts";
import { past } from "./report.ts";

const hour = 3_600_000;
const iso = (at: number) => new Date(at).toISOString();

function setUp({ isShared = true, clockMs = 0 } = {}) {
  const database = openTestDatabase();
  let time = Date.now();
  let shift = clockMs;
  let tell = (_: "report") => {};
  const report = { jobs: [] as Job[] };
  const ends = new Map<string, () => void>();
  const link = {
    ...{ id: "garage", name: "Garage", isReady: true, apps: { apps: [] } },
    report,
    moveDate: (date: string) => past(date, shift),
    listen: (listener: typeof tell) => ((tell = listener), () => {}),
    follow: (id: string) => ({
      done: new Promise<void>((resolve) => ends.set(id, resolve)),
    }),
  } as unknown as Link;
  /** A den that has just started. */
  function start() {
    const state = new LiveState([], []);
    const operations = new Operations(database, state);
    adoptJobs(
      link,
      { operations },
      { role: "main", isShared: () => isShared, now: () => time },
    );
    return { list: () => state.read().operations, operations };
  }
  return {
    ...{ start, ends },
    wait: (ms: number) => void (time += ms),
    setClock: (ms: number) => void (shift = ms),
    say(...jobs: Job[]) {
      report.jobs = jobs;
      tell("report");
    },
  };
}

const stop = (id: string, more: Partial<Job> = {}): Job => ({
  ...{ id, kind: "app-action", action: "stop", app: "photos", den: "home" },
  status: "succeeded",
  startedAt: iso(Date.now() - 60_000),
  endedAt: iso(Date.now() - 58_000),
  ...more,
});

test("what a machine has done by itself about a full disk is in the history once", () => {
  const { start, say } = setUp({ isShared: false });
  const den = start();
  const job: Job = {
    ...{ id: "space", kind: "make-space", status: "succeeded" },
    ...{ startedAt: iso(Date.now() - 5000), endedAt: iso(Date.now() - 1000) },
  };
  // Nothing was there that could go.
  say(job);
  expect(den.list()).toEqual([]);
  const { den: _, ...asked } = stop("one", { note: "whatever" });
  say({ ...job, note: "3 old snapshots" }, asked);
  say({ ...job, note: "3 old snapshots" }, asked);
  expect(den.list()).toMatchObject([
    {
      ...{ action: "make-space", status: "succeeded" },
      target: { kind: "machine", id: "garage" },
      outcome:
        "Removed 3 old snapshots on Garage, because its disk was almost full",
    },
  ]);
  expect(den.list()[0]).not.toHaveProperty("from");
});

test("a den that was away learns whether a failed update was taken back", () => {
  const { start, say } = setUp();
  const den = start();
  const failedAt = "Waiting until it works";
  const step = "Going back to the version before";
  const job = stop("job", {
    kind: "deploy",
    status: "failed",
    step,
    recovery: { failedAt, status: "succeeded" },
  });
  say(job);
  const again = start();
  say(job);
  for (const history of [den.list(), again.list()]) {
    expect(history).toMatchObject([
      {
        status: "failed",
        appRecovered: true,
        steps: [
          { title: failedAt, status: "failed" },
          { title: step, status: "succeeded" },
        ],
      },
    ]);
  }
});

test("dates from a clock that is ahead don't put a change before all others", async () => {
  const { start, say, setClock } = setUp({ clockMs: -5 * hour });
  const den = start();
  const startedAt = iso(Date.now() + 5 * hour - 60_000);
  const job = stop("one", { startedAt, endedAt: iso(Date.now() + 5 * hour) });
  say(job);
  den.operations.start(
    {
      ...{ title: "Restart Wiki", action: "restart", timeoutMs: 1000 },
      target: { kind: "app", id: "home/wiki", name: "Wiki" },
    },
    async () => {},
  );
  await Bun.sleep(5);
  expect(den.list().map(({ title }) => title)).toEqual([
    ...["Restart Wiki", "Stop photos"],
  ]);
  const { id, startedAt: moved } = den.list()[1]!;
  expect(Math.abs(Date.now() - 60_000 - Date.parse(moved))).toBeLessThan(5000);

  // After a restart, the clock may seem to be a bit different.
  setClock(-5 * hour + 7000);
  const next = start();
  say(job);
  expect(next.list().filter((one) => one.id === id)).toHaveLength(1);
  expect(next.list()).toHaveLength(2);
});

test("a change that goes on while this den restarts is neither interrupted nor there twice", async () => {
  const { start, say, ends } = setUp();
  const first = start();
  const job = stop("one", { status: "running", endedAt: undefined });
  say(job);
  const { id } = first.list()[0]!;

  const second = start();
  expect(second.list()).toEqual([]);
  say(job);
  expect(second.list()).toMatchObject([
    { id, status: "running", from: "the home den", startedAt: job.startedAt },
  ]);
  expect(second.list()[0]).not.toHaveProperty("isElsewhere");
  ends.get("one")!();
  await Bun.sleep(5);
  expect(second.list()).toMatchObject([{ id, status: "succeeded" }]);
});

test("a machine can't fill the history with what no home den has asked for", () => {
  const many = (round: number) =>
    Array.from({ length: 20 }, (_, i) =>
      stop(`${round}-${i}`, { app: `a${round}-${i}`, status: "failed" }),
    );
  const alone = setUp({ isShared: false });
  const den = alone.start();
  alone.say(...many(0));
  expect(den.list()).toEqual([]);

  const { start, say, wait } = setUp();
  const { operations } = start();
  const count = () => {
    const { operations: page, more } = operations.page({});
    return more ? Infinity : page.length;
  };
  for (let round = 0; round < 50; round++) say(...many(round));
  expect(count()).toBe(40);
  // What didn't fit comes later, as long as the machine still has it.
  wait(hour);
  say(...many(99).slice(0, 5));
  expect(count()).toBe(45);
});
