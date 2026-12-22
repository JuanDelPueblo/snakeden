import { afterEach, expect, spyOn, test } from "bun:test";
import type { DriverUpdate } from "../../core/drivers.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import { hideInLog } from "../../core/log.ts";
import { makeCertificate } from "./fake-certificates.ts";
import {
  alert,
  dataset,
  FakeError,
  type FakeTrueNas,
  group,
  leaf,
  pool,
  startFakeTrueNas,
  vm,
} from "./fake-truenas.ts";
import { trueNasDriver } from "./index.ts";
import { statistics } from "./reader.ts";
import { connect, login } from "./rpc.ts";
import { socketUrl } from "./socket.ts";

const certificate = makeCertificate();
const machine = { id: "home-server", name: "Home server" };
const pace = {
  refreshEveryMs: 60_000,
  retryMs: 20,
  longestRetryMs: 50,
  refusedRetryMs: 60_000,
  settleMs: 10,
  lookEveryMs: 20,
  reconnectMs: 500,
  startMs: 200,
  stopMarginMs: 100,
  answerMs: 100,
};

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function startServer(): FakeTrueNas {
  const server = startFakeTrueNas(certificate);
  cleanups.push(server.stop);
  return server;
}

function startDriver(
  server: FakeTrueNas,
  changes: Partial<Parameters<typeof trueNasDriver>[0]> = {},
) {
  const driver = trueNasDriver(
    {
      machine,
      url: server.url,
      key: "1-correct-key",
      certificateSha256: certificate.sha256,
      database: openTestDatabase(),
      ...changes,
    },
    pace,
  );
  /** The latest value of each key, as the den would hold it. */
  const seen: DriverUpdate = {};
  const history: DriverUpdate[] = [];
  const stop = new AbortController();
  const running = driver.run((update) => {
    Object.assign(seen, update);
    history.push(update);
  }, stop.signal);
  cleanups.push(() => stop.abort());
  const steps: string[] = [];
  return {
    seen,
    history,
    steps,
    stop: () => (stop.abort(), running),
    connected: () => until(() => seen.connection?.state === "connected"),
    failed: () => until(() => seen.connection?.state === "failed"),
    change: (action: "start" | "stop" | "restart", name = "debian") =>
      driver.changeVm(`home-server/${name}`, action, {
        step: (title) => void steps.push(title),
      }),
  };
}

async function until(done: () => boolean | undefined) {
  const deadline = Date.now() + 3000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("This never happened.");
    await Bun.sleep(5);
  }
}

test("a connected driver reports the machine, its storage and its virtual machines", async () => {
  const server = startServer();
  server.state.datasets = [
    dataset("fast", { available: 700 }, [
      dataset("fast/apps", {}, [dataset("fast/apps/jellyfin", { own: 300 })]),
    ]),
  ];
  const { seen, connected } = startDriver(server);
  await connected();

  expect(seen.machines).toEqual([
    {
      id: "home-server",
      // Without these, the app has no pages for storage and virtual machines.
      capabilities: ["storage", "vms"],
      online: true,
      startedAt: "2026-05-01T06:00:00.000Z",
    },
  ]);
  expect(seen.pools).toMatchObject([
    {
      id: "home-server/fast",
      machineId: "home-server",
      condition: "healthy",
      usage: { usedBytes: 300, totalBytes: 1000 },
      contents: [
        { label: "jellyfin", bytes: 300, appId: "home-server/jellyfin" },
      ],
    },
  ]);
  expect(seen.vms).toEqual([
    {
      id: "home-server/debian",
      machineId: "home-server",
      name: "debian",
      state: "running",
      cpus: 4,
      memoryBytes: 8 * 1024 ** 3,
      startsWithMachine: true,
      actions: ["stop", "restart"],
    },
  ]);
  expect(seen.alerts).toEqual([]);
});

test("live statistics count the file cache as free memory", async () => {
  const server = startServer();
  const { seen, connected } = startDriver(server);
  await connected();
  // plugins/reporting/realtime_reporting/cpu.py and memory.py
  server.emit(statistics, {
    cpu: { cpu: { usage: 12.5, temp: 40 } },
    memory: {
      arc_size: 50,
      physical_memory_total: 100,
      physical_memory_available: 30,
    },
  });
  await until(() => seen.machines?.[0]?.cpuUse !== undefined);
  expect(seen.machines?.[0]).toMatchObject({
    cpuUse: 0.125,
    memory: { usedBytes: 20, totalBytes: 100 },
  });
});

