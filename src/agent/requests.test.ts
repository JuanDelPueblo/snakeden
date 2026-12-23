import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job, Request } from "./protocol.ts";
import { type Machine, Requests, runJob } from "./requests.ts";
import { JobStore } from "./store.ts";
import { HelperProblem, type SystemUpdater } from "./system.ts";
import { until } from "./test-den.ts";

const bootId = "11111111-1111-4111-8111-111111111111";
const updates: Request = { kind: "install-updates", seen: "list-1" };
const fresh = { fresh: true };

let folder: string;
let jobs: JobStore;
let done: string[];
let updater: SystemUpdater;
let machine: Machine;
const stops: (() => Promise<void>)[] = [];

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "helper-jobs-"));
  jobs = new JobStore(folder);
  done = [];
  updater = {
    kind: "packages",
    findUpdates: async () => ({
      id: "none",
      count: 0,
      securityCount: 0,
      items: [],
    }),
    async install(seen, step) {
      step("Installing 12 updates");
      done.push(`install ${seen}`);
    },
    restartNeededSince: async () => undefined,
  };
  machine = {
    bootId,
    updater: async () => updater,
    report: async (findUpdates) => void done.push(`report ${findUpdates}`),
    testDisk: async (disk, length) => void done.push(`test ${disk} ${length}`),
    restart: async () => void done.push("restart"),
    replaceProgram: async () => void done.push("replace"),
    updatePeriphery: async () => void done.push("update Periphery"),
    removePeriphery: async () => void done.push("remove Periphery"),
    leave: async () => void done.push("leave"),
  };
});
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  rmSync(folder, { recursive: true });
});

/** The service. The processes of its jobs only run when the test says so. */
function service(
  running = new Set<string>(),
  finished?: (told: Job[]) => Promise<void>,
) {
  const told: Job[] = [];
  const requests = new Requests({
    jobs,
    machine,
    runner: {
      start: async (id) => void running.add(id),
      isRunning: async (id) => running.has(id),
    },
    tell: (job) => told.push(structuredClone(job)),
    finished: finished && (() => finished(told)),
    timing: { farewellMs: 30, watchMs: 2, lostMs: 40, reportMs: 100 },
  });
  const stopping = new AbortController();
  const watching = requests.watch(stopping.signal);
  const stop = async () => {
    stopping.abort();
    await watching;
  };
  stops.push(stop);
  const last = (id: string) => told.findLast((job) => job.id === id);
  return { requests, told, last, running, stop };
}

test("a job outlives the service that started it", async () => {
  const first = service();
  await first.requests.receive("one", updates, fresh);
  await until(() => first.last("one")?.status === "running");
  expect(first.running.has("one")).toBe(true);
  await first.stop();

  const second = service(first.running);
  await runJob("one", { jobs, machine });
  second.running.delete("one");
  await until(() => second.last("one")?.status === "succeeded");
  expect(done).toEqual(["install list-1"]);
  expect(second.requests.list().map(({ id }) => id)).toEqual(["one"]);
});

test("the end of a job comes after the report that shows its effect, unless that hangs", async () => {
  const seen: (string | undefined)[] = [];
  const quick = service(new Set(), async (told) => {
    await Bun.sleep(10);
    seen.push(told.at(-1)?.status);
  });
  await quick.requests.receive("one", updates, fresh);
  await until(() => quick.last("one")?.status === "running");
  await runJob("one", { jobs, machine });
  await until(() => quick.last("one")?.status === "succeeded");
  expect(seen).toEqual(["running"]);
  await quick.stop();

  const stuck = service(new Set(), () => new Promise(() => {}));
  await stuck.requests.receive("two", updates, fresh);
  await runJob("two", { jobs, machine });
  await until(() => stuck.last("two")?.status === "succeeded");
});

test("does nothing twice", async () => {
  const { requests, told } = service();
  await requests.receive("one", updates, fresh);
  await runJob("one", { jobs, machine });
  expect(await runJob("one", { jobs, machine })).toBe(false);
  await requests.receive("one", updates, fresh);
  await requests.receive("one", { kind: "leave" }, fresh);
  await requests.receive(
    "disk",
    { kind: "test-disk", disk: "a", length: "short" },
    fresh,
  );
  await requests.receive(
    "disk",
    { kind: "test-disk", disk: "a", length: "short" },
    fresh,
  );
  await requests.receive("look", { kind: "report", findUpdates: true }, fresh);
  await requests.receive("look", { kind: "report", findUpdates: true }, fresh);
  expect(done).toEqual(["install list-1", "test a short", "report true"]);
  expect(told.at(-1)).toEqual({
    id: "look",
    kind: "report",
    status: "succeeded",
  });
});

