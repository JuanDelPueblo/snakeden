import { randomUUID } from "node:crypto";
import { sleep } from "./connection.ts";
import type { MachineApps } from "./machine-apps.ts";
import {
  type BackupWork,
  type MachineBackups,
  NeedsAgreement,
} from "./machine-backups.ts";
import type {
  BackupEntries,
  ListedBackups,
  ListedVmCopies,
} from "./backup-shapes.ts";
import type { SealedBackup } from "./seal-backup.ts";
import type { Places } from "./machine/places.ts";
import type { HomeDns } from "./home-dns.ts";
import type { OwnMachine } from "./own-machine.ts";
import type { Downloads } from "./system-care.ts";
import type {
  AppRequest,
  Job,
  LogLine,
  Request,
  RequestKind,
  SignedRelease,
} from "./protocol.ts";
import type { JobStore } from "./store.ts";
import { AgentProblem, type Step, type SystemUpdater } from "./system.ts";

/** What the requests need from the machine. */
export type Machine = {
  bootId: string;
  updater: SystemUpdater;
  /** Sends the den a new report. */
  report(findUpdates: boolean): Promise<void>;
  /** Gets a new version of the system onto the disk. */
  downloads: Pick<Downloads, "run" | "hold">;
  /** Only a disk that this machine has reported itself. */
  testDisk(disk: string, length: "short" | "long"): Promise<void>;
  restart(): Promise<void>;
  replaceProgram(program: SignedRelease, step: Step): Promise<void>;
  /** Removes the rest of what `join` has set up: the service, the program and the keys. */
  leave(): Promise<void>;
  apps: Pick<
    MachineApps,
    | ("check" | "change" | "hold" | "seal" | "endingOf")
    | (
        | "isWaiting"
        | "stopJob"
        | "readJobLog"
        | "makeSpace"
        | "canMakeSpace"
        | "findNewer"
      )
  >;
  own: Pick<
    OwnMachine,
    | ("change" | "changesNetwork" | "endingOf")
    | ("findPlaces" | "forgetLook" | "keep")
  >;
  backups: Pick<
    MachineBackups,
    | "work"
    | "stop"
    | "list"
    | "browse"
    | "seal"
    | "hold"
    | "listVmCopies"
    | "restoreVmCopy"
  >;
  dns: Pick<HomeDns, "pause">;
  /** Sends the den what it has asked for. */
  tellListed(id: string, listed: ListedBackups): void;
  tellEntries(id: string, listed: BackupEntries): void;
  tellVmCopies(id: string, listed: ListedVmCopies): void;
  tellSealedBackup(id: string, sealed: SealedBackup): void;
  tellJobLog(id: string, lines: LogLine[]): void;
  /** Sends the den what somebody has changed in a file of the system. */
  tellFileChange(id: string, diff: string): void;
  /** Only a file that this machine has reported itself. */
  showFile(file: string): Promise<string>;
  /** Sends the den what somebody can choose from. */
  tellPlaces(id: string, places: Places): void;
  /** Sends the den an encrypted file. */
  tellSealed(id: string, sealed: { text: string; seen?: string }): void;
};

/** Carried out after the den has heard that the request succeeded, because nothing can be told later. */
type Farewell = () => Promise<void>;

/** Those with a result. Whoever reads logs or opens a console gets what is there, bit by bit. */
type Followed = "follow-logs" | "open-console";
type Handled = Exclude<RequestKind, Followed>;
export type HandledRequest = Exclude<Request, { kind: Followed }>;

type Handler<K extends Handled> = {
  /**
   * "read" changes nothing, so it can run at any time and leaves no trace on the disk. The others change
   * something. "app" changes one app. Several apps can change at the same time, and the journal of the
   * engine covers a restart of the service. "own" makes the machine what Git says, or changes a VM. It
   * can go on next to changes of apps, and the settings of the machine cover a restart of the service.
   * "backup" goes on next to everything, because it ends when something else needs the machine for itself.
   * The download of a new version is another one of these.
   * "quick" and "job" change the system, one at a time and alone. A "job" gets a process of its own,
   * because it can take long and must go on when the service restarts.
   */
  how: "read" | "app" | "own" | "backup" | "quick" | "job";
  /** It would pull the ground from under an app that is being changed. */
  stopsApps?:
    | true
    | ((request: Extract<Request, { kind: K }>, machine: Machine) => boolean);
  run(
    request: Extract<Request, { kind: K }>,
    machine: Machine,
    step: Step,
    id: string,
  ): Promise<Farewell | string | void>;
};

