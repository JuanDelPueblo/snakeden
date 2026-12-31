import { afterEach, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Problem, type Progress } from "../../core/drivers.ts";
import type { Operation } from "../../core/types.ts";
import { Inbox } from "../../features/notifications/inbox.ts";
import { Watcher } from "../../features/notifications/watcher.ts";
import type { Report } from "../../agent/protocol.ts";
import {
  newKeyPair,
  newNonce,
  releaseText,
  signText,
} from "../../agent/seal.ts";
import {
  appOn,
  bootA,
  bootB,
  greet,
  agentOf,
  type Identity,
  joinDen,
  readCommand,
  reportOf,
  type TestDen,
  testDen,
  until,
  untilState,
} from "./fake-agent.ts";
import { Link } from "./link.ts";
import { realPace } from "./pace.ts";
import { MachineStore } from "./store.ts";

const dens: TestDen[] = [];
const start = (...options: Parameters<typeof testDen>) => {
  const den = testDen(...options);
  dens.push(den);
  return den;
};
afterEach(async () => {
  for (const den of dens.splice(0)) await den.stop();
});

const id = "cloud-server";

function change(
  den: TestDen,
  action: string,
  run: (progress: Progress) => Promise<void>,
) {
  const { id: operationId } = den.den.operations.start(
    {
      title: action,
      action,
      target: { kind: "machine", id, name: "Cloud server" },
      timeoutMs: 60_000,
    },
    run,
  );
  const current = () =>
    den.den.state.read().operations.find((one) => one.id === operationId)!;
  return {
    current,
    async end(): Promise<Operation> {
      await until(() => current().status !== "running", `the end of ${action}`);
      return current();
    },
  };
}

const titles = ({ steps }: Operation) => steps.map(({ title }) => title);
const problemOf = (attempt: Promise<unknown>) =>
  attempt.then(
    () => "no problem",
    (error: unknown) => (error instanceof Problem ? error.message : error),
  );
const nobody: Progress = { step: () => {} };
const waiting: Report["updates"] = {
  available: { id: "next", from: "1", to: "2" },
};

const tellApps = (den: TestDen, ...apps: ReturnType<typeof appOn>[]): void =>
  den.tellApps({ connection: { state: "connected" }, apps });

test("a change shows each step once and goes on over a broken line", async () => {
  const den = start();
  const identity = await joinDen(den);
  const first = await agentOf(den, identity, { updates: waiting });
  const operation = change(den, "install", (progress) =>
    den.care.downloadUpdate(id, "next", progress),
  );
  const request = await first.request();
  expect(request.request).toEqual({ kind: "download-update", seen: "next" });
  first.job(request, { status: "running", step: "Downloading" });
  first.job(request, { status: "running", step: "Downloading" });
  await until(() => titles(operation.current()).includes("Downloading"));
  await first.leave();

  const second = await agentOf(den, identity, {
    updates: waiting,
    jobs: [
      {
        id: request.id,
        kind: "download-update",
        status: "running",
        step: "Preparing the new version",
      },
    ],
  });
  second.job(request, { status: "succeeded" });
  const end = await operation.end();
  expect(end.status).toBe("succeeded");
  expect(titles(end)).toEqual([
    "Looking for updates",
    "Downloading",
    "Preparing the new version",
  ]);
  // The den never sends it again.
  expect(second.requests).toEqual([]);
});

test("a change fails when its request got lost, failed, or the machine stays away", async () => {
  const den = start({ pace: { awayMs: 100 } });
  const identity = await joinDen(den);
  const install = () => problemOf(den.care.downloadUpdate(id, "next", nobody));

  let line = await agentOf(den, identity, { updates: waiting });
  let ended = install();
  await line.request();
  await line.leave();
  line = await agentOf(den, identity, { updates: waiting });
  expect(await ended).toBe("Cloud server didn't get the request. Try again.");

  ended = install();
  line.job(await line.request(), { status: "failed", problem: "No space." });
  expect(await ended).toBe("No space.");

  ended = install();
  await line.request();
  await line.leave();
  expect(await ended).toStartWith("The connection to Cloud server was lost.");
  expect(await install()).toBe(
    "Cloud server doesn't answer. Make sure that it's on, and try again.",
  );
});

test("each request names the last message that has arrived", async () => {
  const den = start();
  const line = await agentOf(den, await joinDen(den), { updates: waiting });
  line.send({ type: "alive" });
  line.send({ type: "alive" });
  line.tell({ updates: waiting, system: "AlmaLinux 11" });
  await until(() => den.machine(id)?.system?.name === "AlmaLinux 11");
  const ended = problemOf(den.care.downloadUpdate(id, "next", nobody));
  const request = await line.request();
  expect(request.after).toBe(line.sent());

  // Held back on the way, the agent sees that this is old. The den must not send it again.
  line.job(request, { status: "failed", problem: "Incus took too long." });
  expect(await ended).toBe("Incus took too long.");
  await Bun.sleep(20);
  expect(line.requests).toEqual([]);
});