test("changes one thing at a time, and still reports meanwhile", async () => {
  const { requests, last } = service();
  await requests.receive("one", updates, fresh);
  await requests.receive("two", { kind: "restart", bootId }, fresh);
  expect(last("two")).toMatchObject({ status: "failed", kind: "restart" });
  expect(last("two")!.problem).toContain("busy");
  await requests.receive("look", { kind: "report", findUpdates: false }, fresh);
  expect(last("look")?.status).toBe("succeeded");
  await runJob("one", { jobs, machine });
  await requests.receive("three", { kind: "restart", bootId }, fresh);
  expect(done).toEqual(["report false", "install list-1", "restart"]);
});

test("refuses a request that was held back", async () => {
  const { requests, last } = service();
  await requests.receive("late", { kind: "restart", bootId }, { fresh: false });
  await requests.receive("late-job", updates, { fresh: false });
  expect(last("late")).toEqual({
    id: "late",
    kind: "restart",
    status: "failed",
    problem: "This request took too long to arrive. Try again.",
  });
  expect(jobs.list()).toEqual([]);
  expect(done).toEqual([]);
});

test("tells the den before it restarts, and only restarts the start that was seen", async () => {
  const { requests, last } = service();
  const ending = requests.receive("one", { kind: "restart", bootId }, fresh);
  await until(() => last("one")?.status === "succeeded");
  expect(done).toEqual([]);
  // Nothing may begin in the last moment.
  await requests.receive("two", updates, fresh);
  expect(last("two")?.status).toBe("failed");
  await ending;
  expect(done).toEqual(["restart"]);

  const other = service();
  await other.requests.receive(
    "three",
    { kind: "restart", bootId: bootId.replaceAll("1", "2") },
    fresh,
  );
  await until(() => other.last("three"));
  expect(done).toEqual(["restart"]);
});

test("confirms that it leaves when Periphery is gone, and before the rest", async () => {
  const { requests, last } = service();
  await requests.receive("bye", { kind: "leave" }, fresh);
  const running = runJob("bye", { jobs, machine, farewellMs: 50 });
  await until(() => last("bye")?.status === "succeeded");
  expect(done).toEqual(["remove Periphery"]);
  await running;
  expect(done).toEqual(["remove Periphery", "leave"]);
});

test("stays when Periphery can't be removed, and says why", async () => {
  machine.removePeriphery = async () => {
    throw new HelperProblem("Couldn't stop Periphery.");
  };
  const { requests, last } = service();
  await requests.receive("bye", { kind: "leave" }, fresh);
  expect(await runJob("bye", { jobs, machine, farewellMs: 1 })).toBe(false);
  await until(() => last("bye")?.status === "failed");
  expect(last("bye")!.problem).toBe("Couldn't stop Periphery.");
  expect(done).toEqual([]);
});

test("a job whose process is gone has failed", async () => {
  const { requests, last, running } = service();
  await requests.receive("one", updates, fresh);
  await until(() => last("one"));
  running.clear();
  const failed = await until(
    () => last("one")?.status === "failed" && last("one"),
  );
  expect(failed.problem).toContain("stopped before it was done");
  // Afterwards the next one can start.
  await requests.receive("two", updates, fresh);
  expect(running.has("two")).toBe(true);
});

test("passes on why it failed, but no details of a surprise", async () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  updater.install = async () => {
    throw new HelperProblem("The disk is full.");
  };
  jobs.add("one", updates, false);
  expect(await runJob("one", { jobs, machine })).toBe(false);
  expect(jobs.read("one")?.problem).toBe("The disk is full.");
  updater.install = async () => {
    throw new Error("ENOENT /secret");
  };
  jobs.add("two", updates, false);
  await runJob("two", { jobs, machine });
  expect(jobs.read("two")?.problem).toContain("unexpected");
  jobs.add("three", { kind: "go-back", seen: "x" }, false);
  await runJob("three", { jobs, machine });
  expect(jobs.read("three")?.problem).toContain("can't go back");
  error.mockRestore();
});