/**
 * Everything that the den can ask for, and nothing else. A request never says which command, file or address
 * to use: that is decided here.
 */
const handlers: { [K in Handled]: Handler<K> } = {
  report: {
    how: "read",
    run: ({ findUpdates }, machine) => machine.report(findUpdates),
  },
  "test-disk": {
    how: "quick",
    run: ({ disk, length }, machine) => machine.testDisk(disk, length),
  },
  restart: {
    how: "quick",
    stopsApps: true,
    async run({ bootId }, machine) {
      if (bootId !== machine.bootId) {
        throw new AgentProblem("This machine has already restarted.");
      }
      return () => machine.restart();
    },
  },
  "install-update": {
    how: "job",
    stopsApps: true,
    run: ({ seen }, { updater }, step) => updater.install(seen, step),
  },
  "download-update": {
    how: "backup",
    run: (request, { downloads }, step) => downloads.run(request, step),
  },
  "make-space": {
    how: "backup",
    run: (_, { apps }, step) => apps.makeSpace(step),
  },
  "switch-system": {
    how: "job",
    stopsApps: true,
    run: ({ version }, { updater }, step) => updater.switchTo(version, step),
  },
  "resume-updates": {
    how: "job",
    stopsApps: true,
    run: (_, { updater }, step) => updater.resume(step),
  },
  "show-file": {
    how: "read",
    run: async ({ file }, machine, _, id) =>
      machine.tellFileChange(id, await machine.showFile(file)),
  },
  "go-back": {
    how: "job",
    stopsApps: true,
    run: ({ seen }, { updater }, step) => updater.goBack(seen, step),
  },
  "update-agent": {
    how: "job",
    stopsApps: true,
    run: ({ program }, machine, step) => machine.replaceProgram(program, step),
  },
  leave: {
    how: "job",
    stopsApps: true,
    run: async (_, machine) => () => machine.leave(),
  },
  "check-apps": {
    how: "read",
    run({ looksAtMachine }, { apps, own }) {
      if (looksAtMachine) own.forgetLook();
      return apps.check();
    },
  },
  "find-newer": { how: "read", run: (_, { apps }) => apps.findNewer() },
  "seal-secrets": {
    how: "read",
    run: async (request, machine, _, id) =>
      machine.tellSealed(id, await machine.apps.seal(request)),
  },
  deploy: changesApp(),
  "app-action": changesApp(),
  "undo-app": changesApp(),
  "remove-app": changesApp(),
  "run-job": changesApp(),
  "stop-job": {
    how: "read",
    run: ({ app, job }, { apps }) => apps.stopJob(app, job),
  },
  "read-job-log": {
    how: "read",
    run: async ({ app, job }, machine, _, id) =>
      machine.tellJobLog(id, await machine.apps.readJobLog(app, job)),
  },
  "apply-machine": {
    how: "own",
    // An app that is just being downloaded or tried would fail without a network, and its new version
    // would count as broken. Everything else that is set here, an app can live through.
    stopsApps: ({ seen }, { own }) => own.changesNetwork(seen),
    run: (request, { own }, step) => own.change(request, step),
  },
  // A person has little time for it, so it waits for nothing.
  "keep-machine": { how: "read", run: (_, { own }) => own.keep() },
  "control-vm": changesVm(),
  "delete-vm": changesVm(),
  "save-vm": changesVm(),
  "undo-vm": changesVm(),
  "delete-vm-state": changesVm(),
  "find-places": {
    how: "read",
    run: async (_, machine, __, id) =>
      machine.tellPlaces(id, await machine.own.findPlaces()),
  },
  "restore-app": changesApp(),
  "back-up": worksOnBackups("backup"),
  "check-backups": worksOnBackups("backup"),
  "repair-backups": worksOnBackups("backup"),
  "test-restore": worksOnBackups("backup"),
  "remove-future-backups": worksOnBackups("backup"),
  // Nobody wants to begin these again because of an update of the system.
  "restore-files": worksOnBackups("own"),
  "restore-machine": worksOnBackups("own"),
  "restore-vm-copy": {
    how: "own",
    run: (request, { backups }, step) =>
      backups.restoreVmCopy(request as RestoreVmCopy, step),
  },
  // It ends by itself, and a restart of the service changes nothing about it.
  "pause-blocking": {
    how: "read",
    run: ({ pause }, { dns }) => dns.pause(pause),
  },
  "stop-backup": {
    how: "read",
    run: ({ target }, { backups }) => backups.stop(target),
  },
  "list-backups": {
    how: "read",
    run: async (request, machine, _, id) =>
      machine.tellListed(id, await machine.backups.list(request)),
  },
  "list-vm-copies": {
    how: "read",
    run: async (request, machine, _, id) =>
      machine.tellVmCopies(id, await machine.backups.listVmCopies(request)),
  },
  "browse-backup": {
    how: "read",
    run: async (request, machine, _, id) =>
      machine.tellEntries(id, await machine.backups.browse(request)),
  },
  "seal-backup": {
    how: "read",
    run: async (request, machine, _, id) =>
      machine.tellSealedBackup(id, await machine.backups.seal(request)),
  },
};