test("nothing is sent when the person saw something else", async () => {
  const den = start();
  const line = await agentOf(den, await joinDen(den), {
    updates: waiting,
    previous: { id: "old-1", name: "1" },
    disks: [
      {
        id: "disk-1",
        name: "sda",
        sizeBytes: 1,
        kind: "hdd",
        condition: "healthy",
      },
    ],
  });
  tellApps(den, appOn(id, "Wiki"), appOn(id, "Old", "stopped"));
  const wiki = `${id}/wiki`;
  const { care } = den;
  const refused = {
    updates: care.downloadUpdate(id, "other", nobody),
    "a restart since then": care.restart(id, bootB, [wiki], nobody),
    "one app more": care.restart(id, bootA, [], nobody),
    "one app fewer": care.restart(id, bootA, [wiki, `${id}/old`], nobody),
    "another system": care.goBack(id, "old-0", nobody),
    "no such disk": care.testDisk(id, "disk-2", "short"),
    "a disk that can't": care.testDisk(id, "disk-1", "short"),
    "no new program": care.updateAgent(id, nobody),
    "no such machine": care.findUpdates("nothing"),
  };
  for (const [what, attempt] of Object.entries(refused)) {
    expect([what, await problemOf(attempt)]).not.toEqual([what, "no problem"]);
  }

  den.den.operations.start(
    {
      title: "Update Wiki",
      action: "update",
      target: { kind: "app", id: wiki, name: "Wiki" },
      timeoutMs: 1000,
    },
    () => Bun.sleep(30),
  );
  expect(await problemOf(care.restart(id, bootA, [wiki], nobody))).toBe(
    '"Update Wiki" is still running. Try again when it\'s done.',
  );
  await untilState(
    den,
    ({ operations }) => operations[0]?.status === "succeeded",
  );
  line.tell({
    updates: waiting,
    jobs: [{ id: "x", kind: "install-update", status: "running" }],
  });
  await Bun.sleep(20);
  expect(await problemOf(care.downloadUpdate(id, "next", nobody))).toStartWith(
    "Cloud server is still busy",
  );
  expect(line.requests).toEqual([]);

  // The machine ends its download by itself when something else needs it.
  line.tell({
    updates: waiting,
    jobs: [{ id: "x", kind: "download-update", status: "running" }],
  });
  await Bun.sleep(20);
  void problemOf(care.downloadUpdate(id, "next", nobody));
  await Bun.sleep(20);
  expect(line.requests).toHaveLength(1);
});

test("looking for updates and testing a disk end with the answer", async () => {
  const den = start();
  const line = await agentOf(den, await joinDen(den), {
    disks: [
      {
        id: "disk-1",
        name: "sda",
        sizeBytes: 1,
        kind: "hdd",
        condition: "healthy",
        canTest: true,
      },
    ],
  });
  const looked = den.care.findUpdates(id);
  const look = await line.request();
  expect(look.request).toEqual({ kind: "report", findUpdates: true });
  line.job(look, { status: "succeeded" });
  await looked;
  const tested = den.care.testDisk(id, "disk-1", "long");
  line.job(await line.request(), { status: "succeeded" });
  await tested;
});

test("installs the updates of Debian that the person saw, when the machine can", async () => {
  const den = start();
  const waiting = [
    {
      name: "bash",
      from: "5.2.37-2",
      to: "5.2.37-3",
      isSecurity: true as const,
    },
  ];
  const debian = { id: "seen", waiting, count: 1 };
  const line = await agentOf(den, await joinDen(den), { updates: { debian } });
  const install = (seen: string, progress = nobody) =>
    den.care.installUpdates(id, seen, progress);
  expect(await problemOf(install("seen"))).toBe(
    "SnakeDen can't install the updates of Cloud server.",
  );
  line.tell({ updates: { debian: { ...debian, canInstall: true } } });
  await untilState(
    den,
    ({ machines }) => !!machines[0]?.system?.updates?.debian?.canInstall,
  );
  expect(await problemOf(install("other"))).toContain("other updates by now");
  expect(line.requests).toEqual([]);
  const done = install("seen");
  const request = await line.request();
  expect(request.request).toEqual({ kind: "install-update", seen: "seen" });
  line.job(request, { status: "succeeded" });
  await done;
});

async function restarting(den: TestDen, ...apps: ReturnType<typeof appOn>[]) {
  const identity = await joinDen(den);
  const line = await agentOf(den, identity);
  tellApps(den, ...apps);
  const operation = change(den, "restart", (progress) =>
    den.care.restart(
      id,
      bootA,
      apps.map((app) => app.id),
      progress,
    ),
  );
  const request = await line.request();
  expect(request.request).toEqual({ kind: "restart", bootId: bootA });
  line.job(request, { status: "succeeded" });
  return { identity, line, operation, request };
}

