import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Access, RepoAccess } from "./access.ts";
import { type AgeKey, keyFileIn } from "./age-key.ts";
import { Connection, type ConnectionOptions } from "./connection.ts";
import { startLocalServer } from "./local.ts";
import { followApp, LogStreams } from "./log-feed.ts";
import { MachineApps, type MachineAppsOptions } from "./machine-apps.ts";
import {
  type Architecture,
  agentVersion,
  type DiskReport,
  type Job,
  parseReport,
} from "./protocol.ts";
import { readMain } from "./read-main.ts";
import type { createReporter } from "./report.ts";
import { type JobRunner, type Machine, Requests } from "./requests.ts";
import type { Run } from "./run.ts";
import type { JobStore, Store } from "./store.ts";
import { AgentProblem } from "./system.ts";

/** The service: keeps the line to the den, looks after the apps, and answers the command line. */
export async function runAgent(
  options: AgentOptions,
  signal: AbortSignal,
): Promise<void> {
  const { store, jobs, machine, access, folder, runtimeFolder, run } = options;
  const state = store.read();
  if (!state) throw new AgentProblem("This machine hasn't joined a den.");

  /** What the den may name. Only the ids that come from here go on to the disks. */
  let disks = new Map<string, DiskReport>();
  /** One for all reports, because it remembers what the disks said. */
  const { reporter } = options;
  const connection = new Connection({
    store,
    timing: options.timing?.connection,
    async readReport(findUpdates) {
      const found = await reporter.read({ findUpdates });
      disks = new Map(found.disks.map((disk) => [disk.id, disk]));
      return parseReport({
        ...found,
        agentVersion,
        architecture: options.architecture,
        jobs: requests.list(),
      });
    },
    receive(id, request, arrival) {
      if (request.kind !== "follow-logs") {
        void requests.receive(id, request, arrival);
        return;
      }
      if (!arrival.fresh) {
        const problem = "This request took too long to arrive. Try again.";
        return connection.send({ type: "log-end", id, problem });
      }
      logs.start(id, async (feed, signal) =>
        followApp(apps.requireEngine(), request, feed, signal),
      );
    },
    hear(message) {
      if (message.type === "stop-logs") return logs.stop(message.id);
      const { type: _, ...given } = message;
      // Before the end of `start`, two engines could look after the same apps.
      void ready
        .then(() => apps.setAccess(given))
        .catch((error) =>
          console.error("Couldn't use the config repo:", error),
        );
    },
    opened: () => apps.tellNow().catch(report("tell about the apps")),
    changed(address) {
      if (address === undefined) logs.stopAll();
      options.changed?.(address);
    },
  });
  const logs = new LogStreams({
    send: (message) => connection.send(message),
    waitingBytes: () => connection.waitingBytes(),
    messageBytes: 200 * 1024,
    everyMs: 200,
  });
  const apps = new MachineApps({
    access,
    makeEngine: options.makeEngine(state.machineId),
    readMain: () => readMain(run, folder, state.machineId),
    seal: () => ({
      ...{ run, root: folder, machine: state.machineId },
      ...{ keyFile: keyFileIn(folder), publicKey: options.ageKey()?.publicKey },
      temporary: runtimeFolder,
    }),
    tell: (state) => connection.send({ type: "apps", apps: state }),
    runByItself: (app, job) =>
      requests.receive(
        randomUUID(),
        { kind: "run-job", app, job },
        { fresh: true },
      ),
    timing: options.timing?.apps,
  });
  const requests = new Requests({
    jobs,
    runner: options.runner,
    machine: {
      ...machine,
      report: (findUpdates) => connection.sendReport(findUpdates),
      async testDisk(id, length) {
        const disk = disks.get(id);
        if (!disk) {
          throw new AgentProblem("This disk isn't in the machine anymore.");
        }
        await reporter.startDiskTest(disk.id, length);
      },
      apps,
      tellSealed: (id, text) => connection.send({ type: "sealed", id, text }),
    },
    tell: (job) => connection.sendJob(job),
    finished: (job: Job) =>
      job.app
        ? apps.tellNow().catch(report("tell about the apps"))
        : connection.sendReport(false).catch(report("report")),
  });

  mkdirSync(runtimeFolder, { recursive: true, mode: 0o700 });
  // A kill in the wrong moment leaves a secret there, which only root can read.
  for (const name of readdirSync(runtimeFolder)) {
    if (!name.startsWith("seal-")) continue;
    rmSync(join(runtimeFolder, name), { recursive: true, force: true });
  }
  const local = startLocalServer(runtimeFolder, { apps, requests });
  const ready = apps
    .start(signal)
    .catch(report("look after the apps"))
    .then(() => requests.settle());
  let isAsking = false;
  const clock = setInterval(async () => {
    // Nobody else wants to know it all the time.
    if (!connection.isOpen || isAsking) return;
    isAsking = true;
    await tellUsage().catch(report("tell what the apps need"));
    isAsking = false;
  }, options.timing?.usageMs ?? 30_000);
  async function tellUsage() {
    const usage = await apps.usage();
    if (usage.length > 0) connection.send({ type: "usage", apps: usage });
  }
  try {
    const watching = requests.watch(signal);
    await connection.keep(signal);
    await watching;
  } finally {
    clearInterval(clock);
    logs.stopAll();
    await local.stop();
  }
}

const report = (what: string) => (error: unknown) =>
  console.error(`Couldn't ${what}:`, error);

export type AgentOptions = {
  store: Store;
  jobs: JobStore;
  access: Access;
  /** Undefined when this machine has none. */
  ageKey(): AgeKey | undefined;
  /** What the service adds itself is missing. */
  machine: Omit<Machine, "report" | "testDisk" | "apps" | "tellSealed">;
  runner: JobRunner;
  reporter: ReturnType<typeof createReporter>;
  architecture: Architecture;
  makeEngine: (
    machine: string,
  ) => (repo: RepoAccess) => ReturnType<MachineAppsOptions["makeEngine"]>;
  run: Run;
  /** Where everything is kept. */
  folder: string;
  /** For what is gone after a restart of the machine. */
  runtimeFolder: string;
  changed?: ConnectionOptions["changed"];
  timing?: {
    connection?: ConnectionOptions["timing"];
    apps?: MachineAppsOptions["timing"];
    usageMs?: number;
  };
};