function worksOnBackups<K extends BackupWork["kind"]>(
  how: "own" | "backup",
): Handler<K> {
  return {
    how,
    run: (request, { backups }, step) =>
      backups.work(request as unknown as BackupWork, step),
  };
}

function changesVm<K extends VmRequest["kind"]>(): Handler<K> {
  return {
    how: "own",
    run: (request, { own }, step) =>
      own.change(request as unknown as VmRequest, step),
  };
}

function changesApp<K extends AppRequest["kind"]>(): Handler<K> {
  return {
    how: "app",
    run: (request, { apps }, step) =>
      apps.change(request as unknown as AppRequest, step),
  };
}

/** The others are answered by whoever follows them. */
export const isHandled = (request: Request): request is HandledRequest =>
  request.kind !== "follow-logs" && request.kind !== "open-console";
const handlerOf = (request: HandledRequest) =>
  handlers[request.kind] as Handler<Handled>;
const changesAnApp = (request: Request | undefined): request is AppRequest =>
  request !== undefined &&
  isHandled(request) &&
  handlers[request.kind].how === "app";
type VmRequest = Extract<
  Request,
  {
    kind:
      | ("control-vm" | "delete-vm")
      | ("save-vm" | "undo-vm" | "delete-vm-state");
  }
>;
type RestoreVmCopy = Extract<Request, { kind: "restore-vm-copy" }>;
type OwnRequest = Extract<
  Request,
  {
    kind:
      | ("apply-machine" | VmRequest["kind"])
      | ("restore-files" | "restore-machine" | "restore-vm-copy");
  }
>;
const isOwn = (request: Request | undefined): request is OwnRequest =>
  request !== undefined &&
  isHandled(request) &&
  handlers[request.kind].how === "own";
const isBackup = (
  request: Request | undefined,
): request is
  BackupWork | Extract<Request, { kind: "download-update" | "make-space" }> =>
  request !== undefined &&
  isHandled(request) &&
  handlers[request.kind].how === "backup";
/** It ends together with the service, and nothing is half done. */
const wasStopped =
  "SnakeDen's program on the machine was restarted, so this was stopped. Begin it again if you still need it.";

/** Starts processes that outlive the service. */
export type JobRunner = {
  start(id: string): Promise<void>;
  isRunning(id: string): Promise<boolean>;
};

const defaultTiming = {
  /** How long the den has to hear about a success before the line or the machine goes away. */
  farewellMs: 2000,
  watchMs: 500,
  /** How long the end of a job waits for the report that shows its effect. */
  reportMs: 20_000,
  /** How long a process can be gone before its job counts as failed. */
  lostMs: 10_000,
};
/** The machine stays in the hands of the main den, and gets its program from there. */
const onlyForMain: RequestKind[] = ["leave", "update-agent"];
/** More at the same time only makes all of them slower. */
const mostAppsAtOnce = 4;
type Timing = typeof defaultTiming;

