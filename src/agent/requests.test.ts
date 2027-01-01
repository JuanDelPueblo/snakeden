import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job, Request } from "./protocol.ts";
import {
  type HandledRequest,
  type Machine,
  Requests,
  runJob,
} from "./requests.ts";
import { NeedsAgreement } from "./machine-backups.ts";
import { JobStore } from "./store.ts";
import { AgentProblem, type SystemUpdater } from "./system.ts";
import { until } from "./test-den.ts";

const bootId = "11111111-1111-4111-8111-111111111111";
const update: Request = { kind: "install-update", seen: "next" };
const fresh = { fresh: true };

let folder: string;
let jobs: JobStore;
let done: string[];
let updater: SystemUpdater;
let machine: Machine;
let held: string[];
/** Apps whose change waits for the test. */
let changing: Record<string, PromiseWithResolvers<void>>;
const stops: (() => Promise<void>)[] = [];

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "agent-jobs-"));
  jobs = new JobStore(folder);
  done = [];
  held = [];
  changing = {};
  updater = {
    findUpdates: async () => ({}),
    async install(seen, step) {
      step("Downloading the new version");
      done.push(`install ${seen}`);
    },
    restartNeededSince: async () => undefined,
    previous: async () => undefined,
    goBack: async (seen) => void done.push(`go back ${seen}`),
    triedAt: () => undefined,
    lostDownload: async () => undefined,
    download: async () => {},
    switchTo: async (version) => void done.push(`switch to ${version}`),
    resume: async () => void done.push("resume"),
  };
  machine = {
    dns: { pause: async (isPaused) => void done.push(`pause ${isPaused}`) },
    bootId,
    updater,
    report: async (findUpdates) => void done.push(`report ${findUpdates}`),
    testDisk: async (disk, length) => void done.push(`test ${disk} ${length}`),
    restart: async () => void done.push("restart"),
    replaceProgram: async () => void done.push("replace"),
    leave: async () => void done.push("leave"),
    tellSealed: (id, { text }) => void done.push(`sealed ${id} ${text}`),
    apps: {
      check: async () => void done.push("check"),
      findNewer: async () => void done.push("find newer"),
      isWaiting: (app) => app === "waiting",
      stopJob: async (app, job) => void done.push(`stop ${app} ${job}`),
      readJobLog: async () => [],
      change: async (request, step) => {
        step(`Changing ${request.app}`);
        done.push(`change ${request.app}`);
        await changing[request.app]?.promise;
        return `${request.app} is new`;
      },
      hold: async () => () => {},
      canMakeSpace: async () => true,
      makeSpace: async () => "2 old images",
      seal: async ({ values }) => ({ text: `${values[0]!.name}=ENC[]` }),
      endingOf: async ({ app }) =>
        app === "wiki"
          ? { status: "succeeded", note: "It went well." }
          : {
              status: "failed",
              problem: "The version before runs again.",
              step: "Going back to the version before",
              recovery: { failedAt: "Starting the app", status: "succeeded" },
            },
    },
    tellJobLog: (id) => void done.push(`job log ${id}`),
    downloads: {
      async run({ seen }) {
        done.push(`download ${seen}`);
        await changing[seen]?.promise;
      },
      hold: async () => {
        changing.download?.reject(new AgentProblem("Stopped."));
        return () => {};
      },
    },
    showFile: async (file) => `+${file}`,
    tellFileChange: (id, diff) => void done.push(`changed ${id} ${diff}`),
    tellListed: (id) => void done.push(`listed ${id}`),
    tellEntries: (id) => void done.push(`entries ${id}`),
    tellVmCopies: (id) => void done.push(`vm copies ${id}`),
    tellPlaces: (id) => void done.push(`places ${id}`),
    tellSealedBackup: (id) => void done.push(`sealed backup ${id}`),
    backups: {
      async work({ kind, target }, step) {
        step(`Working on ${target}`);
        done.push(`${kind} ${target}`);
        await changing[target]?.promise;
        return undefined;
      },
      stop: async (target) => void done.push(`stop ${target}`),
      list: async () => ({ targets: [] }),
      browse: async () => ({ entries: [] }),
      listVmCopies: async ({ vm }) => ({
        disk: `tank/vms/${vm}`,
        to: "vault/vms",
        copies: [],
      }),
      restoreVmCopy: async (request, step) => {
        const { vm, disk } = request;
        step(`Restoring ${vm}`);
        done.push(`restore ${vm} to ${disk}`);
        await changing[`vm:${vm}`]?.promise;
      },
      seal: async () => ({}),
      hold: async () => {
        held.push("hold");
        changing.drive?.reject(new AgentProblem("It was stopped."));
        return () => void held.push("let go");
      },
    },
    own: {
      forgetLook() {},
      change: async (request, step) => {
        const what = request.kind === "control-vm" ? request.vm : "machine";
        step(`Changing ${what}`);
        done.push(`change ${what}`);
        await changing[what]?.promise;
      },
      findPlaces: async () => ({
        pools: [],
        folders: [],
        isos: [],
        disks: [],
        owners: [],
      }),
      keep: async () => void done.push("keep"),
      changesNetwork: (seen) => seen === "network",
      endingOf: async ({ kind }) =>
        kind === "apply-machine"
          ? { status: "succeeded" }
          : { status: "failed", problem: "Look at the VM." },
    },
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
  void requests.settle();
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
  await first.requests.receive("one", update, fresh);
  await until(() => first.last("one")?.status === "running");
  expect(first.running.has("one")).toBe(true);
  await first.stop();

  const second = service(first.running);
  await runJob("one", { jobs, machine });
  second.running.delete("one");
  await until(() => second.last("one")?.status === "succeeded");
  expect(done).toEqual(["install next"]);
  expect(second.requests.list().map(({ id }) => id)).toEqual(["one"]);
});