test("a restart ends when the apps run again, not when old news says so", async () => {
  const den = start({ pace: { staleMs: 250, appsMs: 2000 } });
  const { identity, line, operation } = await restarting(
    den,
    appOn(id, "Wiki"),
    appOn(id, "Photos"),
  );
  await line.leave();
  await agentOf(den, { ...identity, run: newNonce() }, { bootId: bootB });
  await until(
    () =>
      titles(operation.current()).at(-1) === "Waiting until the apps run again",
  );

  // The machine was so quick that what watches the apps still has its old picture.
  tellApps(den, appOn(id, "Wiki"), appOn(id, "Photos"));
  await Bun.sleep(60);
  expect(operation.current().status).toBe("running");
  tellApps(den, appOn(id, "Wiki", "stopped"), appOn(id, "Photos"));
  await Bun.sleep(30);
  den.tellApps({ connection: { state: "failed", problem: "Gone." } });
  await Bun.sleep(250);
  expect(operation.current().status).toBe("running");
  // One was seen down, and the news about the other is new enough by now.
  tellApps(den, appOn(id, "Wiki"), appOn(id, "Photos"));
  expect((await operation.end()).status).toBe("succeeded");
  expect(new MachineStore(den.database).machines()[0]?.restarting).toBeNull();
});

test("a restart brings the update that the person saw, and nothing stops when it can't", async () => {
  const den = start();
  const line = await agentOf(den, await joinDen(den), { updates: waiting });
  const restart = (update: string) =>
    den.care.restart(id, bootA, [], nobody, update);
  expect(await problemOf(restart("other"))).toStartWith(
    "Another update has come out.",
  );
  const failing = problemOf(restart("next"));
  const refused = await line.request();
  expect(refused.request).toEqual({ kind: "install-update", seen: "next" });
  line.job(refused, { status: "failed", problem: "No space." });
  expect(await failing).toBe("No space.");

  const working = restart("next");
  const install = await line.request();
  line.job(install, { status: "succeeded" });
  const next = await line.request();
  expect(next.request).toEqual({ kind: "restart", bootId: bootA });
  line.job(next, { status: "failed", problem: "It stays." });
  expect(await problemOf(working)).toBe("It stays.");
  expect(line.requests).toEqual([]);
});

test("a machine goes to a version by its date, and shows what was changed on it", async () => {
  const den = start();
  const changedFiles = {
    files: [{ id: "a", path: "/etc/hosts", kind: "changed" as const }],
  };
  const line = await agentOf(den, await joinDen(den), {
    ...{ updates: { versions: ["20261212"] }, changedFiles },
  });
  expect(await problemOf(den.care.switchTo(id, "20261213", nobody))).toBe(
    "The version of December 13, 2026 isn't there anymore. Choose another one.",
  );
  const going = den.care.switchTo(id, "20261212", nobody);
  const request = await line.request();
  expect(request.request).toEqual({
    ...{ kind: "switch-system", version: "20261212" },
  });
  line.job(request, { status: "succeeded" });
  await going;

  expect(await problemOf(den.care.showFile(id, "b"))).toContain("as before");
  const showing = den.care.showFile(id, "a");
  const show = await line.request();
  expect(show.request).toEqual({ kind: "show-file", file: "a" });
  line.send({
    type: "file-change",
    id: show.id,
    diff: "@@ -1 +1 @@\n-a\n+b\n",
  });
  line.job(show, { status: "succeeded" });
  expect(await showing).toContain("+b");
});

test("a restart names the apps that don't come back", async () => {
  const den = start({ pace: { appsMs: 200 } });
  const { identity, line, operation } = await restarting(
    den,
    appOn(id, "Wiki"),
    appOn(id, "Photos"),
  );
  await line.leave();
  tellApps(den, appOn(id, "Wiki", "unknown"), appOn(id, "Photos", "unknown"));
  // Long enough for the den to look.
  await Bun.sleep(40);
  await agentOf(den, { ...identity, run: newNonce() }, { bootId: bootB });
  tellApps(den, appOn(id, "Wiki"), appOn(id, "Photos", "partial"));
  const end = await operation.end();
  expect(end.status).toBe("failed");
  expect(end.outcome).toBe("Cloud server restarted, but Photos didn't start");
  expect(end.problem).toBe("Open the app to see why.");
});

test("a restart fails when the machine stays away or refuses", async () => {
  const den = start({ pace: { backMs: 100 } });
  const { line, operation } = await restarting(den);
  await line.leave();
  expect((await operation.end()).problem).toStartWith(
    "Cloud server hasn't come back after the restart.",
  );

  const again = await agentOf(den, await joinDen(den, { id }));
  const ended = problemOf(den.care.restart(id, bootA, [], nobody));
  again.job(await again.request(), { status: "failed", problem: "Not now." });
  expect(await ended).toBe("Not now.");
});