/** Carries out what the den asks for. It runs in the service. */
export class Requests {
  private readonly options: RequestsOptions;
  private readonly timing: Timing;
  /** The last requests that only read, which aren't on the disk. */
  private readonly reads = new Map<string, Job>();
  /** Those that this process carries out itself. After a restart of the service, nobody does. */
  private readonly mine = new Set<string>();
  /** The requests that change an app now. */
  private readonly apps = new Map<string, AppRequest>();
  /** Those that change the settings of the machine or a VM now, and whether they stop the apps. */
  private readonly own = new Map<string, OwnRequest & { stopsApps: boolean }>();
  /** Those that work on backups now. */
  private readonly backups = new Set<string>();
  private isMakingSpace = false;
  /** What was removed from a full disk, until there is room to write it down. */
  private readonly unwritten: [
    id: string,
    about: Parameters<JobStore["record"]>[2],
  ][] = [];
  private readonly turns = new Turns(mostAppsAtOnce);
  /** Something is changing that stops the apps. The answer lets them change again. */
  private held: Promise<() => void> | undefined;
  private readonly started = Promise.withResolvers<void>();
  /** Before that, nobody knows how those from before the start have ended. */
  private isSettled = false;
  private readonly listeners = new Set<(job: Job) => void>();
  private added = Promise.withResolvers<void>();
  /** Something has succeeded that takes the machine or the service away in a moment. */
  private ending = false;

  constructor(options: RequestsOptions) {
    this.options = options;
    this.timing = { ...defaultTiming, ...options.timing };
  }

  /** Answers whether it began. In any case, the den hears about it. */
  async receive(
    id: string,
    request: HandledRequest,
    { fresh, den }: { fresh: boolean; den?: Job["den"] },
  ): Promise<boolean> {
    const { jobs, runner } = this.options;
    const { kind } = request;
    const handler = handlerOf(request);
    const refuse = (problem: string) => {
      this.tell({ id, kind, status: "failed", problem });
      return false;
    };
    try {
      const known = this.reads.get(id) ?? jobs.read(id);
      if (known) {
        this.tell(known);
        return false;
      }
      if (den === "home" && onlyForMain.includes(kind)) {
        return refuse("Only the main den can do this.");
      }
      if (!fresh) {
        return refuse("This request took too long to arrive. Try again.");
      }
      if (handler.how === "read") {
        await this.read(id, request);
        return true;
      }
      // What an earlier process has left has to be settled before.
      await this.started.promise;
      const stopsApps = this.stopsApps(request);
      const problem = this.whyNot(request, stopsApps);
      if (problem) return refuse(problem);
      this.mine.add(id);
      if (!jobs.add(id, request, handler.how !== "job", den)) return false;
      if (changesAnApp(request)) this.apps.set(id, request);
      else if (isOwn(request)) this.own.set(id, { ...request, stopsApps });
      else if (isBackup(request)) this.backups.add(id);
      if (stopsApps) this.hold();
    } catch (error) {
      // For example a full disk. Without a record, nothing may start.
      this.mine.delete(id);
      return refuse(problemOf(error));
    }

    this.added.resolve();
    // Some steps are over before the next look.
    const onStep = () => this.added.resolve();
    void this.carryOn(id, request, async () => {
      // An automation can take hours, and is no work for the machine that others have to wait for.
      if (request.kind === "run-job") {
        await carryOut(id, request, this.options);
        return;
      }
      if (changesAnApp(request)) {
        const wait = () =>
          jobs.change(id, { step: "Waiting until other apps are done" });
        await this.turns.take(wait);
        await carryOut(id, request, this.options, onStep).finally(() =>
          this.turns.giveBack(),
        );
        return;
      }
      if (this.stopsApps(request)) await this.held;
      if (handler.how === "job") return await runner.start(id);
      const farewell = await carryOut(id, request, this.options, onStep);
      if (!farewell) return;
      this.ending = true;
      await sleep(this.timing.farewellMs);
      await farewell();
    });
    return true;
  }