test("the end of a job comes after the report that shows its effect, unless that hangs", async () => {
  const seen: (string | undefined)[] = [];
  const quick = service(new Set(), async (told) => {
    await Bun.sleep(10);
    seen.push(told.at(-1)?.status);
  });
  await quick.requests.receive("one", update, fresh);
  await until(() => quick.last("one")?.status === "running");
  await runJob("one", { jobs, machine });
  await until(() => quick.last("one")?.status === "succeeded");
  expect(seen).toEqual(["running"]);
  await quick.stop();

  const stuck = service(new Set(), () => new Promise(() => {}));
  await stuck.requests.receive("two", update, fresh);
  await runJob("two", { jobs, machine });
  await until(() => stuck.last("two")?.status === "succeeded");
});

test("a full disk is cleaned without a record, which comes when there is room", async () => {
  let isFull = true;
  const record = spyOn(jobs, "record");
  const real = JobStore.prototype.record.bind(jobs);
  record.mockImplementation((...given) => {
    if (isFull) throw new Error("ENOSPC: no space left on device");
    real(...given);
  });
  let cleaned = 0;
  machine.apps.canMakeSpace = async () => cleaned === 0;
  machine.apps.makeSpace = async (step) => {
    step("Removing old images");
    cleaned++;
    return "3 old snapshots";
  };
  const { requests, told } = service();
  await expect(requests.makeSpace()).rejects.toThrow("ENOSPC");
  expect(cleaned).toBe(1);
  expect(jobs.list()).toEqual([]);
  isFull = false;
  await requests.makeSpace();
  await requests.makeSpace();
  expect(cleaned).toBe(1);
  expect(jobs.list()).toMatchObject([
    { kind: "make-space", status: "succeeded", note: "3 old snapshots" },
  ]);
  await until(() => told.some(({ kind }) => kind === "make-space"));
});

test("the service starts although it can't write down what was interrupted", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  jobs.add("one", { kind: "back-up", target: "drive" }, true);
  const change = spyOn(jobs, "change").mockImplementation(() => {
    throw new Error("ENOSPC: no space left on device");
  });
  const { requests, last } = service();
  await requests.settle();
  change.mockRestore();
  // It ends as soon as there is room.
  await until(() => last("one")?.status === "failed");
  log.mockRestore();
});

test("does nothing twice", async () => {
  const { requests, told } = service();
  await requests.receive("one", update, fresh);
  await runJob("one", { jobs, machine });
  expect(await runJob("one", { jobs, machine })).toBe(false);
  await requests.receive("one", update, fresh);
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
  expect(done).toEqual(["install next", "test a short", "report true"]);
  expect(told.findLast(({ id }) => id === "look")).toEqual({
    id: "look",
    kind: "report",
    status: "succeeded",
  });
});