test("a den on the machine that restarts goes on with the apps afterwards", async () => {
  const den = testDen({ ownBootId: bootA });
  const { identity, operation } = await restarting(den, appOn(id, "Wiki"));
  expect(operation.current().steps).toEqual([
    { title: "Waiting until it's back", status: "running", restartsDen: true },
  ]);
  await den.stop({ keepFolder: true });

  const next = start({ folder: den.folder, ownBootId: bootB });
  const [check, restart] = next.den.state.read().operations;
  expect(restart?.status).toBe("succeeded");
  expect(check).toMatchObject({
    title: "Check the apps on Cloud server",
    status: "running",
    target: { kind: "machine", id },
  });
  tellApps(next, appOn(id, "Wiki", "stopped"));
  await agentOf(next, { ...identity, run: newNonce() }, { bootId: bootB });
  await Bun.sleep(30);
  tellApps(next, appOn(id, "Wiki"));
  await untilState(next, ({ operations }) =>
    operations.some(
      (one) => one.id === check!.id && one.status === "succeeded",
    ),
  );
  expect(new MachineStore(next.database).machines()[0]?.restarting).toBeNull();
});

test("going back works while the next den checks the apps after a restart", async () => {
  const den = testDen({ ownBootId: bootA });
  const { identity } = await restarting(den, appOn(id, "Wiki"));
  await den.stop({ keepFolder: true });

  const next = start({
    folder: den.folder,
    ownBootId: bootB,
    pace: { staleMs: 20 },
  });
  const check = next.den.state
    .read()
    .operations.find(({ action }) => action === "check")!;
  expect(check).toMatchObject({
    title: "Check the apps on Cloud server",
    status: "running",
    target: { kind: "machine", id },
  });
  const line = await agentOf(
    next,
    { ...identity, run: newNonce() },
    { bootId: bootB, previous: { id: "old-1", name: "1" } },
  );
  tellApps(next, appOn(id, "Wiki", "stopped"));
  await Bun.sleep(20);
  expect(
    next.den.state.read().operations.find(({ id }) => id === check.id)?.status,
  ).toBe("running");

  const going = change(next, "go-back", (progress) =>
    next.care.goBack(id, "old-1", progress),
  );
  const request = await line.request();
  expect(request.request).toEqual({ kind: "go-back", seen: "old-1" });
  // Actual changes still wait for one another.
  expect(() =>
    next.den.operations.start(
      {
        title: "Restart Cloud server",
        action: "restart",
        target: { kind: "machine", id, name: "Cloud server" },
        timeoutMs: 1000,
      },
      async () => {},
    ),
  ).toThrow('"go-back" is still running');

  // The old check can finish while "go back" still runs, without freeing the machine.
  tellApps(next, appOn(id, "Wiki"));
  await untilState(next, ({ operations }) =>
    operations.some((one) => one.id === check.id && one.status === "succeeded"),
  );
  expect(going.current().status).toBe("running");
  expect(() =>
    next.den.operations.start(
      {
        title: "Restart Cloud server",
        action: "restart",
        target: { kind: "machine", id, name: "Cloud server" },
        timeoutMs: 1000,
      },
      async () => {},
    ),
  ).toThrow('"go-back" is still running');

  line.job(request, { status: "succeeded" });
  expect((await going.end()).status).toBe("succeeded");
});

test("an old app check doesn't clear the note of a newer restart", async () => {
  const den = testDen({ ownBootId: bootA });
  const { identity } = await restarting(den, appOn(id, "Wiki"));
  await den.stop({ keepFolder: true });

  const next = start({ folder: den.folder, ownBootId: bootB });
  const check = next.den.state
    .read()
    .operations.find(({ action }) => action === "check")!;
  const line = await agentOf(
    next,
    { ...identity, run: newNonce() },
    { bootId: bootB },
  );
  tellApps(next, appOn(id, "Wiki", "stopped"));
  await Bun.sleep(20);

  const again = change(next, "restart", (progress) =>
    next.care.restart(id, bootB, [], progress),
  );
  const request = await line.request();
  expect(request.request).toEqual({ kind: "restart", bootId: bootB });
  const note = () => new MachineStore(next.database).machines()[0]?.restarting;
  expect(note()?.job).toBe(request.id);

  // The check of the earlier restart ends while the new one is still waiting.
  tellApps(next, appOn(id, "Wiki"));
  await untilState(next, ({ operations }) =>
    operations.some((one) => one.id === check.id && one.status === "succeeded"),
  );
  expect(note()?.job).toBe(request.id);

  line.job(request, { status: "succeeded" });
  await line.leave();
  await agentOf(
    next,
    { ...identity, run: newNonce() },
    { bootId: "cccccccc-0000-4000-8000-000000000000" },
  );
  expect((await again.end()).status).toBe("succeeded");
  expect(note()).toBeNull();
});

test("the next den says so when the restart never happened", async () => {
  const den = testDen({ ownBootId: bootA });
  const { identity } = await restarting(den, appOn(id, "Wiki"));
  await den.stop({ keepFolder: true });
  const next = start({ folder: den.folder, ownBootId: bootA });
  await agentOf(next, identity);
  await untilState(next, ({ operations }) =>
    operations.some(
      ({ action, status }) => action === "check" && status === "failed",
    ),
  );
});

