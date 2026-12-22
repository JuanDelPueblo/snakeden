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
import type { AppsHost } from "../../core/apps-host.ts";
import { Problem, type Progress } from "../../core/drivers.ts";
import type { Operation } from "../../core/types.ts";
import { Inbox } from "../../features/notifications/inbox.ts";
import { Watcher } from "../../features/notifications/watcher.ts";
import type { Report } from "../../helper/protocol.ts";
import {
  newKeyPair,
  newNonce,
  releaseText,
  signText,
} from "../../helper/seal.ts";
import {
  appOn,
  bootA,
  bootB,
  greet,
  helperOf,
  type Identity,
  joinDen,
  listedMachine,
  readCommand,
  reportOf,
  type TestDen,
  testDen,
  until,
  untilState,
} from "./fake-helper.ts";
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
  id: "list-1",
  count: 2,
  securityCount: 0,
  items: [{ name: "curl" }],
};

const tellApps = (den: TestDen, ...apps: ReturnType<typeof appOn>[]): void =>
  den.tellApps({ connection: { state: "connected" }, apps });

test("a change shows each step once and goes on over a broken line", async () => {
  const den = start();
  const identity = await joinDen(den);
  const first = await helperOf(den, identity, { updates: waiting });
  const operation = change(den, "install", (progress) =>
    den.care.installUpdates(id, "list-1", progress),
  );
  const request = await first.request();
  expect(request.request).toEqual({ kind: "install-updates", seen: "list-1" });
  first.job(request, { status: "running", step: "Downloading" });
  first.job(request, { status: "running", step: "Downloading" });
  await until(() => titles(operation.current()).includes("Downloading"));
  await first.leave();

  const second = await helperOf(den, identity, {
    updates: waiting,
    jobs: [
      {
        id: request.id,
        kind: "install-updates",
        status: "running",
        step: "Installing 2 updates",
      },
    ],
  });
  second.job(request, { status: "succeeded" });
  const end = await operation.end();
  expect(end.status).toBe("succeeded");
  expect(titles(end)).toEqual([
    "Looking for updates",
    "Downloading",
    "Installing 2 updates",
  ]);
  // The den never sends it again.
  expect(second.requests).toEqual([]);
});

test("a change fails when its request got lost, failed, or the machine stays away", async () => {
  const den = start({ pace: { awayMs: 100 } });
  const identity = await joinDen(den);
  const install = () =>
    problemOf(den.care.installUpdates(id, "list-1", nobody));

  let line = await helperOf(den, identity, { updates: waiting });
  let ended = install();
  await line.request();
  await line.leave();
  line = await helperOf(den, identity, { updates: waiting });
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
  const line = await helperOf(den, await joinDen(den), { updates: waiting });
  line.send({ type: "alive" });
  line.send({ type: "alive" });
  line.tell({ updates: waiting, system: "Debian 14" });
  await until(() => den.machine(id)?.system?.name === "Debian 14");
  const ended = problemOf(den.care.installUpdates(id, "list-1", nobody));
  const request = await line.request();
  expect(request.after).toBe(line.sent());

  // Held back on the way, the helper sees that this is old. The den must not send it again.
  line.job(request, { status: "failed", problem: "It took too long." });
  expect(await ended).toBe("It took too long.");
  await Bun.sleep(20);
  expect(line.requests).toEqual([]);
});

test("nothing is sent when the person saw something else", async () => {
  const den = start();
  const line = await helperOf(den, await joinDen(den), {
    updates: waiting,
    previous: { id: "old-1", name: "Debian 12" },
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
    updates: care.installUpdates(id, "list-0", nobody),
    "a restart since then": care.restart(id, bootB, [wiki], nobody),
    "one app more": care.restart(id, bootA, [], nobody),
    "one app fewer": care.restart(id, bootA, [wiki, `${id}/old`], nobody),
    "another system": care.goBack(id, "old-0", nobody),
    "no such disk": care.testDisk(id, "disk-2", "short"),
    "a disk that can't": care.testDisk(id, "disk-1", "short"),
    "no new program": care.updateHelper(id, nobody),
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
    jobs: [{ id: "x", kind: "install-updates", status: "running" }],
  });
  await Bun.sleep(20);
  expect(
    await problemOf(care.installUpdates(id, "list-1", nobody)),
  ).toStartWith("Cloud server is still busy");
  expect(line.requests).toEqual([]);
});