test("live statistics come back even when TrueNAS first refuses to send them again", async () => {
  const server = startServer();
  const target = {
    name: machine.name,
    url: socketUrl(server.url),
    certificateSha256: certificate.sha256,
  };
  const stop = new AbortController();
  cleanups.push(() => stop.abort());
  const rpc = await connect(target, stop.signal, 20);
  await login(rpc.call, machine.name, "snakeden", "1-correct-key");
  let events = 0;
  await rpc.subscribe(statistics, () => events++);

  const working = server.methods["core.subscribe"]!;
  let refusals = 0;
  server.methods["core.subscribe"] = () => {
    if (++refusals === 2) server.methods["core.subscribe"] = working;
    throw new FakeError("EFAULT", "Netdata isn't ready");
  };
  server.endSubscriptions(statistics);
  await until(() => {
    server.emit(statistics, {});
    return events > 0;
  });
});

test("changes in TrueNAS arrive without waiting for the next full read", async () => {
  const server = startServer();
  const { seen, connected } = startDriver(server);
  await connected();

  server.state.vms[0]!.status.state = "STOPPED";
  // The event itself carries raw libvirt states, such as SHUTOFF (plugins/vm/events.py).
  server.emit("vm.query", { status: { state: "SHUTOFF" } });
  await until(() => seen.vms?.[0]?.state === "stopped");
  expect(seen.vms?.[0]?.actions).toEqual(["start"]);

  server.state.pools = [
    pool("fast", [group("MIRROR", [leaf("sda"), leaf("sdb", "FAULTED")])], {
      status: "DEGRADED",
      healthy: false,
    }),
  ];
  server.emit("pool.query", {});
  await until(() => seen.pools?.[0]?.condition === "degraded");
});

test("alerts are readable, and dismissed ones and good news are left out", async () => {
  const server = startServer();
  server.state.alerts = [
    alert("ZpoolCapacityWarning", "WARNING", "Pool <b>fast</b> is at 91%."),
    alert("Unknown", "CRITICAL", "Something<br>broke"),
    alert("ReplicationSuccess", "INFO", 'Replication "x" succeeded.'),
    { ...alert("NTPHealthCheck", "WARNING", "Old"), dismissed: true },
  ];
  const { seen, connected } = startDriver(server);
  await connected();
  expect(seen.alerts).toEqual([
    {
      id: "truenas:home-server/uuid-ZpoolCapacityWarning",
      machineId: "home-server",
      isAboutStorage: true,
      source: "truenas:home-server",
      level: "warning",
      title: "Pool fast is at 91%",
      since: "2026-05-30T10:00:00.000Z",
    },
    expect.objectContaining({ level: "critical", title: "Something" }),
  ]);
});

test("a failed backup shows up once, and not at all after it was dismissed", async () => {
  const server = startServer();
  server.state.cloudBackups = [
    {
      id: 3,
      description: "Photos",
      enabled: true,
      locked: false,
      schedule: { minute: "0", hour: "3", dom: "*", month: "*", dow: "*" },
      credentials: { provider: { password: "secret" } },
      job: {
        state: "FAILED",
        time_started: { $date: Date.now() - 1000 },
        time_finished: { $date: Date.now() },
        error: "[EFAULT] No space left",
      },
    },
  ];
  const own = alert("CloudBackupTaskFailed", "ERROR", "Failed.", { id: 3 });
  server.state.alerts = [own];
  const { seen, connected } = startDriver(server);
  await connected();
  expect(seen.alerts?.map((entry) => entry.text)).toEqual(["No space left."]);

  // TrueNAS keeps its alert until a run succeeds, so it is still the same failure.
  const [failure] = seen.alerts!;
  const job = (server.state.cloudBackups as { job: { state: string } }[])[0]!
    .job;
  job.state = "RUNNING";
  server.dropConnections();
  await until(() => seen.alerts?.[0]?.title === "Failed");
  expect(seen.alerts).toMatchObject([{ id: failure!.id, level: "critical" }]);
  job.state = "FAILED";
  server.dropConnections();
  await until(() => seen.alerts?.[0]?.title !== "Failed");
  expect(seen.alerts).toEqual([failure!]);

  own.dismissed = true;
  server.emit("alert.list", {});
  await until(() => seen.alerts?.length === 0);
});