test("a den that starts in the middle of an update shows how it ends", async () => {
  const den = testDen();
  const identity = await joinDen(den);
  const before = await agentOf(den, identity, { updates: waiting });
  change(den, "download-update", (progress) =>
    den.care.downloadUpdate(id, "next", progress),
  );
  const { id: jobId } = await before.request();
  await den.stop({ keepFolder: true });
  const next = start({ folder: den.folder });
  const job = { id: jobId, kind: "download-update" } as const;
  const line = await agentOf(next, identity, {
    jobs: [{ ...job, status: "running", step: "Preparing the new version" }],
  });
  const [found] = next.den.state.read().operations;
  expect(found).toMatchObject({
    title: "Download the update for Cloud server",
    action: "download-update",
    status: "running",
  });
  line.send({ type: "job", job: { ...job, status: "succeeded" } });
  await untilState(
    next,
    ({ operations }) => operations[0]?.status === "succeeded",
  );
});

test("a copied machine is found by its processes, and nothing changes meanwhile", async () => {
  const den = start({ pace: { copiedMs: 300 } });
  const original = await joinDen(den);
  const copy = { ...original, run: newNonce() };
  await agentOf(den, original, { updates: waiting });
  // This could still be a restart.
  await agentOf(den, copy, { updates: waiting, bootId: bootB });
  expect(den.machine(id)?.system?.problem).toBeUndefined();
  // The same process with a new connection isn't news.
  await agentOf(den, copy, { updates: waiting, bootId: bootB });
  expect(den.machine(id)?.system?.problem).toBeUndefined();

  const line = await agentOf(den, original, { updates: waiting });
  expect(den.machine(id)?.system?.problem).toBe(
    "Nothing can be changed while two copies of Cloud server are running.",
  );
  expect(den.den.state.read().alerts).toMatchObject([
    {
      id: "agent:cloud-server/copied",
      title: "Two copies of Cloud server are running",
      machineId: id,
    },
  ]);
  expect(await problemOf(den.care.downloadUpdate(id, "next", nobody))).toBe(
    "Nothing can be changed while two copies of Cloud server are running. Add the copy as a new machine, with another name.",
  );
  expect(line.requests).toEqual([]);

  await Bun.sleep(320);
  line.tell({ updates: waiting });
  await until(() => den.machine(id)?.system?.problem === undefined);
  expect(den.den.state.read().alerts).toEqual([]);
});

test("a wrong clock and impossible values do no harm", async () => {
  const den = start();
  const year = 365 * 24 * 60 * 60_000;
  const at = (ms: number) => new Date(Date.now() - year + ms).toISOString();
  const disk = {
    id: "disk-1",
    name: "sda",
    sizeBytes: 1,
    kind: "hdd",
    condition: "healthy",
  } as const;
  await agentOf(den, await joinDen(den), {
    now: at(0),
    startedAt: at(-60_000),
    restartNeededSince: "9999-01-01T00:00:00Z",
    disks: [
      { ...disk, selfTest: { length: "short", at: at(-30_000) } },
      { ...disk, name: "sdb" },
    ],
    fileSystems: [{ path: "/", usage: { usedBytes: 9, totalBytes: 5 } }],
    // It can name what it likes, but only below its own name.
    pools: [
      {
        name: "../home-server/tank",
        condition: "healthy",
        usage: { usedBytes: 9, totalBytes: 5 },
        toleratesFailures: 1,
        disks: [],
        contents: [],
      },
    ],
    // This date comes from the build, and not from the clock of the machine.
    updates: { runs: { name: "20261222", builtAt: "2020-01-01T04:00:00Z" } },
    // @ts-expect-error The den takes the id from the key.
    machineId: "home-server",
  });
  const { startedAt, system, capabilities } = den.machine(id)!;
  const ago = (date?: string) => Date.now() - Date.parse(date!);
  expect(ago(startedAt)).toBeWithin(59_000, 63_000);
  expect(ago(system?.disks[0]?.selfTest?.at)).toBeWithin(29_000, 33_000);
  expect(ago(system?.restartNeededSince)).toBeWithin(0, 3000);
  expect(system?.updates?.runs?.builtAt).toBe("2020-01-01T04:00:00.000Z");
  expect(system?.disks.map(({ name }) => name)).toEqual(["sda"]);
  expect(system?.fileSystems[0]?.usage.usedBytes).toBe(5);
  expect(capabilities).toEqual(["storage"]);
  expect(den.den.state.read().pools).toMatchObject([
    {
      id: "cloud-server/../home-server/tank",
      machineId: id,
      usage: { usedBytes: 5, totalBytes: 5 },
    },
  ]);
});

test("fast reports are thinned out, and the last one counts", async () => {
  const den = start({ pace: { reportEveryMs: 100 } });
  const line = await agentOf(den, await joinDen(den));
  let shown = 0;
  const { report } = den.den.state;
  const spy = spyOn(den.den.state, "report").mockImplementation((...update) => {
    shown++;
    report.apply(den.den.state, update);
  });
  for (let i = 0; i < 40; i++) line.tell({ system: `System ${i}` });
  await until(() => den.machine(id)?.system?.name === "System 39");
  expect(shown).toBeLessThan(4);
  spy.mockRestore();
});

