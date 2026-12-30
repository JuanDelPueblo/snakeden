import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readMachine } from "../config/machine.ts";
import { reportSender } from "./report-sender.ts";
import type { Access, RepoAccess } from "./access.ts";
import { type AgeKey, keyFileIn } from "./age-key.ts";
import type { BackupsOptions } from "./backups/backups.ts";
import type { Backups } from "./backups/types.ts";
import {
  type ChangedFiles,
  type ChangedFilesOptions,
  knownAccounts,
} from "./changed-files.ts";
import { Comeback, type ComebackOptions } from "./comeback.ts";
import { Connection, type ConnectionOptions, sleep } from "./connection.ts";
import { DiskTests, type DiskTestsOptions } from "./disk-tests.ts";
import { HomeDns, type HomeDnsOptions } from "./home-dns.ts";
import { TokenEnds, type TokenEndsOptions } from "./token-ends.ts";
import { startLocalServer } from "./local.ts";
import { followApp, LogStreams } from "./log-feed.ts";
import { MachineApps, type MachineAppsOptions } from "./machine-apps.ts";
import {
  MachineBackups,
  type MachineBackupsOptions,
} from "./machine-backups.ts";
import { readMachineFiles } from "./machine-files.ts";
import { busyPools } from "./machine/pools.ts";
import type { MachineSettings } from "./machine/types.ts";
import { OwnMachine, type OwnMachineOptions } from "./own-machine.ts";
import { inLists, MinuteAverages, minuteMs } from "./past-usage.ts";
import { densToReach, MainLine, placeOf, reachDen } from "./reach.ts";
import {
  type AgentMessage,
  type Architecture,
  agentVersion,
  type DiskReport,
  type HomeDen,
  type Job,
  parseReport,
  type Report,
} from "./protocol.ts";
import { mistakeFinder } from "./mistakes.ts";
import { readMain } from "./read-main.ts";
import type { createReporter } from "./report.ts";
import {
  isHandled,
  type JobRunner,
  type Machine,
  Requests,
} from "./requests.ts";
import type { Run } from "./run.ts";
import type { JobStore, Store } from "./store.ts";
import {
  careForSystem,
  Downloads,
  type SystemCareOptions,
} from "./system-care.ts";
import { AgentProblem } from "./system.ts";
import { UsageReader, type UsageOptions } from "./usage.ts";
import { VmConsoles } from "./vm-console.ts";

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
  /** Who has asked for what waits for an answer. The other den has no use for it. */
  const askers = new Map<string, Line>();
  const answer = (id: string, message: AgentMessage) => {
    (askers.get(id) ?? main).connection.send(message);
    askers.delete(id);
  };
  /** Everything about this machine goes to both dens, and neither of them has to be there. */
  const lines = (): Line[] => (home ? [main, home] : [main]);
  const tell = (message: AgentMessage) => {
    for (const { connection } of lines()) connection.send(message);
  };
  /** Reads everything and sends it to both dens. Throws when that isn't possible. */
  const sendReport = reportSender({
    async read(findUpdates) {
      const found = await reporter.read({ findUpdates });
      const changed = await changedFiles.listSome().catch((error: unknown) => {
        report("compare the files of the system")(error);
        return undefined;
      });
      return parseReport({
        ...found,
        ...(options.host && { host: options.host }),
        ...(changed && { changedFiles: changed }),
        agentVersion,
        tellsUsage: true,
        architecture: options.architecture,
        jobs: requests.list(),
      });
    },
    send(read) {
      disks = new Map(read.disks.map((disk) => [disk.id, disk]));
      for (const { connection } of lines()) connection.sendReport(read);
    },
  });
  let isReading = false;
  /** One at a time. Whoever connects meanwhile gets the one that is being read. */
  async function reportSoon(): Promise<void> {
    if (isReading) return;
    isReading = true;
    await sendReport(false).catch(report("read the state of the machine"));
    isReading = false;
  }

  function newLine(den: "main" | "home"): Line {
    const connection = new Connection({
      store: den === "main" ? store : homeStore(store),
      timing: {
        // The home den may hear of this machine a moment after this machine hears of it.
        ...(den === "home" && { refusedMs: 20_000 }),
        ...options.timing?.connection,
      },
      report: () => void reportSoon(),
      receive(id, request, arrival) {
        if (isHandled(request)) {
          askers.set(id, line);
          void requests
            .receive(id, request, { ...arrival, den })
            .finally(() => {
              // What only reads has answered by now. A change needs no answer but its job.
              askers.delete(id);
            });
          return;
        }
        const isConsole = request.kind === "open-console";
        if (!arrival.fresh) {
          const problem = "This request took too long to arrive. Try again.";
          const type = isConsole ? "console-end" : "log-end";
          return connection.send({ type, id, problem });
        }
        if (isConsole) {
          const { vm, columns, rows } = request;
          void consoles.start(id, vm, { columns, rows });
          return;
        }
        logs.start(id, async (feed, signal) =>
          followApp(apps.requireEngine(), request, feed, signal),
        );
      },
      hear(message) {
        if (message.type === "stop-logs") return logs.stop(message.id);
        if (message.type === "close-console") return consoles.stop(message.id);
        if (message.type === "console-input") {
          return consoles.input(message.id, message.data);
        }
        if (message.type === "console-size") {
          return consoles.resize(message.id, message);
        }
        // The den at home can use this machine, but not decide whom it trusts or where its config is.
        if (den === "home") return;
        if (message.type === "home-den") return trustHome(message.den);
        const { type: _, ...given } = message;
        // Before the end of `start`, two engines could look after the same apps.
        void apps
          .setAccess(given, ready)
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
        // What the den has is from before the line broke.
        void tellKnownUsage();
        tellPast();
      },
      changed(address) {
        if (address === undefined) {
          logs.stopAll();
          consoles.stopAll();
        }
        if (den === "main") mainLine.changed(address !== undefined);
        if (den === "main") options.changed?.(address);
        else options.homeChanged?.(address);
      },
    });
    const logs = new LogStreams({
      send: (message) => connection.send(message),
      waitingBytes: () => connection.waitingBytes(),
      messageBytes: 200 * 1024,
      everyMs: 200,
    });
    // A VM has only one, so somebody in one den can end that of somebody in the other.
    const consoles = new VmConsoles({
      socket: options.incusSocket,
      open: (vm, size) => own.openConsole(vm, size),
      send: (message) => connection.send(message),
      waitingBytes: () => connection.waitingBytes(),
    });
    const line: Line = {
      connection,
      stopAll() {
        logs.stopAll();
        consoles.stopAll();
      },
    };
    return line;
  }
  const mainLine = new MainLine();
  const main = newLine("main");
  let home: Line | undefined;
  let endHome = () => {};
  /** Connects to the den at home, for as long as the main den names it. */
  function openHome(): void {
    endHome();
    home = undefined;
    if (!store.read()?.home) return;
    const ending = new AbortController();
    const line = (home = newLine("home"));
    endHome = () => {
      ending.abort();
      line.stopAll();
    };
    line.connection
      .keep(AbortSignal.any([signal, ending.signal]))
      .catch(report("keep the line to the home den"));
  }
  function trustHome(den: HomeDen | undefined): void {
    try {
      if (store.saveHome(den)) openHome();
    } catch (error) {
      console.error("Couldn't save the home den:", error);
    }
  }

  const seal = () => ({
    ...{ run, root: folder, machine: state.machineId },
    ...{ keyFile: keyFileIn(folder), publicKey: options.ageKey()?.publicKey },
    temporary: runtimeFolder,
  });
  const apps = new MachineApps({
    access,
    makeEngine: options.makeEngine(state.machineId),
    readMain: () => readMain(run, folder, state.machineId),
    findMistakes: mistakeFinder({
      ...{ run, root: folder, machine: state.machineId },
    }),
    seal,
    restoreApp: (request, step) => backups.restoreApp(request, step),
    tell: (state) => tell({ type: "apps", apps: state }),
    // Git may have something else for the machine too.
    async checked() {
      void homeDns.look().catch(report("look after the names at home"));
      void tokenEnds.look().catch(report("ask when a token ends"));
      await own.lookAgain();
    },
    runByItself: (app, job) =>
      requests.receive(
        randomUUID(),
        { kind: "run-job", app, job, byItself: true },
        { fresh: true },
      ),
    timing: options.timing?.apps,
    now: options.now,
  });
  const ownFiles = () =>
    readMachineFiles({
      ...{ run, root: folder, machine: state.machineId },
      ...{ keyFile: keyFileIn(folder), temporary: runtimeFolder },
    });
  const own = new OwnMachine({
    folder,
    readFiles: ownFiles,
    makeSettings: (readConfig) =>
      options.makeSettings(readConfig, () => {
        const repo = access.repo();
        return reachDen({
          // It may have moved since the start.
          addresses: densToReach(store.read() ?? state, mainLine.isNeeded()),
          outside: apps.hasDen && repo ? placeOf(repo.url) : undefined,
        });
      }),
    more: () => {
      const dns = homeDns.state();
      const tokens = tokenEnds.state();
      const untestedDisks = diskTests.untested();
      return {
        ...(dns && { dns }),
        ...(untestedDisks.length > 0 && { untestedDisks }),
        ...(tokens.length > 0 && { tokens }),
        comeback: comeback.current(),
      };
    },
    tell: (state) => tell({ type: "machine", machine: state }),
  });
  const tokenEnds = new TokenEnds({
    readFiles: ownFiles,
    changed: () => own.hasMore(),
    ...options.timing?.tokens,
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
    tell: (state) => tell({ type: "backups", backups: state }),
    seesDisks: options.host !== "container",
    disksMs: options.timing?.disksMs,
  });
  const comeback = new Comeback({
    ...{ folder: join(folder, "machine"), bootId: machine.bootId },
    async read() {
      // Nobody knows the VMs before the first look at them.
      if (!own.vms()) await own.tellNow();
      if (!apps.isKnown || !own.vms()) return undefined;
      return { apps: await apps.list(), vms: own.vms()! };
    },
    changed: () => own.hasMore(),
    ...options.timing?.comeback,
  });
  const diskTests = new DiskTests({
    folder: join(folder, "machine"),
    settings: async () =>
      readMachine((await ownFiles()).toml, () => {}).diskTests,
    read: () => reporter.readDisks(),
    isBusy: () => backups.isBusy() || own.isOnBattery(),
    busyPools: () => busyPools(run),
    start: (id, length) => reporter.startDiskTest(id, length),
    changed: () => own.hasMore(),
    ...options.timing?.diskTests,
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
      report: sendReport,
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
        answer(id, { type: "file-change", id, diff }),
      tellPlaces: (id, places) => answer(id, { type: "places", id, places }),
      tellSealed: (id, sealed) => answer(id, { type: "sealed", id, ...sealed }),
      tellJobLog: (id, lines) => answer(id, { type: "job-log", id, lines }),
      tellListed: (id, listed) =>
        answer(id, { type: "listed-backups", id, listed }),
      tellEntries: (id, listed) =>
        answer(id, { type: "backup-entries", id, listed }),
      tellVmCopies: (id, listed) =>
        answer(id, { type: "vm-copies", id, listed }),
      tellSealedBackup: (id, sealed) =>
        answer(id, { type: "sealed-backup", id, ...sealed }),
    },
    tell: (job) => tell({ type: "job", job }),
    async finished(job: Job) {
      if (/backup|^back-up$|restore/.test(job.kind)) await tellBackups();
      if (job.app) {
        void homeDns.look().catch(report("look after the names at home"));
        return await apps.tellNow().catch(report("tell about the apps"));
      }
      if (/-vm(-state)?$/.test(job.kind)) return await tellMachine();
      if (job.kind === "apply-machine") await tellMachine();
      // Pools and disks can be others by now.
      await sendReport(false).catch(report("report"));
    },
  });

  mkdirSync(runtimeFolder, { recursive: true, mode: 0o700 });
  // A kill in the wrong moment leaves a secret there, which only root can read.
  for (const name of readdirSync(runtimeFolder)) {
    if (!/^(seal|machine|changes)-/.test(name)) continue;
    rmSync(join(runtimeFolder, name), { recursive: true, force: true });
  }
  const { clock: now = Date.now } = options.timing ?? {};
  const averages = new MinuteAverages();
  const usage = new UsageReader({
    ...{ docker: options.docker, incusSocket: options.incusSocket },
    apps: () => apps.names(),
    vms: () =>
      (own.vms() ?? [])
        .filter(({ state }) => state === "running")
        .map(({ name }) => name),
    ...options.timing?.usage,
  });
  const local = startLocalServer(runtimeFolder, {
    ...{ apps, own, backups, requests, changedFiles, usage },
  });
  const ready = getReady();
  /** The apps need the pools, so the machine comes first. */
  async function getReady() {
    await own.recover();
    isReady = true;
    await apps.start(signal).catch(report("look after the apps"));
    await backups.recover().catch(report("clear away old backups"));
    // Whatever follows has to write something.
    await requests.makeSpace().catch(report("make space"));
    isSettled = true;
    await requests.settle();
    // The first one couldn't tell yet what somebody else has changed here.
    void sendReport(false).catch(report("report"));
    void backups.watch(signal).catch(report("look after the backups"));
    void own.watch(signal).catch(report("look after the machine"));
    void homeDns.watch(signal);
    void diskTests.watch(signal);
    void comeback
      .watch(signal)
      .catch(report("see what came back after an outage"));
    if (options.host) return;
    void careForSystem(
      {
        updater: machine.updater,
        look: () => sendReport(true),
        async download(seen) {
          const request = { kind: "download-update" as const, seen };
          await requests.receive(randomUUID(), request, { fresh: true });
        },
        ...options.timing?.system,
      },
      signal,
    );
  }
  const reports = setInterval(() => {
    if (lines().some(({ connection }) => connection.isOpen)) void reportSoon();
  }, options.timing?.reportMs ?? 60_000);
  // A disk that gets full stops every app, so this doesn't wait for a person.
  const space = setInterval(
    () => {
      if (isSettled) void requests.makeSpace().catch(report("make space"));
    },
    options.timing?.spaceMs ?? 10 * 60_000,
  );
  const clock = setInterval(() => {
    // Without a den too, because it shows the last hour later.
    void usage
      .read()
      .then((found) => {
        tell({ type: "usage", ...found });
        const { cores, threads, memory } = found.machine ?? {};
        if (cores === undefined || !threads || !memory) return;
        const busy = {
          processor: cores / threads,
          memory: memory.usedBytes / memory.totalBytes,
        };
        if (averages.add(busy, now())) tellPast();
      })
      .catch(report("tell how busy the machine is"));
  }, options.timing?.usageMs ?? 10_000);
  /** A look right after another one would only see a moment, so a new line gets what is known. */
  async function tellKnownUsage() {
    await usage
      .readOnce()
      .then((found) => tell({ type: "usage", ...found }))
      .catch(report("tell how busy the machine is"));
  }
  function tellPast() {
    const past = averages.past.read(now());
    if (!past) return;
    const { newest, averages: minutes, peaks } = past;
    tell({
      type: "past-usage",
      now: new Date(now()).toISOString(),
      endedAt: new Date(newest * minuteMs).toISOString(),
      ...inLists(minutes),
      peaks: inLists(peaks),
    });
  }
  try {
    const watching = requests.watch(signal);
    openHome();
    await main.connection.keep(signal);
    await watching;
  } finally {
    comeback.end(own.isOnBattery());
    clearInterval(clock);
    clearInterval(reports);
    clearInterval(space);
    endHome();
    main.stopAll();
    // Programs that still copy something would go on without anybody.
    const held = isSettled ? backups.hold().catch(() => {}) : undefined;
    await Promise.race([held, sleep(options.timing?.holdMs ?? 20_000)]);
    await local.stop();
  }
}