test("a backup that fails again after its alert was dismissed is reported again", async () => {
  const day = 24 * 3_600_000;
  const ago = (ms: number) => ({ $date: Date.now() - ms });
  const failed = (id: number, ended: number) => ({
    id,
    description: `Backup ${id}`,
    enabled: true,
    locked: false,
    schedule: { minute: "0", hour: "3", dom: "*", month: "*", dow: "*" },
    job: { state: "FAILED", time_finished: ago(ended), error: "No space" },
  });
  // TrueNAS keeps one alert for all failures of a task, with the date of the first one.
  const dismissed = (id: number, first: number) => ({
    ...alert("CloudBackupTaskFailed", "ERROR", "Failed.", { id }),
    uuid: `uuid-${id}`,
    datetime: ago(first),
    dismissed: true,
  });
  const server = startServer();
  const again = failed(1, 1000);
  server.state.cloudBackups = [again, failed(2, 21 * day)];
  server.state.alerts = [dismissed(1, 21 * day), dismissed(2, 21 * day)];
  const { seen, connected } = startDriver(server);
  await connected();
  expect(seen.alerts?.map(({ title }) => title)).toEqual([
    'Cloud backup "Backup 1" failed',
  ]);

  // The next run hasn't worked yet, so the failure isn't over.
  const { id } = seen.alerts![0]!;
  again.job.state = "RUNNING";
  server.dropConnections();
  await until(
    () => seen.alerts?.[0]?.title !== 'Cloud backup "Backup 1" failed',
  );
  expect(seen.alerts).toMatchObject([{ id, title: "Failed" }]);
});

test("a failure that someone dismissed stays away after a restart of the den", async () => {
  const hour = 3_600_000;
  const server = startServer();
  server.state.cloudBackups = [
    {
      id: 3,
      description: "Photos",
      enabled: true,
      locked: false,
      schedule: { minute: "0", hour: "3", dom: "*", month: "*", dow: "*" },
      job: {
        state: "FAILED",
        time_finished: { $date: Date.now() - hour },
        error: "No space",
      },
    },
  ];
  // It has failed every night since then.
  const own = {
    ...alert("CloudBackupTaskFailed", "ERROR", "Failed.", { id: 3 }),
    datetime: { $date: Date.now() - 72 * hour },
  };
  server.state.alerts = [own];
  const database = openTestDatabase();
  const first = startDriver(server, { database });
  await first.connected();
  expect(first.seen.alerts).toHaveLength(1);
  own.dismissed = true;
  server.emit("alert.list", {});
  await until(() => first.seen.alerts?.length === 0);
  await first.stop();

  const second = startDriver(server, { database });
  await second.connected();
  expect(second.seen.alerts).toEqual([]);
});

test("a backup of a locked folder shows up once", async () => {
  const server = startServer();
  server.state.cloudBackups = [
    {
      id: 3,
      description: "Photos",
      enabled: true,
      locked: true,
      schedule: { minute: "0", hour: "3", dom: "*", month: "*", dow: "*" },
      job: null,
    },
  ];
  server.state.alerts = [
    alert("TaskLocked", "WARNING", 'CloudBackup task "/mnt/x" is locked.', {
      id: 3,
      type: "CloudBackup",
    }),
  ];
  const { seen, connected } = startDriver(server);
  await connected();
  expect(seen.alerts?.map(({ title }) => title)).toEqual([
    'Cloud backup "Photos" can\'t run because its folder is locked',
  ]);
});

test("a failed disk shows up while the sizes of the folders take long", async () => {
  const server = startServer();
  server.state.datasets = [dataset("fast", { own: 300, available: 700 })];
  const { seen, connected } = startDriver(server);
  await connected();

  server.methods["pool.dataset.query"] = () => new Promise(() => {});
  server.methods["disk.temperatures"] = () => new Promise(() => {});
  server.state.pools = [
    pool("fast", [group("MIRROR", [leaf("sda"), leaf("sdb", "FAULTED")])], {
      status: "DEGRADED",
      healthy: false,
    }),
  ];
  server.state.alerts = [
    alert("VolumeStatus", "CRITICAL", "Pool fast is DEGRADED", {
      volume: "fast",
    }),
  ];
  server.emit("alert.list", {});
  server.emit("pool.query", {});
  await until(() => seen.pools?.[0]?.condition === "degraded");
  expect(seen.pools?.[0]).toMatchObject({
    toleratesFailures: 0,
    usage: { usedBytes: 300, totalBytes: 1000 },
  });
  await until(
    () => seen.alerts?.[0]?.title === "Disk sdb in pool fast has failed",
  );
});