test("a short break of the line is no outage", async () => {
  const den = start({ pace: { graceMs: 150 } });
  const identity = await joinDen(den);
  const line = await agentOf(den, identity);
  await line.leave();
  await Bun.sleep(50);
  expect(den.connection(id)?.state).toBe("connected");
  await agentOf(den, identity);
  await Bun.sleep(170);
  expect(den.connection(id)?.state).toBe("connected");
});

test("a new line takes the place of the old one", async () => {
  const den = start();
  const identity = await joinDen(den);
  const first = await agentOf(den, identity);
  const second = await agentOf(den, identity);
  await first.socket.closed;
  second.tell({ system: "AlmaLinux 11" });
  await until(() => den.machine(id)?.system?.name === "AlmaLinux 11");
});

test("a machine that confirms is removed as a whole", async () => {
  const den = start();
  const identity = await joinDen(den);
  const line = await agentOf(den, identity);
  const operation = change(den, "remove", (progress) =>
    den.care.remove(id, progress),
  );
  const request = await line.request();
  expect(request.request).toEqual({ kind: "leave" });
  await Bun.sleep(20);
  // Until it has confirmed, everything stays.
  expect(den.machine(id)).toBeDefined();
  line.job(request, { status: "succeeded" });
  await line.leave();
  const end = await operation.end();
  expect(end.status).toBe("succeeded");
  expect(titles(end)).toEqual([
    "Asking Cloud server to remove SnakeDen's program",
    "Taking it off the list",
  ]);
  expect(den.machine(id)).toBeUndefined();
  expect(den.connection(id)).toBeUndefined();
  expect(new MachineStore(den.database).machines()).toEqual([]);
  // The name is free again.
  await joinDen(den);
});

const stays = "Taking it off the list. SnakeDen's program stays on it";

test("a machine that is off or doesn't confirm is removed, and the change says what stays", async () => {
  for (const answer of ["off", "silent", "refuses", "hangs up"]) {
    const den = start({ pace: { leaveMs: 60, graceMs: 60 } });
    const identity = await joinDen(den);
    const line = await agentOf(den, identity);
    if (answer === "off") {
      await line.leave();
      await Bun.sleep(20);
    }
    const operation = change(den, "remove", (progress) =>
      den.care.remove(id, progress),
    );
    if (answer === "refuses") {
      line.job(await line.request(), { status: "failed", problem: "No." });
    }
    if (answer === "hangs up") {
      await line.request();
      await line.leave();
    }
    const end = await operation.end();
    expect([answer, end.status, titles(end).at(-1)]).toEqual([
      answer,
      "succeeded",
      stays,
    ]);
    expect(den.machine(id)).toBeUndefined();
    // A machine still in SnakeDen keeps the door open.
    await joinDen(den, { name: "Other server" });
    await expect(
      greet(den.url, { kind: "connect", ...identity }),
    ).rejects.toThrow("SnakeDen doesn't know this machine.");
  }
});

test("the next den knows the machines and their keys", async () => {
  const den = testDen();
  const cloud = await joinDen(den);
  await joinDen(den, { name: "Home server" });
  await den.stop({ keepFolder: true });

  const next = start({ folder: den.folder });
  expect(next.machines.entries).toEqual([
    { id, name: "Cloud server" },
    { id: "home-server", name: "Home server" },
  ]);
  await agentOf(next, cloud);
  await untilState(next, () => next.connection(id)?.state === "connected");
});

test("a machine that never connects counts as an outage after a while", async () => {
  const den = start({ pace: { firstMs: 50 } });
  await joinDen(den);
  expect(den.connection(id)?.state).toBe("connecting");
  await until(() => den.connection(id)?.state === "failed");
});

test("a new program is offered only with a signature that fits", async () => {
  const folder = mkdtempSync(join(tmpdir(), "snakeden-agent-"));
  const own = newKeyPair();
  const thief = newKeyPair();
  const release = {
    version: 2,
    architecture: "x64",
    sha256: "a".repeat(64),
  } as const;
  const sign = ({ privateKey, publicKey }: typeof own, text: string) =>
    signText(privateKey, publicKey, text);
  const good = { release, signature: sign(own, releaseText(release)) };
  const cases = [
    { x64: good, offered: true },
    { x64: { release }, offered: false },
    {
      x64: { release, signature: sign(thief, releaseText(release)) },
      offered: false,
    },
    { x64: { ...good, release: { ...release, version: 3 } }, offered: false },
    { arm64: good, offered: false },
  ];
  mkdirSync(join(folder, "agent"));
  let identity: Awaited<ReturnType<typeof joinDen>> | undefined;
  for (const { offered, ...programs } of cases) {
    writeFileSync(
      join(folder, "agent/releases.json"),
      JSON.stringify({ version: 2, programs }),
    );
    const den = testDen({ folder, releaseKey: own.publicKey });
    identity ??= await joinDen(den);
    const line = await agentOf(den, identity);
    expect(den.machine(id)?.system?.agentUpdate).toBe(
      offered ? true : undefined,
    );
    if (offered) {
      const ended = den.care.updateAgent(id, nobody);
      const request = await line.request();
      expect(request.request).toEqual({ kind: "update-agent", program: good });
      line.job(request, { status: "succeeded" });
      await ended;
      line.tell({ agentVersion: 2 });
      await until(() => !den.machine(id)?.system?.agentUpdate);
    }
    await den.stop({ keepFolder: true });
  }
  rmSync(folder, { recursive: true });
});