  private async carryOn(
    id: string,
    request: HandledRequest,
    work: () => Promise<void>,
  ): Promise<void> {
    const { jobs } = this.options;
    try {
      await work();
    } catch (error) {
      this.ending = false;
      try {
        jobs.change(id, { status: "failed", problem: problemOf(error) });
      } catch (problem) {
        console.error("Couldn't write down how a job ended:", problem);
      }
    } finally {
      this.apps.delete(id);
      this.own.delete(id);
      this.backups.delete(id);
      this.mine.delete(id);
      this.added.resolve();
    }
  }

  private stopsApps(request: HandledRequest): boolean {
    const { stopsApps = false } = handlerOf(request);
    return typeof stopsApps === "function"
      ? stopsApps(request as never, this.options.machine)
      : stopsApps;
  }

  private whyNot(
    request: HandledRequest,
    stopsApps: boolean,
  ): string | undefined {
    const own = [...this.own.values()];
    const isAlone = this.options.jobs
      .list()
      .some(
        ({ id, status, app }) =>
          status === "running" &&
          app === undefined &&
          !this.own.has(id) &&
          !this.backups.has(id),
      );
    // A backup ends by itself when something needs the machine alone.
    const isNextToApps =
      changesAnApp(request) || isOwn(request) || isBackup(request);
    if (
      this.ending ||
      isAlone ||
      own.some((one) => !isNextToApps || (one.stopsApps && !isOwn(request)))
    ) {
      return "This machine is still busy with another change. Try again when it's done.";
    }
    if (
      request.kind === "apply-machine" &&
      own.some(({ kind }) => kind === "apply-machine")
    ) {
      return "Changes are already being applied to this machine. Try again when that's done.";
    }
    if (
      request.kind === "restore-vm-copy" &&
      own.some(({ kind }) => kind === "apply-machine")
    ) {
      return "The settings of this machine are still being applied. Try again when that's done.";
    }
    if (
      request.kind === "apply-machine" &&
      own.some(({ kind }) => kind === "restore-vm-copy")
    ) {
      return "A VM disk is being restored on this machine. Try again when that's done.";
    }
    if (
      "vm" in request &&
      own.some((one) => "vm" in one && one.vm === request.vm)
    ) {
      return "This VM is still busy with another change. Try again when it's done.";
    }
    // Stopping an app ends its automation.
    const isStop = request.kind === "app-action" && request.action === "stop";
    const isBusy =
      changesAnApp(request) &&
      this.apps.values().some(
        ({ app, kind }) =>
          app === request.app &&
          !(
            kind === "run-job" &&
            // A build that waits for its turn is in nobody's way.
            (isStop || this.options.machine.apps.isWaiting(app))
          ),
      );
    if (isBusy) {
      return "This app is still busy with another change. Try again when it's done.";
    }
    // It can take hours, and nobody wants to begin it again.
    if (stopsApps && own.some(({ kind }) => kind.startsWith("restore-"))) {
      return "Something is being restored on this machine. Try again when that's done.";
    }
    if (stopsApps && this.apps.size > 0) {
      return "Apps are being changed on this machine. Try again when that's done.";
    }
    return undefined;
  }

  /** Until the machine is done with itself, no app changes, also not by itself. */
  private hold(): void {
    this.held ??= this.holdAll();
    this.held.catch((error) => {
      console.error("Couldn't hold the apps:", error);
      this.held = undefined;
    });
  }

  /** The backups first, because they need the apps. */
  private async holdAll(): Promise<() => void> {
    const { apps, backups, downloads } = this.options.machine;
    const release = [await downloads.hold()];
    const releaseAll = () => release.toReversed().forEach((one) => one());
    try {
      release.push(await backups.hold());
      release.push(await apps.hold());
      return releaseAll;
    } catch (error) {
      releaseAll();
      throw error;
    }
  }

  private async letGo(): Promise<void> {
    const isBusy = () =>
      this.ending ||
      this.options.jobs
        .list()
        .some(
          ({ id, status, app }) =>
            status === "running" &&
            !app &&
            !this.backups.has(id) &&
            this.own.get(id)?.stopsApps !== false,
        );
    if (!this.held || isBusy()) return;
    const { held } = this;
    this.held = undefined;
    (await held)();
  }