test("a pool shows its state even when the list of folders fails from the start", async () => {
  const server = startServer();
  server.methods["pool.dataset.query"] = () => {
    throw new FakeError("EFAULT", "Busy");
  };
  const { seen, connected } = startDriver(server);
  await connected();
  expect(seen.pools?.[0]?.condition).toBe("healthy");
  expect(seen.alerts?.[0]?.title).toBe("Couldn't load storage on Home server");
});

test("a pool that can't be opened, or is being checked, keeps what was known about it", async () => {
  const server = startServer();
  server.state.datasets = [
    dataset("fast", { available: 700 }, [
      dataset("fast/apps", {}, [dataset("fast/apps/jellyfin", { own: 300 })]),
    ]),
  ];
  const { seen, connected } = startDriver(server);
  await connected();
  const { usage, contents, checkedAt } = seen.pools![0]!;
  expect(contents).toHaveLength(1);
  expect(checkedAt).toBeString();

  const { scan } = server.state.pools[0]!;
  const running = { ...scan!, state: "SCANNING", end_time: null };
  server.state.pools = [pool("fast", [leaf("sda")], { scan: running })];
  server.emit("pool.query", {});
  await until(() => seen.pools?.[0]?.disks.length === 1);
  expect(seen.pools?.[0]?.checkedAt).toBe(checkedAt);

  server.state.pools = [
    pool("fast", [], {
      status: "OFFLINE",
      healthy: false,
      status_code: null,
      scan: null,
      topology: null,
    }),
  ];
  server.state.datasets = [];
  server.emit("pool.query", {});
  await until(() => seen.pools?.[0]?.condition === "failed");
  expect(seen.pools?.[0]).toMatchObject({ usage, contents, checkedAt });
});

test("one part that can't be read becomes an alert and leaves the rest alone", async () => {
  const server = startServer();
  server.methods["cloudsync.query"] = () => {
    throw new FakeError("EFAULT", "Database is locked");
  };
  const { seen, connected } = startDriver(server);
  await connected();
  expect(seen.pools).toHaveLength(1);
  expect(seen.alerts).toMatchObject([
    {
      title: "Couldn't load backup tasks on Home server",
      text: "What is shown may be old. Database is locked.",
      hidesOthers: true,
    },
  ]);
});

test("alerts that were read before are still known when reading them fails", async () => {
  const server = startServer();
  server.state.alerts = [alert("Disk", "CRITICAL", "Disk sda is failing.")];
  const { seen, connected } = startDriver(server);
  await connected();
  server.methods["alert.list"] = () => {
    throw new FakeError("EFAULT", "Not ready");
  };
  server.emit("alert.list", {});
  await until(() => seen.alerts?.length === 2);
  expect(seen.alerts?.map(({ title }) => title)).toEqual([
    "Disk sda is failing",
    "Couldn't load alerts on Home server",
  ]);
  expect(seen.alerts?.some(({ hidesOthers }) => hidesOthers)).toBe(false);
});

test("the replies never contain a password that isn't needed", async () => {
  const server = startServer();
  const { connected } = startDriver(server);
  await connected();
  for (const method of [
    "vm.query",
    "cloud_backup.query",
    "cloudsync.query",
    "replication.query",
  ]) {
    for (const [, options] of server.callsTo(method)) {
      const { select } = options as { select: string[] };
      expect(select).not.toBeEmpty();
      for (const secret of ["devices", "credentials", "password", "job"]) {
        expect(select).not.toContain(secret);
      }
    }
  }
});

test("a wrong key is tried once, with a message that says what to check", async () => {
  const server = startServer();
  const { seen, failed } = startDriver(server, { key: "1-wrong" });
  await failed();
  expect(seen.connection?.problem).toBe(
    'Home server refused the API key. Check that it belongs to the user "snakeden" and wasn\'t revoked.',
  );
  await Bun.sleep(200);
  expect(server.callsTo("auth.login_ex")).toHaveLength(1);
  expect(server.calls).toHaveLength(1);
});

test("a key that is revoked while connected fails at the next login", async () => {
  const server = startServer();
  const { seen, connected, failed } = startDriver(server);
  await connected();
  const pools = seen.pools;
  // TrueNAS drops revoked keys from its login file, so they look like wrong ones
  // (etc_files/pam_tdb.py). Open sessions go on.
  server.state.key = "revoked";
  server.dropConnections();
  await failed();
  await until(() => seen.connection?.problem?.includes("refused the API key"));
  expect(seen.pools).toBe(pools);
});