test("next to another system, a person hears of a program that they have to replace", async () => {
  const folder = mkdtempSync(join(tmpdir(), "snakeden-newest-"));
  mkdirSync(join(folder, "agent"));
  const release = { version: 7, architecture: "x64", sha256: "a".repeat(64) };
  writeFileSync(
    join(folder, "agent/releases.json"),
    JSON.stringify({ version: 7, programs: { x64: { release } } }),
  );
  const den = testDen({ folder });
  const line = await agentOf(den, await joinDen(den));
  const seen = () => den.machine(id)?.system;
  // On its own image, nobody offers a program without a signature.
  expect(seen()?.newerAgent).toBeUndefined();
  for (const host of ["container", "debian"] as const) {
    line.tell({ host });
    await until(() => seen()?.host === host);
    expect(seen()).toMatchObject({ newerAgent: "0.1.7" });
    expect(seen()?.agentUpdate).toBeUndefined();
    expect(den.machine(id)?.canChange).toBeUndefined();
  }
  line.tell({ host: "container", agentVersion: 7 });
  await until(() => !seen()?.newerAgent);
  await den.stop();
});

const running = {
  id: "made-up",
  kind: "download-update",
  status: "running",
} as const;

test("a machine can't make up a change", async () => {
  const den = testDen();
  const identity = await joinDen(den);
  await agentOf(den, identity, { jobs: [running] });
  await den.stop({ keepFolder: true });
  const next = start({ folder: den.folder });
  await agentOf(next, identity, { jobs: [running] });
  expect(next.den.state.read().operations).toEqual([]);
});

const refusesToConnect = (den: TestDen, identity: Identity) =>
  expect(greet(den.url, { kind: "connect", ...identity })).rejects.toThrow(
    "SnakeDen doesn't know this machine.",
  );

test("an expelled machine is gone at once, whatever runs there", async () => {
  const den = start();
  const identity = await joinDen(den);
  const line = await agentOf(den, identity, { updates: waiting });
  tellApps(den, appOn(id, "Evil"));
  const operation = change(den, "download-update", (progress) =>
    den.care.downloadUpdate(id, "next", progress),
  );
  await line.request();
  den.care.expel(id);
  expect(den.machine(id)).toBeUndefined();
  expect(await operation.end()).toMatchObject({
    status: "failed",
    problem: "Cloud server was removed.",
  });
  await line.socket.closed;
  await joinDen(den, { name: "Other server" });
  await refusesToConnect(den, identity);
});

test("a removal that hangs doesn't keep a machine from being expelled", async () => {
  const den = start();
  const line = await agentOf(den, await joinDen(den));
  const operation = change(den, "remove", (progress) =>
    den.care.remove(id, progress),
  );
  const leave = await line.request();
  // Trying the command again can't bring it back meanwhile.
  expect(() => den.care.invite({ id })).toThrow("is being removed");
  den.care.expel(id);
  expect((await operation.end()).problem).toBe("Cloud server was removed.");
  // The old removal must not touch the one that has the name now.
  await joinDen(den);
  line.job(leave, { status: "succeeded" });
  await Bun.sleep(20);
  expect(den.machine(id)).toBeDefined();
});

test("a machine whose program is gone can be set up again, and its old key works until then", async () => {
  const den = start({ pace: { graceMs: 40 } });
  const old = await joinDen(den);
  let line = await agentOf(den, old);
  expect(den.machine(id)?.canSetUpAgain).toBeUndefined();
  await line.leave();
  await until(() => den.machine(id)?.canSetUpAgain);
  line = await agentOf(den, old);
  expect(den.machine(id)?.canSetUpAgain).toBeUndefined();
  await line.leave();
  await until(() => den.machine(id)?.canSetUpAgain);

  const { command } = den.care.invite({ id });
  line = await agentOf(den, old);
  const again = { keys: newKeyPair(), ...readCommand(command) };
  const { machineId } = await greet(den.url, { kind: "join", ...again });
  await line.socket.closed;
  await refusesToConnect(den, old);
  await agentOf(den, { ...again, machineId, run: newNonce() });
  expect(den.machine(id)?.canSetUpAgain).toBeUndefined();
});

