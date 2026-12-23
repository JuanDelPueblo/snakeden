import { sleep } from "./connection.ts";
import type { MachineApps } from "./machine-apps.ts";
import type {
  AppRequest,
  Job,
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
  /** Only a disk that this machine has reported itself. */
  testDisk(disk: string, length: "short" | "long"): Promise<void>;
  restart(): Promise<void>;
  replaceProgram(program: SignedRelease, step: Step): Promise<void>;
  /** Removes the rest of what `join` has set up: the service, the program and the keys. */
  leave(): Promise<void>;
  apps: Pick<MachineApps, "check" | "change" | "hold" | "seal" | "endingOf">;
  /** Sends the den an encrypted file. */
  tellSealed(id: string, text: string): void;
};

/** Carried out after the den has heard that the request succeeded, because nothing can be told later. */
type Farewell = () => Promise<void>;

/** Those with a result. Whoever reads logs gets lines instead. */
type Handled = Exclude<RequestKind, "follow-logs">;
type HandledRequest = Exclude<Request, { kind: "follow-logs" }>;

type Handler<K extends Handled> = {
  /**
   * "read" changes nothing, so it can run at any time and leaves no trace on the disk. The others change
   * something. "app" changes one app. Several apps can change at the same time, and the journal of the
   * engine covers a restart of the service. "quick" and "job" change the machine, one at a time. A "job"
   * gets a process of its own, because it can take long and must go on when the service restarts.
   */
  how: "read" | "app" | "quick" | "job";
  /** It would pull the ground from under an app that is being changed. */
  stopsApps?: true;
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
  "check-apps": { how: "read", run: (_, { apps }) => apps.check() },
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
};

function changesApp<K extends AppRequest["kind"]>(): Handler<K> {
  return {
    how: "app",
    run: (request, { apps }, step) =>
      apps.change(request as unknown as AppRequest, step),
  };
}

const handlerOf = (request: HandledRequest) =>
  handlers[request.kind] as Handler<Handled>;
const changesAnApp = (request: Request | undefined): request is AppRequest =>
  request !== undefined &&
  request.kind !== "follow-logs" &&
  handlers[request.kind].how === "app";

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
  private readonly own = new Set<string>();
  /** The requests that change an app now. */
  private readonly apps = new Map<string, AppRequest>();
  private readonly turns = new Turns(mostAppsAtOnce);
  /** Something is changing that stops the apps. The answer lets them change again. */
  private held: Promise<() => void> | undefined;
  private readonly started = Promise.withResolvers<void>();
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
    { fresh }: { fresh: boolean },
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
      if (!fresh) {
        return refuse("This request took too long to arrive. Try again.");
      }
      if (handler.how === "read") {
        await this.read(id, request);
        return true;
      }
      // What an earlier process has left has to be settled before.
      await this.started.promise;
      const problem = this.whyNot(request, handler);
      if (problem) return refuse(problem);
      this.own.add(id);
      if (!jobs.add(id, request, handler.how !== "job")) return false;
      if (changesAnApp(request)) this.apps.set(id, request);
      else if (handler.stopsApps) this.hold();
    } catch (error) {
      // For example a full disk. Without a record, nothing may start.
      this.own.delete(id);
      return refuse(problemOf(error));
    }

    this.added.resolve();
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
        // Some steps are over before the next look.
        const onStep = () => this.added.resolve();
        await carryOut(id, request, this.options, onStep).finally(() =>
          this.turns.giveBack(),
        );
        return;
      }
      await this.held;
      if (handler.how === "job") return await runner.start(id);
      const farewell = await carryOut(id, request, this.options);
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
      this.added.resolve();
    }
  }

  private whyNot(
    request: HandledRequest,
    handler: Handler<Handled>,
  ): string | undefined {
    const running = this.options.jobs
      .list()
      .filter(({ status }) => status === "running");
    if (this.ending || running.some(({ app }) => app === undefined)) {
      return "This machine is still busy with another change. Try again when it's done.";
    }
    // Stopping an app ends its automation.
    const isStop = request.kind === "app-action" && request.action === "stop";
    const isBusy =
      changesAnApp(request) &&
      this.apps
        .values()
        .some(
          ({ app, kind }) =>
            app === request.app && !(isStop && kind === "run-job"),
        );
    if (isBusy) {
      return "This app is still busy with another change. Try again when it's done.";
    }
    if (handler.stopsApps && this.apps.size > 0) {
      return "Apps are being changed on this machine. Try again when that's done.";
    }
    return undefined;
  }

  /** Until the machine is done with itself, no app changes, also not by itself. */
  private hold(): void {
    this.held ??= this.options.machine.apps.hold();
    this.held.catch((error) => {
      console.error("Couldn't hold the apps:", error);
      this.held = undefined;
    });
  }

  private async letGo(): Promise<void> {
    const isBusy = () =>
      this.ending ||
      this.options.jobs
        .list()
        .some(({ status, app }) => status === "running" && !app);
    if (!this.held || isBusy()) return;
    const { held } = this;
    this.held = undefined;
    (await held)();
  }

  /**
   * Ends the changes of apps that were interrupted together with the service before. Everything else waits
   * for it.
   */
  async settle(): Promise<void> {
    const { jobs, machine } = this.options;
    for (const { id, status, app } of jobs.list()) {
      if (status !== "running") continue;
      const request = jobs.request(id);
      if (!app || !changesAnApp(request)) {
        // It goes on in a process of its own.
        if (request && handlerOf(request as HandledRequest).stopsApps) {
          this.hold();
        }
        continue;
      }
      this.own.add(id);
      try {
        const startedAt = jobs.startedAt(id) ?? "";
        const ending = await machine.apps.endingOf(request, startedAt);
        jobs.change(id, { ...ending, step: undefined });
      } catch (error) {
        jobs.change(id, { status: "failed", problem: problemOf(error) });
      }
      this.own.delete(id);
    }
    this.added.resolve();
    this.started.resolve();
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
    return [...this.options.jobs.list().slice(reads.length - 20), ...reads];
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
        for (const { id } of running) await this.lookAfter(id, goneSince);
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
    if (this.own.has(id) || (await runner.isRunning(id))) {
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
          "This stopped before it was done. Check the machine, and try again.",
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
      (step) => {
        jobs.change(id, { step });
        onStep?.();
      },
      id,
    );
    const note = typeof result === "string" ? result : undefined;
    jobs.change(id, { status: "succeeded", step: undefined, note });
    return typeof result === "function" ? result : undefined;
  } catch (error) {
    jobs.change(id, { status: "failed", problem: problemOf(error) });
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
  if (error instanceof AgentProblem) return error.message;
  console.error(error);
  return "Something unexpected went wrong. The log of the machine has the details.";
}