test("an expired key and a login limit have their own messages", async () => {
  const server = startServer();
  server.state.loginAnswer = "EXPIRED";
  const expired = startDriver(server);
  await expired.failed();
  expect(expired.seen.connection?.problem).toContain("has expired");

  // utils/rate_limit/cache.py
  server.methods["auth.login_ex"] = () => {
    throw new FakeError("EBUSY", "Rate Limit Exceeded");
  };
  const limited = startDriver(server);
  await limited.failed();
  expect(limited.seen.connection?.problem).toContain("too many");
});

test("a user without enough rights is told which ones it needs, and no more", async () => {
  const server = startServer();
  server.methods["pool.query"] = () => {
    throw new FakeError("EACCES", "Not authorized");
  };
  const { seen, failed } = startDriver(server);
  await failed();
  expect(seen.connection?.problem).toContain(
    "Give it the roles Readonly Admin and VM Write",
  );
});

test("a changed certificate stops the driver before it sends the key", async () => {
  const server = startServer();
  const old = makeCertificate();
  const { seen, failed } = startDriver(server, {
    certificateSha256: old.sha256,
  });
  await failed();
  expect(seen.connection?.problem).toContain(
    `has changed. If you renewed it, set certificate_sha256 in the machine list to ${certificate.sha256} and restart SnakeDen.`,
  );
  expect(server.calls).toEqual([]);
});

test("a lost connection comes back by itself and keeps the last values", async () => {
  const server = startServer();
  const { seen, history, connected } = startDriver(server);
  await connected();
  history.length = 0;
  server.dropConnections();
  await until(() => seen.connection?.state === "failed");
  expect(history).toEqual([
    {
      connection: {
        state: "failed",
        problem: "The connection to Home server was lost.",
      },
    },
  ]);
  await connected();
});

test("an expired session logs in again", async () => {
  const server = startServer();
  const { connected, seen } = startDriver(server);
  await connected();
  const working = server.methods["vm.query"]!;
  server.methods["vm.query"] = () => {
    server.methods["vm.query"] = working;
    throw new FakeError("ENOTAUTHENTICATED", "Not authenticated");
  };
  server.emit("vm.query", {});
  await until(() => server.callsTo("auth.login_ex").length === 2);
  await until(() => seen.connection?.state === "connected");
});

test("stopping the driver ends its connection", async () => {
  const server = startServer();
  const { connected, stop } = startDriver(server);
  await connected();
  await stop();
  await until(() => server.openConnections === 0);
  const before = server.connections;
  await Bun.sleep(100);
  expect(server.connections).toBe(before);
});

test("stopping waits until the guest is really off", async () => {
  const server = startServer();
  server.state.shutdownMs = 100;
  const { seen, connected, change, steps } = startDriver(server);
  await connected();
  await change("stop");
  expect(server.state.vms[0]?.status.state).toBe("STOPPED");
  expect(seen.vms?.[0]?.state).toBe("stopped");
  expect(steps).toEqual(["Shutting down"]);
});

for (const action of ["stop", "restart"] as const) {
  test(`${action} never cuts the power when the guest ignores it`, async () => {
    const server = startServer();
    server.state.shutdownMs = Number.POSITIVE_INFINITY;
    server.state.vms[0]!.shutdown_timeout = 0.05;
    const { seen, connected, change } = startDriver(server);
    await connected();
    await expect(change(action)).rejects.toThrow(
      "is still running. Shut it down from inside, or try again.",
    );
    expect(seen.vms?.[0]?.state).toBe("running");
    expect(server.callsTo("vm.stop")).toEqual([
      [7, { force: false, force_after_timeout: false }],
    ]);
    const methods = server.calls.map((call) => call.method);
    for (const forbidden of ["vm.poweroff", "vm.restart", "vm.start"]) {
      expect(methods).not.toContain(forbidden);
    }
  });
}

test("a restart shuts down first and then starts", async () => {
  const server = startServer();
  const { connected, change, steps, seen } = startDriver(server);
  await connected();
  await change("restart");
  expect(steps).toEqual(["Shutting down", "Starting"]);
  expect(seen.vms?.[0]?.state).toBe("running");
});