  /**
   * Ends the changes that were interrupted together with the service before. Everything else waits for it.
   */
  async settle(): Promise<void> {
    const { jobs, machine } = this.options;
    /** On a full disk, the service starts all the same, and `watch` ends these when there is room. */
    const end = (id: string, change: Parameters<typeof jobs.change>[1]) => {
      try {
        jobs.change(id, change);
      } catch (error) {
        console.error("Couldn't write down how a job ended:", error);
      }
    };
    for (const { id, status, app } of jobs.list()) {
      if (status !== "running") continue;
      const request = jobs.request(id);
      const kind = request?.kind;
      const isRestore =
        kind === "restore-files" ||
        kind === "restore-machine" ||
        kind === "restore-vm-copy";
      if (isRestore || isBackup(request)) {
        end(id, { status: "failed", problem: wasStopped });
        continue;
      }
      if (!isOwn(request) && !(app && changesAnApp(request))) {
        // It goes on in a process of its own.
        if (request && this.stopsApps(request as HandledRequest)) this.hold();
        continue;
      }
      this.mine.add(id);
      try {
        const startedAt = jobs.startedAt(id) ?? "";
        const ending = isOwn(request)
          ? await machine.own.endingOf(request)
          : await machine.apps.endingOf(request, startedAt);
        end(id, { step: undefined, recovery: undefined, ...ending });
      } catch (error) {
        end(id, { status: "failed", problem: problemOf(error) });
      }
      this.mine.delete(id);
    }
    this.isSettled = true;
    this.added.resolve();
    this.started.resolve();
  }

  /**
   * Removes what is old when the disk gets full. A disk that is full already has no room for a record, so
   * this one is only written at the end. After a kill, the next look goes on.
   */
  async makeSpace(): Promise<void> {
    const { jobs, machine } = this.options;
    const id = randomUUID();
    if (this.ending || this.isMakingSpace) return;
    this.isMakingSpace = true;
    try {
      if (await machine.apps.canMakeSpace()) {
        const startedAt = new Date().toISOString();
        const note = await machine.apps.makeSpace(() => {});
        const endedAt = new Date().toISOString();
        if (note) this.unwritten.push([id, { startedAt, endedAt, note }]);
      }
    } finally {
      this.isMakingSpace = false;
      // What didn't fit before may fit now.
      while (this.unwritten.length > 0) {
        const [id, about] = this.unwritten[0]!;
        jobs.record(id, { kind: "make-space" }, about);
        this.unwritten.shift();
      }
      this.added.resolve();
    }
  }