/** A line to one den. */
type Line = {
  connection: Connection;
  /** Ends what somebody follows on it. */
  stopAll(): void;
};

/** The same keys, with the den at home in the place of the main one. */
const homeStore = (store: Store): ConnectionOptions["store"] => ({
  read() {
    const state = store.read();
    if (!state?.home) return undefined;
    const { url, denKey } = state.home;
    return { ...state, addresses: [url], given: url, denKey };
  },
  // Only the main den says where the one at home is.
  saveAddresses() {},
});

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
    | ("tellPlaces" | "tellSealed" | "tellListed" | "tellEntries")
    | ("tellVmCopies" | "tellSealedBackup" | "tellJobLog")
  >;
  /** To find Pi-hole among the containers, and what each app needs. */
  docker: HomeDnsOptions["docker"] & UsageOptions["docker"];
  runner: JobRunner;
  reporter: ReturnType<typeof createReporter>;
  architecture: Architecture;
  /** Set when the system of the machine isn't SnakeDen's. */
  host?: Report["host"];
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
  /** Where Incus answers. */
  incusSocket: string;
  /** Where everything is kept. */
  folder: string;
  /** For what is gone after a restart of the machine. */
  runtimeFolder: string;
  changed?: ConnectionOptions["changed"];
  /** The same for the den at home. */
  homeChanged?: ConnectionOptions["changed"];
  /** The clock of the automations. Only tests change it. */
  now?: () => number;
  timing?: {
    reportMs?: number;
    connection?: ConnectionOptions["timing"];
    apps?: MachineAppsOptions["timing"];
    usageMs?: number;
    /** For the minutes of the last hour. */
    clock?: () => number;
    usage?: Pick<UsageOptions, "readText" | "firstLookMs">;
    spaceMs?: number;
    system?: Pick<SystemCareOptions, "now" | "delay" | "roundMs">;
    disksMs?: number;
    holdMs?: number;
    dns?: Partial<HomeDnsOptions>;
    tokens?: Pick<TokenEndsOptions, "api">;
    comeback?: Pick<ComebackOptions, "everyMs" | "patienceMs">;
    diskTests?: Pick<DiskTestsOptions, "now" | "everyMs">;
  };
};
