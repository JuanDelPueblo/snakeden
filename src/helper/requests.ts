import { sleep } from "./connection.ts";
import type { Job, Request, RequestKind, SignedRelease } from "./protocol.ts";
import type { JobStore } from "./store.ts";
import { HelperProblem, type Step, type SystemUpdater } from "./system.ts";

/** What the requests need from the machine. */
export type Machine = {
  bootId: string;
  updater(): Promise<SystemUpdater>;
  /** Sends the den a new report. */
  report(findUpdates: boolean): Promise<void>;
  /** Only a disk that this machine has reported itself. */
  testDisk(disk: string, length: "short" | "long"): Promise<void>;
  restart(): Promise<void>;
  replaceProgram(program: SignedRelease, step: Step): Promise<void>;
  updatePeriphery(step: Step): Promise<void>;
  removePeriphery(): Promise<void>;
  /** Removes the rest of what `join` has set up: the service, the program and the keys. */
  leave(): Promise<void>;
};

/** Carried out after the den has heard that the request succeeded, because nothing can be told later. */
type Farewell = () => Promise<void>;

type Handler<K extends RequestKind> = {
  /**
   * "read" changes nothing, so it can run at any time and leaves no trace on the disk. "quick" and "job"
   * change something, and only one of them runs at a time. A "job" gets a process of its own, because it
   * can take long and must go on when the service restarts.
   */
  how: "read" | "quick" | "job";
  run(
    request: Extract<Request, { kind: K }>,
    machine: Machine,
    step: Step,
  ): Promise<Farewell | void>;
};

/**
 * Everything that the den can ask for, and nothing else. A request never says which command, file or address
 * to use: that is decided here.
 */
const handlers: { [K in RequestKind]: Handler<K> } = {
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
    async run({ bootId }, machine) {
      if (bootId !== machine.bootId) {
        throw new HelperProblem("This machine has already restarted.");
      }
      return () => machine.restart();
    },
  },
  "install-updates": {
    how: "job",
    async run({ seen }, machine, step) {
      await (await machine.updater()).install(seen, step);
    },
  },
  "go-back": {
    how: "job",
    async run({ seen }, machine, step) {
      const updater = await machine.updater();
      if (!updater.goBack) {
        throw new HelperProblem(
          "This machine can't go back to an earlier version.",
        );
      }
      await updater.goBack(seen, step);
    },
  },
  "update-helper": {
    how: "job",
    run: ({ program }, machine, step) => machine.replaceProgram(program, step),
  },
  "update-periphery": {
    how: "job",
    run: (_, machine, step) => machine.updatePeriphery(step),
  },
  leave: {
    how: "job",
    async run(_, machine, step) {
      // This can fail, so the den has to hear about it.
      step("Stopping what runs the apps");
      await machine.removePeriphery();
      return () => machine.leave();
    },
  },
  // The request that updates Traefik and Komodo gets its function here, as a "job". Its versions must come
  // from a signed or fixed list and not from the den, or the den could run any image.
};

const handlerOf = (request: Request) =>
  handlers[request.kind] as Handler<RequestKind>;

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
type Timing = typeof defaultTiming;

/** Carries out what the den asks for. It runs in the service. */
export class Requests {
  private readonly options: RequestsOptions;
  private readonly timing: Timing;
  /** The last requests that only read, which aren't on the disk. */
  private readonly reads = new Map<string, Job>();
  /** Those that this process carries out itself. After a restart of the service, nobody does. */
  private readonly quick = new Set<string>();
  private added = Promise.withResolvers<void>();
  /** Something has succeeded that takes the machine or the service away in a moment. */
  private ending = false;

  constructor(options: RequestsOptions) {
    this.options = options;
    this.timing = { ...defaultTiming, ...options.timing };
  }