test("changes one thing at a time, and still reports meanwhile", async () => {
  const { requests, last } = service();
  await requests.receive("one", update, fresh);
  await requests.receive("two", { kind: "restart", bootId }, fresh);
  expect(last("two")).toMatchObject({ status: "failed", kind: "restart" });
  expect(last("two")!.problem).toContain("busy");
  await requests.receive("look", { kind: "report", findUpdates: false }, fresh);
  expect(last("look")?.status).toBe("succeeded");
  await runJob("one", { jobs, machine });
  await requests.receive("three", { kind: "restart", bootId }, fresh);
  await until(() => done.length === 3);
  expect(done).toEqual(["report false", "install next", "restart"]);
});

test("refuses a request that was held back", async () => {
  const { requests, last } = service();
  await requests.receive("late", { kind: "restart", bootId }, { fresh: false });
  await requests.receive("late-job", update, { fresh: false });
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
  await requests.receive("two", update, fresh);
  expect(last("two")?.status).toBe("failed");
  await ending;
  await until(() => done.length > 0);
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

test("confirms that it leaves before it does", async () => {
  const { requests, last } = service();
  await requests.receive("bye", { kind: "leave" }, fresh);
  const running = runJob("bye", { jobs, machine, farewellMs: 50 });
  await until(() => last("bye")?.status === "succeeded");
  expect(done).toEqual([]);
  await running;
  expect(done).toEqual(["leave"]);
});

test("a job whose process is gone has failed", async () => {
  const { requests, last, running } = service();
  await requests.receive("one", update, fresh);
  await until(() => last("one"));
  running.clear();
  const failed = await until(
    () => last("one")?.status === "failed" && last("one"),
  );
  expect(failed.problem).toContain("stopped before it was done");
  // Afterwards the next one can start.
  await requests.receive("two", update, fresh);
  await until(() => running.has("two"));
});

test("passes on why it failed, but no details of a surprise", async () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  updater.install = async () => {
    throw new AgentProblem("The disk is full.");
  };
  jobs.add("one", update, false);
  expect(await runJob("one", { jobs, machine })).toBe(false);
  expect(jobs.read("one")?.problem).toBe("The disk is full.");
  updater.install = async () => {
    throw new Error("ENOENT /secret");
  };
  jobs.add("two", update, false);
  await runJob("two", { jobs, machine });
  expect(jobs.read("two")?.problem).toContain("unexpected");
  // The text sends people to the log, so the log has to have it.
  expect(error).toHaveBeenCalledTimes(1);
  updater.install = async () => {
    throw new AgentProblem("");
  };
  jobs.add("three", update, false);
  await runJob("three", { jobs, machine });
  expect(jobs.read("three")?.problem).toContain("unexpected");
  expect(error).toHaveBeenCalledTimes(2);
  error.mockRestore();
});

const change = (app: string): Request & { kind: "app-action" } => ({
  ...{ kind: "app-action", app, action: "restart" },
});

test("several apps change at the same time, but each only once", async () => {
  const { requests, last, told } = service();
  for (const app of ["a", "b", "c", "d", "e"]) {
    changing[app] = Promise.withResolvers();
    await requests.receive(app, change(app), fresh);
  }
  await until(() => last("e")?.step === "Waiting until other apps are done");
  expect(done).toEqual(["change a", "change b", "change c", "change d"]);
  expect(await requests.receive("again", change("a"), fresh)).toBe(false);
  expect(last("again")?.problem).toStartWith("This app is still busy");
  expect(await requests.receive("system", update, fresh)).toBe(false);
  expect(last("system")?.problem).toStartWith("Apps are being changed");

  changing.b!.resolve();
  await until(() => done.includes("change e"));
  await until(() => last("b")?.status === "succeeded");
  expect(last("b")).toMatchObject({ app: "b", note: "b is new" });
  for (const app of ["a", "c", "d", "e"]) changing[app]!.resolve();
  await until(() => last("e")?.status === "succeeded");
  expect(told.filter(({ id }) => id === "again")).toHaveLength(1);
});

test("a build that waits for its turn doesn't keep its app from anything", async () => {
  const { requests, last } = service();
  const build = (app: string): HandledRequest => ({
    ...{ kind: "run-job", app, job: "build" },
  });
  for (const app of ["waiting", "building"]) {
    changing[app] = Promise.withResolvers();
    await requests.receive(app, build(app), fresh);
    await requests.receive(`${app}-too`, build(app), fresh);
  }
  expect(last("building-too")?.problem).toStartWith("This app is still busy");
  expect(last("waiting-too")?.problem).toBeUndefined();
  for (const app of ["waiting", "building"]) changing[app]!.resolve();
  await until(() => last("waiting-too")?.status === "succeeded");
});

test("no app changes while the machine does, also after a restart of the service", async () => {
  const first = service();
  await first.requests.receive("one", update, fresh);
  await until(() => first.running.has("one"));
  await first.requests.receive("two", change("wiki"), fresh);
  expect(first.last("two")?.problem).toStartWith("This machine is still busy");
  expect(held).toEqual(["hold"]);
  await first.stop();

  const second = service(first.running);
  await until(() => held.length === 2);
  expect(held).toEqual(["hold", "hold"]);
  await runJob("one", { jobs, machine });
  second.running.delete("one");
  await until(() => held.includes("let go"));
  await second.requests.receive("three", change("wiki"), fresh);
  await until(() => second.last("three")?.status === "succeeded");
});

test("tells how a change of an app ended that a restart has interrupted", async () => {
  jobs.add("one", change("wiki"), true);
  jobs.add("two", change("photos"), true);
  const { last, requests } = service();
  await until(() => last("two")?.status === "failed");
  expect(last("one")).toMatchObject({
    status: "succeeded",
    note: "It went well.",
  });
  expect(last("two")).toMatchObject({
    problem: "The version before runs again.",
    step: "Going back to the version before",
    recovery: { failedAt: "Starting the app", status: "succeeded" },
  });
  expect(done).toEqual([]);
  expect(requests.list().map(({ status }) => status)).toEqual([
    "succeeded",
    "failed",
  ]);
});

test("a secret is in no record", async () => {
  const { requests, told } = service();
  const seal: Request = {
    ...{ kind: "seal-secrets", app: "wiki", commit: "a".repeat(40) },
    values: [{ name: "PASSWORD", value: "hunter2 hunter2" }],
  };
  await requests.receive("one", seal, fresh);
  expect(done).toEqual(["sealed one PASSWORD=ENC[]"]);
  expect(told.at(-1)?.status).toBe("succeeded");
  expect(JSON.stringify([told, requests.list(), jobs.list()])).not.toContain(
    "hunter2",
  );
});

const apply = (seen = "look") => ({ kind: "apply-machine" as const, seen });
const stopVm = (vm: string) => ({
  ...{ kind: "control-vm" as const, vm, action: "stop" as const },
});

test("the machine changes next to its apps, but each VM only once at a time", async () => {
  const { requests, last } = service();
  changing.machine = Promise.withResolvers();
  changing.dev = Promise.withResolvers();
  await requests.receive("apply", apply(), fresh);
  await requests.receive("vm", stopVm("dev"), fresh);
  await requests.receive("other", stopVm("other"), fresh);
  await requests.receive("app", change("wiki"), fresh);
  await until(() => last("app")?.status === "succeeded");
  await until(() => last("other")?.status === "succeeded");
  expect(held).toEqual([]);
  expect(last("apply")).toMatchObject({ step: "Changing machine" });

  await requests.receive("again", apply(), fresh);
  expect(last("again")?.problem).toContain("already being applied");
  await requests.receive("same", stopVm("dev"), fresh);
  expect(last("same")?.problem).toContain("This VM is still busy");
  await requests.receive("update", update, fresh);
  expect(last("update")?.problem).toContain("This machine is still busy");

  changing.machine.resolve();
  changing.dev.resolve();
  await until(() => last("apply")?.status === "succeeded");
  await until(() => last("vm")?.status === "succeeded");
  await requests.receive("later", update, fresh);
  expect(last("later")?.status).not.toBe("failed");
});

test("no app changes while the network does", async () => {
  const { requests, last } = service();
  changing.wiki = Promise.withResolvers();
  await requests.receive("app", change("wiki"), fresh);
  await requests.receive("early", apply("network"), fresh);
  expect(last("early")?.problem).toContain("Apps are being changed");
  changing.wiki.resolve();
  await until(() => last("app")?.status === "succeeded");

  changing.machine = Promise.withResolvers();
  await requests.receive("apply", apply("network"), fresh);
  await until(() => held.length === 1);
  await requests.receive("late", change("wiki"), fresh);
  expect(last("late")?.problem).toContain("This machine is still busy");
  expect(held).toEqual(["hold"]);
  changing.machine.resolve();
  await until(() => last("apply")?.status === "succeeded");
  await until(() => held.at(-1) === "let go");
});

test("a change of the machine that was interrupted ends with what became of it", async () => {
  jobs.add("apply", apply(), true);
  jobs.add("vm", stopVm("dev"), true);
  const { last } = service();
  await until(() => last("apply") && last("vm"));
  expect(last("apply")).toMatchObject({ status: "succeeded" });
  expect(last("vm")).toMatchObject({
    ...{ status: "failed", problem: "Look at the VM." },
  });
});

const backUp = { kind: "back-up" as const, target: "drive" };

test("a backup ends when the system needs the machine, and nothing waits for it", async () => {
  const { requests, last, running } = service();
  changing.drive = Promise.withResolvers();
  await requests.receive("backup", backUp, fresh);
  await requests.receive("app", change("wiki"), fresh);
  await until(() => last("app")?.status === "succeeded");
  expect(last("backup")).toMatchObject({ step: "Working on drive" });
  await requests.receive("update", update, fresh);
  await until(() => running.has("update"));
  await until(() => last("backup")?.status === "failed");
  expect(last("backup")?.problem).toBe("It was stopped.");
  await requests.receive("late", backUp, fresh);
  expect(last("late")?.problem).toContain("still busy");
});

test("no update of the system interrupts somebody who restores files", async () => {
  const { requests, last } = service();
  changing.usb = Promise.withResolvers();
  const files = { backup: "00000001", path: "a/b" };
  const restore = { kind: "restore-files" as const, target: "usb", ...files };
  await requests.receive("files", restore, fresh);
  await requests.receive("update", update, fresh);
  expect(last("update")?.problem).toContain("still busy");
  await requests.receive("network", apply("network"), fresh);
  expect(last("network")?.problem).toContain("being restored");
  changing.usb.resolve();
  await until(() => last("files")?.status === "succeeded");
});

test("a VM restore blocks changes of its VM and system updates, and lists copies meanwhile", async () => {
  const { requests, last } = service();
  changing["vm:dev"] = Promise.withResolvers();
  const restore = {
    ...{ kind: "restore-vm-copy" as const, vm: "dev" },
    ...{
      source: "tank/vms/dev",
      to: "vault/vms",
      snapshot: "snakeden-copy-20260105T030000Z",
      guid: "42",
    },
    disk: "tank/vms/dev-new",
  };
  await requests.receive("vm-restore", restore, fresh);
  await until(() => last("vm-restore")?.step === "Restoring dev");
  await requests.receive("update", update, fresh);
  expect(last("update")?.problem).toContain("still busy");
  await requests.receive("network", apply("network"), fresh);
  expect(last("network")?.problem).toContain("being restored");
  await requests.receive("same-vm", stopVm("dev"), fresh);
  expect(last("same-vm")?.problem).toContain("This VM is still busy");
  await requests.receive("settings", apply(), fresh);
  expect(last("settings")?.problem).toContain("A VM disk is being restored");
  await requests.receive(
    "copies",
    { kind: "list-vm-copies", vm: "dev" },
    fresh,
  );
  await until(() => done.includes("vm copies copies"));
  expect(last("copies")?.status).toBe("succeeded");
  changing["vm:dev"].resolve();
  await until(() => last("vm-restore")?.status === "succeeded");
});

test("settings can't change while a VM disk is being restored", async () => {
  const { requests, last } = service();
  changing.machine = Promise.withResolvers();
  await requests.receive("settings", apply(), fresh);
  await until(() => last("settings")?.status === "running");
  const restore = {
    ...{ kind: "restore-vm-copy" as const, vm: "dev" },
    ...{
      source: "tank/vms/dev",
      to: "vault/vms",
      snapshot: "snakeden-copy-20260105T030000Z",
      guid: "42",
    },
    disk: "tank/vms/dev-new",
  };
  await requests.receive("restore", restore, fresh);
  expect(last("restore")?.problem).toContain(
    "The settings of this machine are still being applied",
  );
  changing.machine.resolve();
  await until(() => last("settings")?.status === "succeeded");
});

test("a VM restore that a restart has ended says so", async () => {
  const restore = {
    ...{ kind: "restore-vm-copy" as const, vm: "dev" },
    ...{
      source: "tank/vms/dev",
      to: "vault/vms",
      snapshot: "snakeden-copy-20260105T030000Z",
      guid: "42",
    },
    disk: "tank/vms/dev-new",
  };
  jobs.add("lost-vm-restore", restore, true);
  service();
  await until(() => jobs.read("lost-vm-restore")?.status === "failed");
  expect(jobs.read("lost-vm-restore")?.problem).toContain(
    "so this was stopped",
  );
});

test("a backup that a restart has ended says so, and a long one stays in the list", async () => {
  jobs.add("lost", backUp, true);
  const { requests, last } = service();
  // The first report has it.
  await until(() => jobs.read("lost")?.status === "failed");
  expect(jobs.read("lost")?.problem).toContain("so this was stopped");

  changing.drive = Promise.withResolvers();
  await requests.receive("long", backUp, fresh);
  for (let i = 0; i < 25; i++) {
    await requests.receive(`app-${i}`, change(`wiki-${i}`), fresh);
    await until(() => last(`app-${i}`)?.status === "succeeded");
    await requests.receive(`read-${i}`, { kind: "check-apps" }, fresh);
  }
  const list = requests.list();
  expect(list).toHaveLength(20);
  expect(list.some(({ id }) => id === "long")).toBe(true);
  changing.drive.resolve();
});

test("a backup that isn't whole asks before anything changes", async () => {
  machine.apps.change = async () => {
    throw new NeedsAgreement(
      "One file is missing.",
      "One file is missing. Hm.",
    );
  };
  const { requests, last } = service();
  const from = { target: "usb", backup: "00000001", version: "now" as const };
  const request = { kind: "restore-app" as const, app: "wiki", ...from };
  await requests.receive("one", request, fresh);
  await until(() => last("one")?.status === "failed");
  expect(last("one")).toMatchObject({
    ...{ asks: "One file is missing.", problem: "One file is missing. Hm." },
  });
});

test("a start that takes long doesn't lose what was interrupted", async () => {
  jobs.add("app", change("wiki"), true);
  jobs.add("own", apply(), true);
  const requests = new Requests({
    ...{ jobs, machine, tell() {}, timing: { watchMs: 2, lostMs: 10 } },
    runner: { start: async () => {}, isRunning: async () => false },
  });
  const stopping = new AbortController();
  const watching = requests.watch(stopping.signal);
  stops.push(async () => {
    stopping.abort();
    await watching;
  });
  // The pools are unlocked and the apps recover first.
  await Bun.sleep(60);
  expect(jobs.list().every(({ status }) => status === "running")).toBe(true);
  await requests.settle();
  expect(jobs.read("app")).toMatchObject({ note: "It went well." });
  expect(jobs.read("own")).toMatchObject({ status: "succeeded" });
});

test("a download goes on next to apps, and ends when the machine is needed", async () => {
  const service_ = service();
  changing.next = Promise.withResolvers();
  changing.download = changing.next;
  const seen = { kind: "download-update", seen: "next" } as const;
  await service_.requests.receive("download", seen, fresh);
  await until(() => done.includes("download next"));
  await service_.requests.receive("app", change("wiki"), fresh);
  await until(() => service_.last("app")?.status === "succeeded");
  expect(service_.last("download")?.status).toBe("running");

  await service_.requests.receive("two", update, fresh);
  await until(() => service_.running.has("two"));
  expect(service_.last("download")).toMatchObject({
    ...{ status: "failed", problem: "Stopped." },
  });
});

test("changes are kept at once, also while the machine changes", async () => {
  const { requests, last } = service();
  changing.machine = Promise.withResolvers();
  await requests.receive("apply", apply(), fresh);
  await requests.receive("keep", { kind: "keep-machine" }, fresh);
  await until(() => last("keep")?.status === "succeeded");
  expect(done).toContain("keep");
  expect(last("apply")?.status).toBe("running");
  changing.machine.resolve();
  await until(() => last("apply")?.status === "succeeded");
});
