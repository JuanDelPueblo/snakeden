import { expect, test } from "bun:test";
import { Operations } from "../../core/operations.ts";
import { LiveState } from "../../core/state.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import type { UpdatesReport } from "../../agent/protocol.ts";
import { adoptUpdates } from "./debian-updates.ts";
import type { Link } from "./link.ts";

type Update = NonNullable<UpdatesReport["history"]>[number];
const ago = (seconds: number) =>
  new Date(Date.now() - seconds * 1000).toISOString();

function setUp() {
  const database = openTestDatabase();
  const report = { updates: { history: [] as Update[] } };
  let tell = (_: "report") => {};
  const link = {
    ...{ id: "garage", name: "Garage", report },
    moveDate: (date: string) => date,
    listen: (listener: typeof tell) => ((tell = listener), () => {}),
  } as unknown as Link;
  return {
    /** A den that has just started. */
    start() {
      const state = new LiveState([], []);
      const operations = new Operations(database, state);
      adoptUpdates(link, { operations }, Date.now);
      return { operations, list: () => operations.page({}).operations, state };
    },
    say(...history: Update[]) {
      report.updates = { history };
      tell("report");
    },
  };
}

const update = (id: string, more: Partial<Update> = {}): Update => ({
  ...{ id, by: "debian", startedAt: ago(60), endedAt: ago(50), count: 1 },
  packages: [{ name: "sudo", from: "1", to: "2" }],
  ...more,
});

test("each update is in the history once, also for the next den", () => {
  const { start, say } = setUp();
  const den = start();
  const night = update("a");
  const failed = update("b", {
    ...{ by: "person", hasFailed: true, startedAt: ago(40), endedAt: ago(30) },
  });
  say(night, failed);
  say(night, failed);
  const next = start();
  say(night, failed);
  expect(next.list()).toEqual(den.list());
  expect(den.list()).toMatchObject([
    {
      ...{ status: "failed", from: "apt on Garage" },
      problem: expect.stringContaining("--fix-broken"),
    },
    {
      ...{ action: "install-updates", status: "succeeded", automatic: true },
      target: { kind: "machine", id: "garage", name: "Garage" },
      ...{ startedAt: night.startedAt, finishedAt: night.endedAt },
      packages: { changed: night.packages, count: 1 },
    },
  ]);
});

test("one that somebody has started here gets its packages, and isn't there twice", async () => {
  const { start, say } = setUp();
  const den = start();
  const end = Promise.withResolvers<void>();
  const operation = {
    ...{ title: "Install updates on Garage", action: "install-updates" },
    target: { kind: "machine" as const, id: "garage", name: "Garage" },
    timeoutMs: 60_000,
  };
  den.operations.start(operation, () => end.promise);
  const own = update("c", {
    ...{ by: "snakeden", startedAt: ago(0), endedAt: ago(0) },
  });
  say(own);
  expect(den.list()).toHaveLength(1);
  expect(den.list()[0]!.packages).toBeUndefined();
  end.resolve();
  await Bun.sleep(5);
  say(own);
  const packages = { changed: own.packages, count: 1 };
  expect(den.list()).toMatchObject([{ status: "succeeded", packages }]);
  expect(den.state.read().operations).toMatchObject([{ packages }]);

  // The next den knows it from the database.
  const next = start();
  say(own);
  expect(next.list()).toHaveLength(1);
});

test("one from the command line of the machine, or from long before, has its own entry", () => {
  const { start, say } = setUp();
  const den = start();
  say(
    update("d", { by: "snakeden", startedAt: ago(9000), endedAt: ago(8990) }),
  );
  expect(den.list()).toMatchObject([{ status: "succeeded" }]);
  expect(den.list()[0]).not.toHaveProperty("from");
});

test("a machine can't fill the history", () => {
  const { start, say } = setUp();
  const den = start();
  for (let i = 0; i < 100; i++) say(update(`many-${i}`));
  expect(den.list()).toHaveLength(40);
});