test("steps and jobs of a machine have a limit", async () => {
  const den = start();
  const line = await agentOf(den, await joinDen(den), { updates: waiting });
  const operation = change(den, "download-update", (progress) =>
    den.care.downloadUpdate(id, "next", progress),
  );
  const request = await line.request();
  for (let i = 0; i < 80; i++) {
    line.job(request, { status: "running", step: `Step ${i}` });
  }
  line.job(request, { status: "succeeded" });
  const end = await operation.end();
  expect(end.steps).toHaveLength(50);
  expect(end.steps[0]?.title).toBe("Looking for updates");
  expect(end.steps.at(-1)).toEqual({ title: "Step 79", status: "succeeded" });

  const link = new Link(id, "A", realPace, new AbortController().signal);
  const silent = { send() {}, received: () => 0, close() {} };
  link.attach(silent);
  link.hear(silent, { type: "report", report: reportOf() });
  for (let i = 0; i < 50; i++) {
    link.hear(silent, { type: "job", job: { ...running, id: `job-${i}` } });
  }
  expect(link.report?.jobs).toHaveLength(20);
  expect(link.report?.jobs.at(-1)?.id).toBe("job-49");
  link.end();
});

test("a silent machine is offline, and what it said last stays", async () => {
  const den = start({ pace: { graceMs: 30 } });
  const line = await agentOf(den, await joinDen(den), {
    pools: [
      {
        name: "tank",
        condition: "healthy",
        usage: { usedBytes: 1, totalBytes: 2 },
        toleratesFailures: 1,
        disks: [],
        contents: [],
      },
    ],
  });
  const known = structuredClone(den.machine(id)!);
  await line.leave();
  await until(() => den.machine(id)?.online === false);
  const { offlineSince, ...rest } = den.machine(id)!;
  expect(Date.now() - Date.parse(offlineSince!)).toBeWithin(0, 3000);
  expect(rest).toEqual({ ...known, online: false, canSetUpAgain: true });
  expect(den.den.state.read().pools).toHaveLength(1);
});

test("an outage of a machine is told once, and so is its end", async () => {
  const den = start({ pace: { graceMs: 20 } });
  const identity = await joinDen(den);
  const line = await agentOf(den, identity);
  const heard: string[] = [];
  const inbox = new Inbox(den.database, {
    changed: () => {},
    push: ({ title, resolvedAt }) =>
      heard.push(resolvedAt ? `over: ${title}` : title),
  });
  const watcher = new Watcher(inbox, () => []);
  let now = Date.now();
  const watch = (minutes: number) => {
    for (let i = 0; i < minutes * 12; i++) {
      watcher.look(den.den.state.read(), (now += 5000));
    }
  };
  watch(5);
  await line.leave();
  await until(() => den.machine(id)?.online === false);
  watch(10);
  expect(heard).toEqual(["Cloud server is offline"]);
  await agentOf(den, identity);
  watch(10);
  expect(heard).toHaveLength(2);
  expect(heard[1]).toContain("Cloud server is back online");
});

test("without its key the den starts, says what to do, and can start over", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const folder = mkdtempSync(join(tmpdir(), "snakeden-agent-"));
  const path = join(folder, "den-key.json");
  let den = testDen({ folder });
  const cloud = await joinDen(den);
  await joinDen(den, { name: "Home server" });
  await den.stop({ keepFolder: true });
  const good = readFileSync(path, "utf8");

  for (const damage of [undefined, "", good.slice(0, 40)]) {
    if (damage === undefined) rmSync(path);
    else writeFileSync(path, damage);
    den = testDen({ folder });
    const what = damage === undefined ? "missing" : "damaged";
    const problem = `SnakeDen's file den-key.json is ${what}. Restore it from a backup. If there is none, write the word "new" into it and set up every machine again.`;
    expect(() => den.care.invite({ name: "Third" })).toThrow(problem);
    await expect(greet(den.url, { kind: "connect", ...cloud })).rejects.toThrow(
      problem,
    );
    expect(existsSync(path)).toBe(damage !== undefined);
    // Otherwise nobody could ask for a command and read this.
    expect(den.machine(id)?.canSetUpAgain).toBe(true);
    // Restoring it needs no restart.
    writeFileSync(path, good);
    await agentOf(den, cloud);
    await den.stop({ keepFolder: true });
  }

  writeFileSync(path, "new\n");
  den = testDen({ folder });
  expect(readFileSync(path, "utf8")).not.toBe(good);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readdirSync(folder).filter((one) => one.endsWith(".tmp"))).toEqual([]);
  expect(den.machine(id)?.canSetUpAgain).toBe(true);
  expect(den.machine("home-server")?.canSetUpAgain).toBe(true);
  const again = await joinDen(den, { id });
  expect(again.denKey).not.toBe(cloud.denKey);
  await agentOf(den, again);
  await joinDen(den, { id: "home-server" });
  await refusesToConnect(den, { ...cloud, denKey: again.denKey });
  await den.stop();
  log.mockRestore();
});