  async receive(
    id: string,
    request: Request,
    { fresh }: { fresh: boolean },
  ): Promise<void> {
    const { jobs, runner, tell } = this.options;
    const handler = handlerOf(request);
    try {
      const known = this.reads.get(id) ?? jobs.read(id);
      if (known) return tell(known);
      const refuse = (problem: string) =>
        tell({ id, kind: request.kind, status: "failed", problem });
      if (!fresh) {
        return refuse("This request took too long to arrive. Try again.");
      }
      if (handler.how === "read") return await this.read(id, request);
      if (this.ending || jobs.list().some((job) => job.status === "running")) {
        return refuse(
          "This machine is still busy with another change. Try again when it's done.",
        );
      }
      if (handler.how === "quick") this.quick.add(id);
      if (!jobs.add(id, request, handler.how === "quick")) return;
    } catch (error) {
      // For example a full disk. Without a record, nothing may start.
      const { kind } = request;
      tell({ id, kind, status: "failed", problem: problemOf(error) });
      return;
    }

    this.added.resolve();
    try {
      if (handler.how === "job") return await runner.start(id);
      const farewell = await carryOut(id, request, this.options);
      if (!farewell) return;
      this.ending = true;
      await sleep(this.timing.farewellMs);
      await farewell();
    } catch (error) {
      this.ending = false;
      jobs.change(id, { status: "failed", problem: problemOf(error) });
      this.added.resolve();
    } finally {
      this.quick.delete(id);
    }
  }

  /** For the report, newest last. The den takes a request that is missing there for one that got lost. */
  list(): Job[] {
    const reads = [...this.reads.values()];
    return [...this.options.jobs.list().slice(reads.length - 20), ...reads];
  }

  /** Tells the den what is written down about the jobs, until `signal` ends it. */
  async watch(signal: AbortSignal): Promise<void> {
    const { jobs, tell, finished } = this.options;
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
            await Promise.race([finished(), sleep(this.timing.reportMs)]);
          }
          tell(job);
        }
        const running = all.filter((job) => job.status === "running");
        for (const { id } of running) await this.lookAfter(id, goneSince);
        busy = running.length > 0;
      } catch (error) {
        console.error("Couldn't look after the jobs:", error);
      }
      await (busy
        ? sleep(this.timing.watchMs, signal)
        : Promise.race([this.added.promise, stopped]));
    }
  }

  /** A process that is gone without a result was killed, or the machine restarted. */
  private async lookAfter(id: string, goneSince: Map<string, number>) {
    const { jobs, runner } = this.options;
    if (this.quick.has(id) || (await runner.isRunning(id))) {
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

  private async read(id: string, request: Request): Promise<void> {
    const { tell, machine } = this.options;
    const { kind } = request;
    const running: Job = { id, kind, status: "running" };
    this.reads.set(id, running);
    const [oldest] = this.reads.keys();
    if (this.reads.size > 5) this.reads.delete(oldest!);
    tell(running);
    let job: Job = { id, kind, status: "succeeded" };
    try {
      await handlerOf(request).run(request as never, machine, () => {});
    } catch (error) {
      job = { id, kind, status: "failed", problem: problemOf(error) };
    }
    this.reads.set(id, job);
    tell(job);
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
  finished?(): Promise<void>;
  timing?: Partial<Timing>;
};

/** Carries out one request and writes down how it goes. Throws only when nothing can be written. */
async function carryOut(
  id: string,
  request: Request,
  { jobs, machine }: { jobs: JobStore; machine: Machine },
): Promise<Farewell | undefined> {
  try {
    const farewell = await handlerOf(request).run(
      request as never,
      machine,
      (step) => void jobs.change(id, { step }),
    );
    jobs.change(id, { status: "succeeded", step: undefined });
    return farewell ?? undefined;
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
  const request = options.jobs.begin(id);
  if (!request || handlerOf(request).how !== "job") return false;
  const farewell = await carryOut(id, request, options);
  if (farewell) {
    // The service has to see the success and send it first.
    await sleep(options.farewellMs ?? defaultTiming.farewellMs * 2);
    await farewell();
  }
  return options.jobs.read(id)?.status !== "failed";
}

function problemOf(error: unknown): string {
  if (error instanceof HelperProblem) return error.message;
  console.error(error);
  return "Something unexpected went wrong. The log of the machine has the details.";
}