  listen(listener: (job: Job) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private tell(job: Job): void {
    this.options.tell(job);
    for (const listener of this.listeners) listener(job);
  }

  /** For the report, newest last. The den takes a request that is missing there for one that got lost. */
  list(): Job[] {
    const reads = [...this.reads.values()];
    const kept = this.options.jobs.list();
    let tooMany = kept.length + reads.length - 20;
    // One that runs stays, however many have begun since then. A first backup can take days.
    const fitting = kept.filter(
      ({ status }) => status === "running" || tooMany-- <= 0,
    );
    return [...fitting, ...reads];
  }

  /** Tells the den what is written down about the jobs, until `signal` ends it. */
  async watch(signal: AbortSignal): Promise<void> {
    const { jobs, finished } = this.options;
    // The first report has those from before the start.
    const told = new Map(jobs.list().map((job) => [job.id, stateOf(job)]));
    const goneSince = new Map<string, number>();
    const stopped = new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    while (!signal.aborted) {
      this.added = Promise.withResolvers();
      let busy = true;
      try {
        const all = jobs.list();
        for (const job of all) {
          if (told.get(job.id) === stateOf(job)) continue;
          told.set(job.id, stateOf(job));
          if (job.status !== "running" && finished) {
            // Whoever sees the end also sees what has changed. A slow report must not hide the end, though.
            await Promise.race([finished(job), sleep(this.timing.reportMs)]);
          }
          this.tell(job);
        }
        const running = all.filter((job) => job.status === "running");
        await this.letGo();
        if (this.isSettled) {
          for (const { id } of running) await this.lookAfter(id, goneSince);
        }
        busy = running.length > 0;
      } catch (error) {
        console.error("Couldn't look after the jobs:", error);
      }
      await Promise.race([
        ...[this.added.promise, stopped],
        ...(busy ? [sleep(this.timing.watchMs, signal)] : []),
      ]);
    }
  }

  /** A process that is gone without a result was killed, or the machine restarted. */
  private async lookAfter(id: string, goneSince: Map<string, number>) {
    const { jobs, runner } = this.options;
    if (this.mine.has(id) || (await runner.isRunning(id))) {
      goneSince.delete(id);
      return;
    }
    const since = goneSince.get(id) ?? performance.now();
    goneSince.set(id, since);
    if (
      performance.now() - since >= this.timing.lostMs &&
      // It may have written its result just before it ended.
      jobs.read(id)?.status === "running"
    ) {
      jobs.change(id, {
        status: "failed",
        problem:
          "The change stopped before it was done. Check the machine, and try again.",
      });
    }
  }

  private async read(id: string, request: HandledRequest): Promise<void> {
    const { machine } = this.options;
    const { kind } = request;
    const running: Job = { id, kind, status: "running" };
    this.reads.set(id, running);
    const [oldest] = this.reads.keys();
    if (this.reads.size > 5) this.reads.delete(oldest!);
    this.tell(running);
    let job: Job = { id, kind, status: "succeeded" };
    try {
      await handlerOf(request).run(request as never, machine, () => {}, id);
    } catch (error) {
      job = { id, kind, status: "failed", problem: problemOf(error) };
    }
    this.reads.set(id, job);
    this.tell(job);
  }
}

const stateOf = (job: Job) => JSON.stringify(job);

export type RequestsOptions = {
  jobs: JobStore;
  runner: JobRunner;
  machine: Machine;
  /** Sends the den the state of a job, when there is a line. */
  tell(job: Job): void;
  /** Sends a new report, because the machine has changed. Called when a job is over. */
  finished?(job: Job): Promise<void>;
  timing?: Partial<Timing>;
};

/** Carries out one request and writes down how it goes. Throws only when nothing can be written. */
async function carryOut(
  id: string,
  request: HandledRequest,
  { jobs, machine }: { jobs: JobStore; machine: Machine },
  onStep?: () => void,
): Promise<Farewell | undefined> {
  try {
    const result = await handlerOf(request).run(
      request as never,
      machine,
      (step, recovery) => {
        jobs.change(id, { step, recovery });
        onStep?.();
      },
      id,
    );
    const note = typeof result === "string" ? result : undefined;
    jobs.change(id, { status: "succeeded", step: undefined, note });
    return typeof result === "function" ? result : undefined;
  } catch (error) {
    const asks = error instanceof NeedsAgreement ? error.asks : undefined;
    jobs.change(id, { status: "failed", problem: problemOf(error), asks });
    return undefined;
  }
}

/** What the process of a job does. False when there is nothing to do for this id. */
export async function runJob(
  id: string,
  options: { jobs: JobStore; machine: Machine; farewellMs?: number },
): Promise<boolean> {
  const request = options.jobs.begin(id) as HandledRequest | undefined;
  if (!request || handlerOf(request).how !== "job") return false;
  const farewell = await carryOut(id, request, options);
  if (farewell) {
    // The service has to see the success and send it first.
    await sleep(options.farewellMs ?? defaultTiming.farewellMs * 2);
    await farewell();
  }
  return options.jobs.read(id)?.status !== "failed";
}

/** Lets a few go at a time, in the order in which they came. */
class Turns {
  private readonly waiting: (() => void)[] = [];
  constructor(private free: number) {}

  async take(onWait: () => void): Promise<void> {
    if (this.free > 0) {
      this.free--;
      return;
    }
    onWait();
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  giveBack(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.free++;
  }
}

function problemOf(error: unknown): string {
  if (error instanceof AgentProblem && error.message !== "") {
    return error.message;
  }
  console.error(error);
  return "Something unexpected went wrong. The log of the machine has the details.";
}