test("looking for updates and testing a disk end with the answer", async () => {
  const den = start();
  const line = await helperOf(den, await joinDen(den), {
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

async function restarting(den: TestDen, ...apps: ReturnType<typeof appOn>[]) {
  const identity = await joinDen(den);
  const line = await helperOf(den, identity);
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
  await helperOf(den, { ...identity, run: newNonce() }, { bootId: bootB });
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
  await helperOf(den, { ...identity, run: newNonce() }, { bootId: bootB });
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

  const again = await helperOf(den, await joinDen(den, { id }));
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
  await helperOf(next, { ...identity, run: newNonce() }, { bootId: bootB });
  await Bun.sleep(30);
  tellApps(next, appOn(id, "Wiki"));
  await untilState(next, ({ operations }) =>
    operations.some(
      (one) => one.id === check!.id && one.status === "succeeded",
    ),
  );
  expect(new MachineStore(next.database).machines()[0]?.restarting).toBeNull();
});

test("the next den says so when the restart never happened", async () => {
  const den = testDen({ ownBootId: bootA });
  const { identity } = await restarting(den, appOn(id, "Wiki"));
  await den.stop({ keepFolder: true });
  const next = start({ folder: den.folder, ownBootId: bootA });
  await helperOf(next, identity);
  await untilState(next, ({ operations }) =>
    operations.some(
      ({ action, status }) => action === "check" && status === "failed",
    ),
  );
});

test("a den that starts in the middle of an update shows how it ends", async () => {
  const den = testDen();
  const identity = await joinDen(den);
  const before = await helperOf(den, identity, { updates: waiting });
  change(den, "install-updates", (progress) =>
    den.care.installUpdates(id, "list-1", progress),
  );
  const { id: jobId } = await before.request();
  await den.stop({ keepFolder: true });
  const next = start({ folder: den.folder });
  const job = { id: jobId, kind: "install-updates" } as const;
  const line = await helperOf(next, identity, {
    jobs: [{ ...job, status: "running", step: "Installing 2 updates" }],
  });
  const [found] = next.den.state.read().operations;
  expect(found).toMatchObject({
    title: "Install updates on Cloud server",
    action: "install-updates",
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
  await helperOf(den, original, { updates: waiting });
  // This could still be a restart.
  await helperOf(den, copy, { updates: waiting, bootId: bootB });
  expect(den.machine(id)?.system?.problem).toBeUndefined();
  // The same process with a new connection isn't news.
  await helperOf(den, copy, { updates: waiting, bootId: bootB });
  expect(den.machine(id)?.system?.problem).toBeUndefined();

  const line = await helperOf(den, original, { updates: waiting });
  expect(den.machine(id)?.system?.problem).toBe(
    "Nothing can be changed while two copies of Cloud server are running.",
  );
  expect(den.den.state.read().alerts).toMatchObject([
    {
      id: "helper:cloud-server/copied",
      title: "Two copies of Cloud server are running",
      machineId: id,
    },
  ]);
  expect(await problemOf(den.care.installUpdates(id, "list-1", nobody))).toBe(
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
  await helperOf(den, await joinDen(den), {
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
    // @ts-expect-error The den takes the id from the key.
    machineId: "home-server",
  });
  const { startedAt, system, capabilities } = den.machine(id)!;
  const ago = (date?: string) => Date.now() - Date.parse(date!);
  expect(ago(startedAt)).toBeWithin(59_000, 63_000);
  expect(ago(system?.disks[0]?.selfTest?.at)).toBeWithin(29_000, 33_000);
  expect(ago(system?.restartNeededSince)).toBeWithin(0, 3000);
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
  const line = await helperOf(den, await joinDen(den));
  let shown = 0;
  const { report } = den.den.state;
  const spy = spyOn(den.den.state, "report").mockImplementation((...update) => {
    shown++;
    report.apply(den.den.state, update);
  });
  for (let i = 0; i < 40; i++) line.tell({ system: `Debian ${i}` });
  await until(() => den.machine(id)?.system?.name === "Debian 39");
  expect(shown).toBeLessThan(4);
  spy.mockRestore();
});

test("a short break of the line is no outage", async () => {
  const den = start({ pace: { graceMs: 150 } });
  const identity = await joinDen(den);
  const line = await helperOf(den, identity);
  await line.leave();
  await Bun.sleep(50);
  expect(den.connection(id)?.state).toBe("connected");
  await helperOf(den, identity);
  await Bun.sleep(170);
  expect(den.connection(id)?.state).toBe("connected");
});

test("a new line takes the place of the old one", async () => {
  const den = start();
  const identity = await joinDen(den);
  const first = await helperOf(den, identity);
  const second = await helperOf(den, identity);
  await first.socket.closed;
  second.tell({ system: "Debian 14" });
  await until(() => den.machine(id)?.system?.name === "Debian 14");
});

function host(
  remove: (server: string) => Promise<"gone" | "stays">,
  prepare: (server: string) => Promise<unknown> = async () => {},
): AppsHost {
  return {
    problem: async () => undefined,
    version: async () => "2.4.0",
    prepare: async (server) => {
      await prepare(server);
      return {
        coreUrl: "https://komodo.example.com",
        version: "2.4.0",
        server,
        corePublicKey: "Y29yZQ==",
      };
    },
    remove,
  };
}

test("a machine that confirms is removed as a whole", async () => {
  const removed: string[] = [];
  const den = start({
    appsHost: host(async () => {
      removed.push("apps");
      return "gone";
    }),
  });
  const identity = await joinDen(den);
  const line = await helperOf(den, identity);
  const operation = change(den, "remove", (progress) =>
    den.care.remove(id, progress),
  );
  const request = await line.request();
  expect(request.request).toEqual({ kind: "leave" });
  await Bun.sleep(20);
  // Until it has confirmed, everything stays.
  expect(removed).toEqual([]);
  expect(den.machine(id)).toBeDefined();
  line.job(request, { status: "succeeded" });
  await line.leave();
  const end = await operation.end();
  expect(end.status).toBe("succeeded");
  expect(titles(end)).toEqual([
    "Asking Cloud server to remove SnakeDen's program",
    "Taking it off the list",
  ]);
  expect(removed).toEqual(["apps"]);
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
    const line = await helperOf(den, identity);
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

test("a machine stays when its apps can't be taken out, and trying again goes on", async () => {
  let works = false;
  const den = start({
    appsHost: host(async () => {
      if (!works) throw new Problem("Komodo doesn't answer.");
      return "gone";
    }),
  });
  const identity = await joinDen(den);
  const line = await helperOf(den, identity);
  const first = change(den, "remove", (progress) =>
    den.care.remove(id, progress),
  );
  line.job(await line.request(), { status: "succeeded" });
  await line.leave();
  expect((await first.end()).problem).toBe(
    "Cloud server is still in the list. Komodo doesn't answer.",
  );
  expect(den.machine(id)?.joined).toBe(true);
  expect(new MachineStore(den.database).keyOf(id)).toBeDefined();

  works = true;
  const second = await change(den, "remove", (progress) =>
    den.care.remove(id, progress),
  ).end();
  expect(titles(second)).toEqual(["Taking it off the list"]);
  expect(den.machine(id)).toBeUndefined();
});

test("a machine from the list can't be removed", async () => {
  const den = start({ listed: [listedMachine("Home server", "home-server")] });
  await joinDen(den, { id: "home-server" });
  expect(await problemOf(den.care.remove("home-server", nobody))).toStartWith(
    "Home server is in the machine list file.",
  );
});

test("the next den knows the machines, and the list in the file wins", async () => {
  const den = testDen({
    listed: [listedMachine("Home server", "home-server")],
  });
  const cloud = await joinDen(den);
  const home = await joinDen(den, { id: "home-server" });
  await den.stop({ keepFolder: true });

  const next = start({
    folder: den.folder,
    listed: [
      { ...listedMachine("Cloud Server", id), komodoServer: "cloud" },
      listedMachine("Third server", "third-server"),
    ],
  });
  expect(next.machines.entries).toEqual([
    {
      ...listedMachine("Cloud Server", id),
      komodoServer: "cloud",
    },
    { ...listedMachine("Third server", "third-server"), canGetHelper: true },
  ]);
  await helperOf(next, cloud);
  // It was taken out of the file.
  await expect(greet(next.url, { kind: "connect", ...home })).rejects.toThrow(
    "SnakeDen doesn't know this machine.",
  );
  await untilState(next, () => next.connection(id)?.state === "connected");
});

test("a machine that never connects counts as an outage after a while", async () => {
  const den = start({ pace: { firstMs: 50 } });
  await joinDen(den);
  expect(den.connection(id)?.state).toBe("connecting");
  await until(() => den.connection(id)?.state === "failed");
});

test("a new program is offered only with a signature that fits", async () => {
  const folder = mkdtempSync(join(tmpdir(), "snakeden-helper-"));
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
  mkdirSync(join(folder, "helper"));
  let identity: Awaited<ReturnType<typeof joinDen>> | undefined;
  for (const { offered, ...programs } of cases) {
    writeFileSync(
      join(folder, "helper/releases.json"),
      JSON.stringify({ version: 2, programs }),
    );
    const den = testDen({ folder, releaseKey: own.publicKey });
    identity ??= await joinDen(den);
    const line = await helperOf(den, identity);
    expect(den.machine(id)?.system?.helperUpdate).toBe(
      offered ? true : undefined,
    );
    if (offered) {
      const ended = den.care.updateHelper(id, nobody);
      const request = await line.request();
      expect(request.request).toEqual({ kind: "update-helper", program: good });
      line.job(request, { status: "succeeded" });
      await ended;
      line.tell({ helperVersion: 2 });
      await until(() => !den.machine(id)?.system?.helperUpdate);
    }
    await den.stop({ keepFolder: true });
  }
  rmSync(folder, { recursive: true });
});

const running = {
  id: "made-up",
  kind: "install-updates",
  status: "running",
} as const;

test("a machine can't make up a change", async () => {
  const den = testDen();
  const identity = await joinDen(den);
  await helperOf(den, identity, { jobs: [running] });
  await den.stop({ keepFolder: true });
  const next = start({ folder: den.folder });
  await helperOf(next, identity, { jobs: [running] });
  expect(next.den.state.read().operations).toEqual([]);
});

const refusesToConnect = (den: TestDen, identity: Identity) =>
  expect(greet(den.url, { kind: "connect", ...identity })).rejects.toThrow(
    "SnakeDen doesn't know this machine.",
  );

test("an expelled machine is locked out first, whatever runs there", async () => {
  const order: string[] = [];
  const den = start({
    appsHost: host(async () => {
      order.push(`key: ${new MachineStore(den.database).keyOf(id)}`);
      return "gone";
    }),
  });
  const identity = await joinDen(den);
  const line = await helperOf(den, identity, { updates: waiting });
  tellApps(den, appOn(id, "Evil"));
  const operation = change(den, "install-updates", (progress) =>
    den.care.installUpdates(id, "list-1", progress),
  );
  await line.request();
  expect(await den.care.expel(id)).toBeUndefined();
  expect(await operation.end()).toMatchObject({
    status: "failed",
    problem: "Cloud server was removed.",
  });
  await line.socket.closed;
  expect(order).toEqual(["key: undefined"]);
  expect(den.machine(id)).toBeUndefined();
  await joinDen(den, { name: "Other server" });
  await refusesToConnect(den, identity);
});

test("an expelled machine stays locked out when Komodo fails, also in the next den", async () => {
  const appsHost = host(async () => {
    throw new Problem("Komodo doesn't answer.");
  });
  const den = testDen({ appsHost });
  const identity = await joinDen(den);
  await helperOf(den, identity);
  expect(await problemOf(den.care.expel(id))).toBe(
    "Cloud server is locked out, but still in the list. Komodo doesn't answer. Remove it again afterwards.",
  );
  expect(den.machine(id)).toMatchObject({ joined: true, canGetHelper: true });
  await refusesToConnect(den, identity);
  await den.stop({ keepFolder: true });

  const next = start({
    folder: den.folder,
    appsHost: host(async () => "stays"),
  });
  expect(next.machine(id)).toMatchObject({ joined: true, canGetHelper: true });
  await refusesToConnect(next, identity);
  expect(await next.care.expel(id)).toBe(
    "Cloud server stays in Komodo, because SnakeDen didn't add it there. Remove it there too.",
  );
  expect(next.machine(id)).toBeUndefined();
});

test("a removal that hangs or waits for apps doesn't keep a machine from being expelled", async () => {
  const hanging = Promise.withResolvers<"gone">();
  let calls = 0;
  const den = start({
    appsHost: host(async () => (calls++ === 0 ? hanging.promise : "gone")),
  });
  const operation = await joinDen(den).then(() =>
    change(den, "remove", (progress) => den.care.remove(id, progress)),
  );
  await until(() => calls === 1);
  await den.care.expel(id);
  expect((await operation.end()).problem).toBe("Cloud server was removed.");
  hanging.resolve("gone");
  await Bun.sleep(10);
  // The old removal must not touch the one that has the name now.
  await joinDen(den);
  await Bun.sleep(10);
  expect(den.machine(id)).toBeDefined();

  const line = await helperOf(den, await joinDen(den, { id }));
  tellApps(den, appOn(id, "Wiki"));
  const restart = change(den, "restart", (progress) =>
    den.care.restart(id, bootA, [`${id}/wiki`], progress),
  );
  await line.request();
  await den.care.expel(id);
  expect((await restart.end()).problem).toBe("Cloud server was removed.");
});

test("a server that isn't ours is named when a machine is removed", async () => {
  const den = start({ appsHost: host(async () => "stays") });
  await joinDen(den);
  const end = await change(den, "remove", (progress) =>
    den.care.remove(id, progress),
  ).end();
  expect(end.status).toBe("succeeded");
  expect(titles(end).at(-1)).toBe(
    "Cloud server stays in Komodo, because SnakeDen didn't add it there. Remove it there too.",
  );
});

test("a machine that is removed while it joins leaves nothing behind", async () => {
  for (const way of ["remove", "expel"] as const) {
    const servers = new Set<string>();
    const go = Promise.withResolvers<void>();
    let begun = false;
    const den = start({
      appsHost: host(
        async (server) => {
          servers.delete(server);
          return "gone";
        },
        async (server) => {
          begun = true;
          await go.promise;
          servers.add(server);
        },
      ),
    });
    const { command } = await den.care.invite({ name: "Cloud server" });
    const wanted = {
      kind: "join",
      keys: newKeyPair(),
      ...readCommand(command),
    } as const;
    await greet(den.url, wanted);
    await until(() => begun);
    const removed = den.care[way](id, nobody);
    await Bun.sleep(20);
    // Trying the command again can't bring it back.
    await expect(greet(den.url, wanted)).rejects.toThrow();
    go.resolve();
    await removed;
    await Bun.sleep(20);
    expect([way, ...servers]).toEqual([way]);
    expect(den.machine(id)).toBeUndefined();
  }
});

test("a machine whose program is gone can be set up again, and its old key works until then", async () => {
  const prepared: string[] = [];
  const den = start({
    listed: [listedMachine("Home server", "home-server")],
    pace: { graceMs: 40 },
    appsHost: host(
      async () => "gone",
      async (server) => prepared.push(server),
    ),
  });
  for (const [machineId, wanted] of [
    ["home-server", { id: "home-server" }],
    [id, { name: "Cloud server" }],
  ] as const) {
    const old = await joinDen(den, wanted);
    let line = await helperOf(den, old);
    expect(den.machine(machineId)?.canGetHelper).toBeUndefined();
    await line.leave();
    await until(() => den.machine(machineId)?.canGetHelper);
    line = await helperOf(den, old);
    expect(den.machine(machineId)?.canGetHelper).toBeUndefined();
    await line.leave();
    await until(() => den.machine(machineId)?.canGetHelper);

    const { command } = await den.care.invite({ id: machineId });
    line = await helperOf(den, old);
    const keys = newKeyPair();
    const { denKey, ...rest } = readCommand(command);
    const joining = await greet(den.url, {
      kind: "join",
      keys,
      denKey,
      ...rest,
    });
    await line.socket.closed;
    await refusesToConnect(den, old);
    const { machineId: joinedAs } = joining;
    await helperOf(den, { keys, denKey, machineId: joinedAs, run: newNonce() });
    expect(den.machine(machineId)?.canGetHelper).toBeUndefined();
  }
  expect(prepared).toEqual([id, id]);
});

test("steps and jobs of a machine have a limit", async () => {
  const den = start();
  const line = await helperOf(den, await joinDen(den), { updates: waiting });
  const operation = change(den, "install-updates", (progress) =>
    den.care.installUpdates(id, "list-1", progress),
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

test("a silent machine is offline unless the system with its apps sees it", async () => {
  const den = start({ pace: { graceMs: 30 } });
  tellApps(den);
  const line = await helperOf(den, await joinDen(den), {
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
  // What it said last stays.
  expect(den.machine(id)).toEqual({
    ...known,
    online: false,
    canGetHelper: true,
  });
  expect(den.den.state.read().pools).toHaveLength(1);

  den.tellApps({ machines: [{ id, online: true, cpuUse: 0.5 }] });
  expect(den.machine(id)).toMatchObject({
    online: true,
    cpuUse: 0.5,
    system: { bootId: bootA },
    capabilities: ["storage"],
  });
  den.tellApps({ machines: [{ id, online: false }] });
  expect(den.machine(id)?.online).toBe(false);
});

test("a machine that joined without apps can get them, once it's clear that they aren't on their way", async () => {
  const den = start({ pace: { reportEveryMs: 1 } });
  den.tellApps({ connection: { state: "failed" } });
  const line = await helperOf(den, await joinDen(den));
  const report = async (count: number) => {
    for (let i = 0; i < count; i++) {
      line.tell({ system: `Debian ${i}` });
      await until(() => den.machine(id)?.system?.name === `Debian ${i}`);
    }
  };
  await report(6);
  expect(den.machine(id)?.canGetApps).toBeUndefined();
  den.tellApps({ connection: { state: "connected" } });
  await report(2);
  expect(den.machine(id)?.canGetApps).toBeUndefined();
  await report(3);
  expect(den.machine(id)?.canGetApps).toBe(true);
  den.tellApps({ machines: [{ id, online: true, capabilities: ["apps"] }] });
  await report(1);
  expect(den.machine(id)?.canGetApps).toBeUndefined();
});

test("an outage of a machine is told once, and so is its end", async () => {
  const den = start({ pace: { graceMs: 20 } });
  const identity = await joinDen(den);
  const line = await helperOf(den, identity);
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
  await helperOf(den, identity);
  watch(10);
  expect(heard).toHaveLength(2);
  expect(heard[1]).toContain("Cloud server is back online");
});

test("without its key the den starts, says what to do, and can start over", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const folder = mkdtempSync(join(tmpdir(), "snakeden-helper-"));
  const path = join(folder, "helper-key.json");
  const listed = [listedMachine("Home server", "home-server")];
  let den = testDen({ folder, listed });
  const cloud = await joinDen(den);
  await joinDen(den, { id: "home-server" });
  await den.stop({ keepFolder: true });
  const good = readFileSync(path, "utf8");

  for (const damage of [undefined, "", good.slice(0, 40)]) {
    if (damage === undefined) rmSync(path);
    else writeFileSync(path, damage);
    den = testDen({ folder, listed });
    const what = damage === undefined ? "missing" : "damaged";
    const problem = `SnakeDen's file helper-key.json is ${what}. Restore it from a backup. If there is none, write the word "new" into it and set up every machine again.`;
    expect(await problemOf(den.care.invite({ name: "Third" }))).toBe(problem);
    await expect(greet(den.url, { kind: "connect", ...cloud })).rejects.toThrow(
      problem,
    );
    expect(existsSync(path)).toBe(damage !== undefined);
    // Otherwise nobody could ask for a command and read this.
    expect(den.machine(id)?.canGetHelper).toBe(true);
    // Restoring it needs no restart.
    writeFileSync(path, good);
    await helperOf(den, cloud);
    await den.stop({ keepFolder: true });
  }

  writeFileSync(path, "new\n");
  den = testDen({ folder, listed });
  expect(readFileSync(path, "utf8")).not.toBe(good);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readdirSync(folder).filter((one) => one.endsWith(".tmp"))).toEqual([]);
  expect(den.machine(id)?.canGetHelper).toBe(true);
  expect(den.machine("home-server")?.canGetHelper).toBe(true);
  const again = await joinDen(den, { id });
  expect(again.denKey).not.toBe(cloud.denKey);
  await helperOf(den, again);
  await joinDen(den, { id: "home-server" });
  await refusesToConnect(den, { ...cloud, denKey: again.denKey });
  await den.stop();
  log.mockRestore();
});

/** A den whose Komodo has this version, and a machine with an older one. */
async function outdated(version: () => Promise<string>) {
  const den = start({
    appsHost: { ...host(async () => "gone"), version },
  });
  const line = await helperOf(den, await joinDen(den), {
    periphery: "2.3.4",
  });
  return { den, line };
}
const newest = async () => "2.4.0";
const automatic = (den: TestDen) =>
  den.den.state
    .read()
    .operations.filter(({ action }) => action === "update-periphery");

test("a machine follows the version of Komodo, and only an alert tells about a failure", async () => {
  const { den, line } = await outdated(newest);
  const first = await line.request();
  // The den can't choose anything.
  expect(first.request).toEqual({ kind: "update-periphery" });
  expect(automatic(den)).toMatchObject([
    { title: "Update Komodo on Cloud server", automatic: true },
  ]);
  // Nothing that needs it can begin meanwhile.
  const begin = (kind: "app" | "config", target: string) =>
    den.den.operations.start(
      {
        title: "Restart",
        action: "restart",
        target: { kind, id: target, name: "x" },
        timeoutMs: 1000,
      },
      async () => {},
    );
  expect(() => begin("app", `${id}/wiki`)).toThrow("Update Komodo on Cloud");
  expect(() => begin("config", "sync")).toThrow("Update Komodo on Cloud");
  begin("app", "home-server/wiki");

  line.job(first, { status: "failed", problem: "Couldn't download it." });
  line.tell({ periphery: "2.3.4" });
  const alerts = () =>
    den.den.state.read().alerts.filter(({ id }) => id.endsWith("/komodo"));
  await until(() => alerts().length === 1);
  expect(alerts()[0]).toMatchObject({
    level: "warning",
    title: "Couldn't update Komodo on Cloud server",
  });
  const inbox = new Inbox(den.database, { changed() {}, push() {} });
  new Watcher(inbox, () => []).look(den.den.state.read(), Date.now() + 1000);
  expect(inbox.page({}).notifications).toEqual([]);

  // It tries again after a while. The version changes for a moment, which doesn't end the alert.
  const second = await line.request();
  line.tell({ periphery: "2.4.0" });
  await Bun.sleep(40);
  expect(alerts()).toHaveLength(1);
  line.tell({ periphery: "2.3.4" });
  await Bun.sleep(20);
  // The machine found nothing newer, so this didn't help either.
  line.job(second, { status: "succeeded" });
  await until(() => automatic(den)[0]?.status === "failed");
  expect(automatic(den)[0]?.problem).toContain("KOMODO_HOST");

  const third = await line.request();
  line.tell({ periphery: "2.4.0" });
  line.job(third, { status: "succeeded" });
  await until(() => alerts().length === 0);
  await Bun.sleep(120);
  expect(line.requests).toEqual([]);
  expect(automatic(den)).toHaveLength(3);
});

test("the alert ends when Komodo goes back to the version of the machine", async () => {
  let version = "2.4.0";
  const { den, line } = await outdated(async () => version);
  line.job(await line.request(), { status: "failed", problem: "No." });
  const isStuck = () =>
    den.den.state.read().alerts.some(({ id }) => id.endsWith("/komodo"));
  await until(isStuck);
  version = "2.3.4";
  await until(() => !isStuck());
});

test("Komodo on a machine is left alone unless it's plainly older and nothing else happens", async () => {
  let version = "2.3.4";
  const { den, line } = await outdated(async () => {
    if (version === "") throw new Problem("Komodo doesn't answer.");
    return version;
  });
  const isQuiet = async () => {
    await Bun.sleep(60);
    return line.requests.length === 0 && automatic(den).length === 0;
  };
  expect(await isQuiet()).toBe(true);
  for (const other of ["2.3.3", "2.4.0-dev-3", "latest", ""]) {
    version = other;
    expect(await isQuiet()).toBe(true);
  }
  // One that somebody else set up isn't in the report.
  line.tell({ periphery: undefined });
  await Bun.sleep(20);
  version = "2.4.0";
  expect(await isQuiet()).toBe(true);

  const { promise, resolve } = Promise.withResolvers<void>();
  den.den.operations.start(
    {
      title: "Update Wiki",
      action: "update",
      target: { kind: "app", id: `${id}/wiki`, name: "Wiki" },
      timeoutMs: 10_000,
    },
    () => promise,
  );
  line.tell({ periphery: "2.3.4" });
  expect(await isQuiet()).toBe(true);
  resolve();
  expect((await line.request()).request.kind).toBe("update-periphery");
});

test("one machine after the other gets the new version, and a failure stops the rest for now", async () => {
  const den = start({
    appsHost: { ...host(async () => "gone"), version: newest },
    pace: { versionsMs: 100, retryMs: 10_000 },
  });
  const old = { periphery: "2.3.4" };
  const one = await helperOf(den, await joinDen(den), old);
  const two = await helperOf(den, await joinDen(den, { name: "Attic" }), old);
  const first = await one.request();
  await Bun.sleep(150);
  expect(two.requests).toEqual([]);
  one.job(first, { status: "failed", problem: "No." });
  await Bun.sleep(40);
  expect(two.requests).toEqual([]);
  expect((await two.request()).request.kind).toBe("update-periphery");
});