test("too little memory is explained", async () => {
  const server = startServer();
  server.state.vms = [vm(7, "debian", "STOPPED")];
  server.methods["vm.start"] = () => {
    // plugins/vm/memory.py
    throw new FakeError("ENOMEM", "Cannot guarantee memory for guest debian");
  };
  const { connected, change } = startDriver(server);
  await connected();
  await expect(change("start")).rejects.toThrow(
    "debian needs 8 GB of memory, and Home server doesn't have that much free. Stop another VM or an app, then try again.",
  );
});

test("a paused guest goes on when it is started", async () => {
  const server = startServer();
  server.state.vms = [vm(7, "debian", "SUSPENDED")];
  const { connected, change, seen } = startDriver(server);
  await connected();
  await change("start");
  expect(server.callsTo("vm.resume")).toEqual([[7]]);
  expect(seen.vms?.[0]?.state).toBe("running");
});

test("a shutdown survives a lost connection", async () => {
  const server = startServer();
  server.state.shutdownMs = 200;
  const { connected, change, steps } = startDriver(server);
  await connected();
  const stopping = change("stop");
  await until(() => server.callsTo("vm.stop").length === 1);
  server.dropConnections();
  await stopping;
  expect(server.state.vms[0]?.status.state).toBe("STOPPED");
  expect(server.callsTo("vm.stop")).toHaveLength(1);
  expect(steps).toContain("Waiting for the connection to Home server");
});

test("a request that got lost is not sent again", async () => {
  const server = startServer();
  server.methods["vm.stop"] = () => {
    server.dropConnections();
    return new Promise(() => {});
  };
  const { connected, change } = startDriver(server);
  await connected();
  await expect(change("stop")).rejects.toThrow(
    "Home server stopped answering before debian could shut down. Try again.",
  );
  expect(server.callsTo("vm.stop")).toHaveLength(1);
});

test("an action ends with a clear message when the connection stays away", async () => {
  const server = startServer();
  server.state.shutdownMs = 60_000;
  const { connected, change } = startDriver(server);
  await connected();
  const stopping = change("stop");
  await until(() => server.callsTo("vm.stop").length === 1);
  server.stop();
  await expect(stopping).rejects.toThrow(
    "Check whether debian is running before you try again.",
  );
  await expect(change("start")).rejects.toThrow("can't be reached right now");
});

test("a slow answer can't bring an old state back, and events don't pile up requests", async () => {
  const server = startServer();
  const { seen, connected } = startDriver(server);
  await connected();

  let open = 0;
  let mostOpen = 0;
  let delay = 200;
  server.methods["alert.list"] = async () => {
    const answer = structuredClone(server.state.alerts);
    open++;
    mostOpen = Math.max(mostOpen, open);
    await Bun.sleep(delay);
    open--;
    return answer;
  };
  server.state.alerts = [alert("Old", "WARNING", "Old problem")];
  server.emit("alert.list", {});
  await until(() => open === 1);
  delay = 10;
  server.state.alerts = [];
  for (let i = 0; i < 5; i++) {
    server.emit("alert.list", {});
    await Bun.sleep(20);
  }
  await Bun.sleep(300);
  expect(seen.alerts).toEqual([]);
  expect(mostOpen).toBe(1);
});

for (const action of ["start", "stop"] as const) {
  test(`${action} looks at the guest when TrueNAS takes too long to answer`, async () => {
    const server = startServer();
    const before = action === "start" ? "STOPPED" : "RUNNING";
    const after = action === "start" ? "RUNNING" : "STOPPED";
    server.state.vms = [vm(7, "debian", before)];
    server.methods[`vm.${action}`] = () => {
      setTimeout(() => (server.state.vms = [vm(7, "debian", after)]), 80);
      return new Promise(() => {});
    };
    const { connected, change } = startDriver(server);
    await connected();
    await change(action);
    expect(server.callsTo(`vm.${action}`)).toHaveLength(1);
  });
}

test("an error that repeats the key doesn't bring it into the log", async () => {
  const server = startServer();
  const key = "1-key-that-nobody-may-see";
  hideInLog([key]);
  const log = spyOn(console, "error").mockImplementation(() => {});
  server.methods["auth.login_ex"] = () => {
    throw new FakeError("EINVAL", `api_key: ${key} is not valid`);
  };
  const { failed } = startDriver(server, { key });
  await failed();
  expect(log).toHaveBeenCalled();
  expect(Bun.inspect(log.mock.calls)).not.toContain(key);
  log.mockRestore();
});
