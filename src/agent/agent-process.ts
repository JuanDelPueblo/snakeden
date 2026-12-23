import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Access, RepoAccess } from "./access.ts";
import { type AgeKey, keyFileIn } from "./age-key.ts";
import type { BackupsOptions } from "./backups/backups.ts";
import type { Backups } from "./backups/types.ts";
import {
  type ChangedFiles,
  type ChangedFilesOptions,
  knownAccounts,
} from "./changed-files.ts";
import { Connection, type ConnectionOptions, sleep } from "./connection.ts";
import { HomeDns, type HomeDnsOptions } from "./home-dns.ts";
import { startLocalServer } from "./local.ts";
import { followApp, LogStreams } from "./log-feed.ts";
import { MachineApps, type MachineAppsOptions } from "./machine-apps.ts";
import {
  MachineBackups,
  type MachineBackupsOptions,
} from "./machine-backups.ts";
import { readMachineFiles } from "./machine-files.ts";
import type { MachineSettings } from "./machine/types.ts";
import { OwnMachine, type OwnMachineOptions } from "./own-machine.ts";
import { placeOf, reachDen } from "./reach.ts";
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
import {
  careForSystem,
  Downloads,
  type SystemCareOptions,
} from "./system-care.ts";
import { addressesOf, type JobStore, type Store } from "./store.ts";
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
      const changed = await changedFiles.listSome().catch((error: unknown) => {
        report("compare the files of the system")(error);
        return undefined;
      });
      return parseReport({
        ...found,
        ...(changed && { changedFiles: changed }),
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
    opened: async () => {
      await Promise.all([
        apps.tellNow().catch(report("tell about the apps")),
        tellMachine(true),
        tellBackups(true),
      ]);
    },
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
  const seal = () => ({
    ...{ run, root: folder, machine: state.machineId },
    ...{ keyFile: keyFileIn(folder), publicKey: options.ageKey()?.publicKey },
    temporary: runtimeFolder,
  });
  const apps = new MachineApps({
    access,
    makeEngine: options.makeEngine(state.machineId),
    readMain: () => readMain(run, folder, state.machineId),
    seal,
    restoreApp: (request, step) => backups.restoreApp(request, step),
    tell: (state) => connection.send({ type: "apps", apps: state }),
    // Git may have something else for the machine too.
    async checked() {
      void homeDns.look().catch(report("look after the names at home"));
      await own.lookAgain();
    },
    runByItself: (app, job) =>
      requests.receive(
        randomUUID(),
        { kind: "run-job", app, job },
        { fresh: true },
      ),
    timing: options.timing?.apps,
  });
  const own = new OwnMachine({
    folder,
    readFiles: () =>
      readMachineFiles({
        ...{ run, root: folder, machine: state.machineId },
        ...{ keyFile: keyFileIn(folder), temporary: runtimeFolder },
      }),
    makeSettings: (readConfig) =>
      options.makeSettings(readConfig, () => {
        const repo = access.repo();
        return reachDen({
          // It may have moved since the start.
          addresses: addressesOf(store.read() ?? state),
          outside: apps.hasDen && repo ? placeOf(repo.url) : undefined,
        });
      }),
    more: () => {
      const dns = homeDns.state();
      return dns ? { dns } : {};
    },
    tell: (state) => connection.send({ type: "machine", machine: state }),
  });
  const homeDns = new HomeDns({
    ...{ run, root: folder, machine: state.machineId, docker: options.docker },
    changed: () => own.hasMore(),
    ...options.timing?.dns,
  });
  const backups = new MachineBackups({
    ...{ run, root: folder, machine: state.machineId, seal },
    makeBackups: (files) =>
      options.makeBackups(state.machineId, files, {
        // Without the config repo there are no apps yet, and the backups still say what they know.
        list: () => apps.list(),
        restoreData: (...given) => apps.requireEngine().restoreData(...given),
      }),
    tell: (state) => connection.send({ type: "backups", backups: state }),
    disksMs: options.timing?.disksMs,
  });
  let isReady = false;
  /** Whatever was interrupted is over. */
  let isSettled = false;
  const downloads = new Downloads(machine.updater);
  const changedFiles = options.makeChangedFiles({
    ...{ run, temporary: runtimeFolder },
    known: async () =>
      isSettled
        ? {
            apps: (await apps.list()).map(({ id }) => id),
            ...knownAccounts(join(folder, "machine")),
          }
        : undefined,
  });
  async function tellBackups(isNewLine = false) {
    if (!isSettled) return;
    await backups.tellNow(isNewLine).catch(report("tell about the backups"));
  }
  async function tellMachine(isNewLine = false) {
    // Before the end of `recover`, half of it is still missing.
    if (!isReady) return;
    await own.tellNow(isNewLine).catch(report("tell about the machine"));
  }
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
      own,
      backups,
      dns: homeDns,
      downloads,
      showFile: (file) => changedFiles.show(file),
      tellFileChange: (id, diff) =>
        connection.send({ type: "file-change", id, diff }),
      tellSealed: (id, text) => connection.send({ type: "sealed", id, text }),
      tellListed: (id, listed) =>
        connection.send({ type: "listed-backups", id, listed }),
      tellEntries: (id, listed) =>
        connection.send({ type: "backup-entries", id, listed }),
      tellSealedBackup: (id, sealed) =>
        connection.send({ type: "sealed-backup", id, ...sealed }),
    },
    tell: (job) => connection.sendJob(job),
    async finished(job: Job) {
      if (/backup|^back-up$|restore/.test(job.kind)) await tellBackups();
      if (job.app) {
        void homeDns.look().catch(report("look after the names at home"));
        return await apps.tellNow().catch(report("tell about the apps"));
      }
      if (job.kind === "control-vm") return await tellMachine();
      if (job.kind === "apply-machine") await tellMachine();
      // Pools and disks can be others by now.
      await connection.sendReport(false).catch(report("report"));
    },
  });

  mkdirSync(runtimeFolder, { recursive: true, mode: 0o700 });
  // A kill in the wrong moment leaves a secret there, which only root can read.
  for (const name of readdirSync(runtimeFolder)) {
    if (!/^(seal|machine|changes)-/.test(name)) continue;
    rmSync(join(runtimeFolder, name), { recursive: true, force: true });
  }
  const local = startLocalServer(runtimeFolder, {
    ...{ apps, own, backups, requests, changedFiles },
  });
  const ready = getReady();
  /** The apps need the pools, so the machine comes first. */
  async function getReady() {
    await own.recover();
    isReady = true;
    await apps.start(signal).catch(report("look after the apps"));
    await backups.recover().catch(report("clear away old backups"));
    isSettled = true;
    await requests.settle();
    // The first one couldn't tell yet what somebody else has changed here.
    void connection.sendReport(false).catch(report("report"));
    void backups.watch(signal).catch(report("look after the backups"));
    void own.watch(signal).catch(report("look after the machine"));
    void homeDns.watch(signal);
    void careForSystem(
      {
        updater: machine.updater,
        look: () => connection.sendReport(true),
        async download(seen) {
          const request = { kind: "download-update" as const, seen };
          await requests.receive(randomUUID(), request, { fresh: true });
        },
        ...options.timing?.system,
      },
      signal,
    );
  }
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
    // Programs that still copy something would go on without anybody.
    const held = isSettled ? backups.hold().catch(() => {}) : undefined;
    await Promise.race([held, sleep(options.timing?.holdMs ?? 20_000)]);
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
  machine: Omit<
    Machine,
    | ("report" | "testDisk" | "apps" | "own" | "backups" | "dns")
    | ("downloads" | "showFile" | "tellFileChange")
    | ("tellSealed" | "tellListed" | "tellEntries" | "tellSealedBackup")
  >;
  /** To find Pi-hole among the containers. */
  docker: HomeDnsOptions["docker"];
  runner: JobRunner;
  reporter: ReturnType<typeof createReporter>;
  architecture: Architecture;
  makeEngine: (
    machine: string,
  ) => (repo: RepoAccess) => ReturnType<MachineAppsOptions["makeEngine"]>;
  makeBackups: (
    machine: string,
    files: Parameters<MachineBackupsOptions["makeBackups"]>[0],
    engine: BackupsOptions["engine"],
  ) => Backups;
  makeChangedFiles: (
    options: ChangedFilesOptions,
  ) => Pick<ChangedFiles, "listSome" | "list" | "show">;
  makeSettings: (
    readConfig: Parameters<OwnMachineOptions["makeSettings"]>[0],
    reachDen: () => Promise<boolean>,
  ) => MachineSettings;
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
    system?: Pick<SystemCareOptions, "now" | "delay" | "roundMs">;
    disksMs?: number;
    holdMs?: number;
    dns?: Partial<HomeDnsOptions>;
  };
};
