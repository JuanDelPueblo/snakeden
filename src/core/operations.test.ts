import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { migrate } from "./database.ts";
import { Problem } from "./drivers.ts";
import { type NewOperation, Operations } from "./operations.ts";
import { LiveState } from "./state.ts";

function setUp(database = new Database(":memory:", { strict: true })) {
  migrate(database);
  const state = new LiveState([], []);
  const operations = new Operations(database, state);
  const latest = () => state.read().operations[0];
  return { database, operations, state, latest };
}

const restart = (id = "home/jellyfin", timeoutMs = 1000): NewOperation => ({
  title: "Restart Jellyfin",
  action: "restart",
  target: { kind: "app", id, name: "Jellyfin" },
  timeoutMs,
});

test("one target has one running operation, and other targets go on", async () => {
  const { operations, latest, state } = setUp();
  const { promise, resolve } = Promise.withResolvers<void>();
  operations.start(restart(), async (progress) => {
    progress.step("Stopping");
    await promise;
    progress.step("Starting");
  });

  let refusal: unknown;
  try {
    operations.start(restart(), async () => {});
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toBeInstanceOf(Problem);
  expect((refusal as Problem).status).toBe(409);
  expect((refusal as Problem).message).toContain("Restart Jellyfin");

  operations.start(restart("home/immich"), async () => {});
  operations.start(
    { ...restart(), target: { kind: "vm", id: "home/jellyfin", name: "x" } },
    async () => {},
  );
  resolve();
  await Bun.sleep(5);
  expect(state.read().operations.map(({ status }) => status)).toEqual(
    Array(3).fill("succeeded"),
  );
  expect(state.read().operations[2]?.steps).toEqual([
    { title: "Stopping", status: "succeeded" },
    { title: "Starting", status: "succeeded" },
  ]);

  operations.start(restart(), async () => {});
  expect(latest()?.status).toBe("running");
});

test("a check runs next to a change, and actual changes stay in line", async () => {
  const { operations, state } = setUp();
  const target = { kind: "machine" as const, id: "home", name: "Home" };
  const check = () => ({
    title: "Check the apps on Home",
    action: "check",
    target,
    timeoutMs: 1000,
  });
  const change = (title: string) => ({
    title,
    action: "go-back",
    target,
    timeoutMs: 1000,
  });
  const checkDone = Promise.withResolvers<void>();
  const firstDone = Promise.withResolvers<void>();
  const firstCheck = operations.start(check(), () => checkDone.promise);
  const firstChange = operations.start(
    change("Go back on Home"),
    () => firstDone.promise,
  );
  expect(() =>
    operations.start(change("Restart Home"), async () => {}),
  ).toThrow('"Go back on Home" is still running');
  expect(() => operations.start(check(), async () => {})).toThrow(
    '"Check the apps on Home" is still running',
  );
  expect(
    state.read().operations.filter(({ status }) => status === "running"),
  ).toHaveLength(2);

  // The end of a check must not release the change that still runs.
  checkDone.resolve();
  await Bun.sleep(5);
  expect(
    state.read().operations.find(({ id }) => id === firstCheck.id)?.status,
  ).toBe("succeeded");
  expect(() =>
    operations.start(change("Restart Home"), async () => {}),
  ).toThrow('"Go back on Home" is still running');
  expect(
    state.read().operations.find(({ id }) => id === firstChange.id)?.status,
  ).toBe("running");

  firstDone.resolve();
  await Bun.sleep(5);
  expect(
    state.read().operations.find(({ id }) => id === firstChange.id)?.status,
  ).toBe("succeeded");
  operations.start(change("Restart Home"), async () => {});
});

test.each([true, false])(
  "a failed update records recovery separately (restored %s)",
  async (restored) => {
    const { operations, latest } = setUp();
    const failedAt = "Checking the new version";
    const title = "Restoring the previous version";
    operations.start(
      { ...restart(), action: "update", title: "Update Jellyfin" },
      async (progress) => {
        progress.step(failedAt);
        progress.step(title, { recovery: { failedAt, status: "running" } });
        if (restored) {
          progress.step(title, { recovery: { failedAt, status: "succeeded" } });
          // The final job report repeats the last step with the failure of the overall update.
          progress.step(title, { recovery: { failedAt, status: "succeeded" } });
        }
        throw new Problem("The new version couldn't start.");
      },
    );
    await Bun.sleep(5);
    expect(latest()?.status).toBe("failed");
    expect(!!latest()?.appRecovered).toBe(restored);
    expect(latest()?.steps).toEqual([
      { title: failedAt, status: "failed" },
      { title, status: restored ? "succeeded" : "failed" },
    ]);
  },
);

test("the last report identifies a failed step even when the den missed it", async () => {
  const { operations, latest } = setUp();
  operations.start(restart(), async (progress) => {
    progress.step("Saving the data");
    progress.step("Restoring", {
      recovery: { failedAt: "Starting", status: "succeeded" },
    });
    throw new Problem("The new version couldn't start.");
  });
  await Bun.sleep(5);
  expect(latest()?.steps).toEqual([
    { title: "Saving the data", status: "succeeded" },
    { title: "Starting", status: "failed" },
    { title: "Restoring", status: "succeeded" },
  ]);
});

test("a failure frees the target and hides unexpected errors from people", async () => {
  const { operations, latest } = setUp();
  const log = spyOn(console, "error").mockImplementation(() => {});

  operations.start(restart(), async (progress) => {
    progress.step("Starting");
    throw new Problem("Jellyfin didn't start. Look at its logs.");
  });
  await Bun.sleep(5);
  expect(latest()).toMatchObject({
    status: "failed",
    problem: "Jellyfin didn't start. Look at its logs.",
    steps: [{ status: "failed" }],
  });
  expect(log).not.toHaveBeenCalled();

  operations.start(restart(), () => {
    throw new TypeError("undefined is not a function");
  });
  await Bun.sleep(5);
  expect(latest()?.problem).not.toContain("undefined");
  expect(log.mock.calls.join()).toContain("undefined is not a function");
  log.mockRestore();
});

test("an operation that takes too long says so, and still runs until it is done", async () => {
  const { operations, latest } = setUp();
  const { promise, resolve } = Promise.withResolvers<void>();
  operations.start(restart(undefined, 10), async (progress) => {
    await promise;
    progress.step("Starting");
  });
  await Bun.sleep(20);
  expect(latest()?.status).toBe("running");
  expect(latest()?.problem).toContain("longer than usual");
  // A second change on top of the first could break the app.
  expect(() => operations.start(restart(), async () => {})).toThrow(
    "still running",
  );

  resolve();
  await Bun.sleep(5);
  expect(latest()).toMatchObject({
    status: "succeeded",
    steps: [{ title: "Starting", status: "succeeded" }],
  });
  expect(latest()).not.toHaveProperty("problem");
  operations.start(restart(), async () => {});
});

test("a restart of the den marks what was running as interrupted", async () => {
  const first = setUp();
  first.operations.start(restart("done"), async () => {});
  await Bun.sleep(5);
  first.operations.start(restart(), (progress) => {
    progress.step("Stopping");
    return new Promise(() => {});
  });

  const second = setUp(first.database);
  expect(second.state.read().operations.map(({ status }) => status)).toEqual([
    "interrupted",
    "succeeded",
  ]);
  expect(second.latest()?.steps).toEqual([
    { title: "Stopping", status: "failed" },
  ]);
  // Nothing is left that would block the next try.
  second.operations.start(restart(), async () => {});
});

test("a den that restarts itself has not failed", async () => {
  const first = setUp();
  first.operations.start(restart(undefined, 5), (progress) => {
    progress.step("Restarting the app", { restartsDen: true });
    return new Promise(() => {});
  });
  await Bun.sleep(20);
  expect(first.latest()?.problem).toContain("longer than usual");
  const latest = setUp(first.database).latest();
  expect(latest?.status).toBe("succeeded");
  expect(latest?.finishedAt).toBeDefined();
  expect(latest?.problem).toBeUndefined();
});

test("a restart during recovery doesn't turn the failed update into a success", () => {
  const first = setUp();
  first.operations.start(restart(), (progress) => {
    progress.step("Installing the update", { restartsDen: true });
    progress.step("Going back", {
      restartsDen: true,
      recovery: { status: "succeeded" },
    });
    return new Promise(() => {});
  });
  expect(setUp(first.database).latest()).toMatchObject({
    status: "interrupted",
    steps: [{ status: "failed" }, { status: "succeeded" }],
  });
});

test("the history comes in pages, newest first, for one target or all", async () => {
  const { operations } = setUp();
  const ids: string[] = [];
  for (let i = 0; i < 60; i++) {
    ids.unshift(operations.start(restart(`app-${i}`), async () => {}).id);
  }
  await Bun.sleep(5);
  const first = operations.page({});
  const second = operations.page({ before: first.operations.at(-1)?.id });
  expect([first.more, second.more]).toEqual([true, false]);
  expect(
    [...first.operations, ...second.operations].map(({ id }) => id),
  ).toEqual(ids);

  const one = operations.page({ targetId: "app-7", targetKind: "app" });
  expect(one.operations).toHaveLength(1);
  const none = operations.page({ targetId: "app-7", targetKind: "vm" });
  expect(none.operations).toHaveLength(0);
});

test("the end of a change is saved later when the disk was full", async () => {
  const { database, state } = setUp();
  const operations = new Operations(database, state, 5);
  const log = spyOn(console, "error").mockImplementation(() => {});
  const { promise, resolve } = Promise.withResolvers<void>();
  operations.start(restart(), () => promise);
  database.run(
    `CREATE TEMP TRIGGER full BEFORE INSERT ON operations
    BEGIN SELECT RAISE(ABORT, 'full'); END`,
  );
  resolve();
  await Bun.sleep(30);
  expect(state.read().operations[0]?.status).toBe("succeeded");
  // Once is enough, however often it tries.
  expect(log).toHaveBeenCalledTimes(1);
  log.mockRestore();

  database.run("DROP TRIGGER full");
  await Bun.sleep(30);
  expect(setUp(database).latest()?.status).toBe("succeeded");
});

test("a change that fails because of a full disk says so", async () => {
  const { operations, latest } = setUp();
  const log = spyOn(console, "error").mockImplementation(() => {});
  operations.start(restart(), async () => {
    throw Object.assign(new Error("full"), { code: "SQLITE_FULL" });
  });
  await Bun.sleep(5);
  expect(latest()?.problem).toContain("disk is full");
  log.mockRestore();
});

test("an interrupted change is in the live state, however many newer ones there are", async () => {
  const first = setUp();
  const { id } = first.operations.start(restart("backup"), () => {
    return new Promise(() => {});
  });
  for (let i = 0; i < 25; i++) {
    first.operations.start(restart(`app-${i}`), async () => {});
  }
  await Bun.sleep(5);
  const { state } = setUp(first.database);
  expect(state.read().operations.find((one) => one.id === id)?.status).toBe(
    "interrupted",
  );
});

test("the next den goes on with a change whose driver knows how, and nobody disturbs it", async () => {
  const first = setUp();
  const never = new Promise<void>(() => {});
  const update = { ...restart(), context: { update: "12" } };
  first.operations.start(update, (progress) => {
    progress.step("Stopping");
    progress.continues?.("job-1");
    return never;
  });
  first.operations.start(restart("home/immich"), (progress) => {
    progress.continues?.("job-2");
    return never;
  });
  expect(JSON.stringify(first.latest())).not.toContain("job");

  const { operations, latest, state } = setUp(first.database);
  expect(state.read().operations.map(({ status }) => status)).toEqual([
    "running",
    "running",
  ]);
  expect(() => operations.start(restart(), async () => {})).toThrow("still");
  const known = operations.listUnfinished();
  expect(known).toMatchObject([
    { job: "job-1", context: { update: "12" }, target: update.target },
    { job: "job-2", context: {} },
  ]);
  operations.resume(
    known[0]!.id,
    async (progress) => progress.step("Starting"),
    1000,
  );
  operations.interruptRest();
  await Bun.sleep(5);
  expect(latest()?.status).toBe("interrupted");
  expect(state.read().operations[1]).toMatchObject({
    status: "succeeded",
    steps: [{ title: "Stopping" }, { title: "Starting" }],
  });
  expect(state.read().operations).toHaveLength(2);
});

test("a change that somebody has stopped is no failure", async () => {
  const { operations, latest } = setUp();
  const target = { kind: "backup" as const, id: "home/drive", name: "Drive" };
  const run = (action: string) => {
    const { promise, reject } = Promise.withResolvers<void>();
    operations.start(
      { title: "Something", action, target, timeoutMs: 1000 },
      (progress) => (progress.step("Copying"), promise),
    );
    return async () => {
      reject(new Problem("It ended."));
      await Bun.sleep(1);
      return latest();
    };
  };
  const end = run("back-up");
  operations.expectStop(target, ["back-up"]);
  const stopped = await end();
  expect(stopped).toMatchObject({
    ...{ status: "stopped", steps: [{ title: "Copying", status: "stopped" }] },
  });
  expect(stopped).not.toHaveProperty("problem");

  // What can't be stopped fails, and so does what somebody couldn't stop.
  const restoring = run("restore-machine");
  operations.expectStop(target, ["back-up"]);
  expect(await restoring()).toMatchObject({ status: "failed" });
  const going = run("back-up");
  operations.expectStop(target, ["back-up"])();
  expect(await going()).toMatchObject({
    ...{ status: "failed", problem: "It ended." },
  });
});

test("a step that the machine names again isn't shown twice", async () => {
  const { operations, latest } = setUp();
  operations.start(restart(), async (progress) => {
    progress.step("Stopping");
    progress.step("Stopping");
  });
  await Bun.sleep(1);
  expect(latest()?.steps).toHaveLength(1);
});
