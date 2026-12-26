import { PastHour } from "../../agent/past-usage.ts";
import { randomUUID } from "node:crypto";
import {
  type ConsoleReader,
  type ConsoleSize,
  NeedsAgreement,
  type OpenConsole,
  Problem,
} from "../../core/drivers.ts";
import type {
  AppsState,
  ConfigAccess,
  DenMessage,
  HomeDen,
  AgentMessage,
  BackupsState,
  Job,
  LogLine,
  OwnState,
  Report,
  Request,
  UsageReport,
} from "../../agent/protocol.ts";
import type { Pace } from "./pace.ts";
import {
  hearPast,
  noteNow,
  past,
  tidy,
  tidyApps,
  tidyBackups,
  tidyOwn,
} from "./report.ts";

/** One open connection to an agent that has proved who it is. */
export type Line = {
  send: (message: DenMessage) => void;
  /** How many messages of the agent have arrived. */
  received: () => number;
  close: () => void;
};

type Follow = {
  onStep?: (title: string, recovery?: Job["recovery"]) => void;
  /** What else there is to know when it has worked. */
  onNote?: (note: string) => void;
  /** How long to wait for the end, and what to say when it doesn't come. */
  limitMs: number;
  late: string;
  /** How long to wait for a lost line. */
  awayMs: number;
};
export type Followed = {
  done: Promise<void>;
  /** Stops waiting. `done` then never settles. */
  drop: () => void;
};
type Waiting = {
  /** The line that the request was sent on. Missing when another den sent it. */
  line?: Line;
  sentAt: number;
  /** Whether the agent has ever named it. */
  known: boolean;
  options: Follow;
  limit: Timer;
  away?: Timer;
  settle: (problem?: Problem) => void;
};

/** Lines that wait for a browser which is slower than the app that writes them. */
const mostLines = 20_000;
type LogReader = {
  tell: (lines: LogLine[]) => void;
  end: (problem?: Problem) => void;
};

type Answer = Extract<
  AgentMessage,
  {
    type:
      | (
          | "sealed"
          | "listed-backups"
          | "backup-entries"
          | "vm-copies"
          | "places"
        )
      | ("sealed-backup" | "file-change" | "job-log");
  }
>;

export type LinkEvent =
  "report" | "apps" | "own" | "backups" | "usage" | "lost";

/** An agent that fails over and over makes a new number each time. */
const mostRuns = 100;
/** As many as a report can have. */
const mostJobs = 20;

/**
 * What the den has with the agent of one machine. It stays while connections come and go, so that a
 * change survives a lost line.
 */
export class Link {
  /** The last one, also while the line is lost. Its dates are on the clock of the den. */
  report: Report | undefined;
  /** What the machine last said about its apps, on the clock of the den. */
  apps: AppsState | undefined;
  /** What it last said about itself, on the clock of the den. */
  own: OwnState | undefined;
  /** The same about its backups. */
  backups: BackupsState | undefined;
  /** How busy it was a moment ago. */
  usage: UsageReport | undefined;
  /** Also what it was before a restart of the machine, which knows nothing about that anymore. */
  readonly past = new PastHour();
  /** Whether there is a line on which a report has arrived. */
  isReady = false;
  /** Aborted when the machine was removed. */
  readonly gone: AbortSignal;
  private readonly ending = new AbortController();
  private line: Line | undefined;
  /** What the machine has said on this line already. The rest is from before it. */
  private readonly fresh = new Set<"apps" | "own">();
  private boot: string | undefined;
  /** How far the clock of the machine is behind that of the den. */
  private clockMs = 0;
  private held: Report | undefined;
  private pause: Timer | undefined;
  private readonly waiting = new Map<string, Waiting>();
  private readonly readers = new Map<string, LogReader>();
  private readonly consoles = new Map<string, ConsoleReader>();
  /** Those who wait for an answer that is more than a success. */
  private readonly answers = new Map<string, (answer: Answer) => void>();
  private readonly listeners = new Set<(event: LinkEvent) => void>();
  /** The processes of the agent that have connected, the last one at the end. */
  private runs: string[] = [];
  /** When the machine was last heard from another process than before, while it counts as copied. */
  private mixedAt: number | undefined;

  constructor(
    readonly id: string,
    readonly name: string,
    private readonly pace: Pace,
    signal: AbortSignal,
    private readonly access: ConfigAccess = {},
    /** The other den that the machine may trust. A home den has no say in that. */
    private readonly home: () => HomeDen | undefined | "no say" = () =>
      undefined,
  ) {
    this.gone = this.ending.signal;
    signal.addEventListener("abort", () => this.stop(), { once: true });
  }

  listen(listener: (event: LinkEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Two machines use the same key, so nobody knows which of them a request would reach. */
  get isCopied(): boolean {
    return (
      this.mixedAt !== undefined &&
      performance.now() - this.mixedAt < this.pace.copiedMs
    );
  }

  /** The machine has a new key, which no copy has. */
  renew(): void {
    this.runs = [];
    this.mixedAt = undefined;
  }

  /** The new line takes the place of the one before. `run` names the process, which joining has no use for. */
  attach(line: Line, run?: string): void {
    const before = this.line;
    if (before) this.detach(before);
    before?.close();
    this.line = line;
    this.fresh.clear();
    if (!run) return;
    this.hearRun(run);
    if (this.home() === "no say") return;
    this.giveAccess();
    this.introduce();
  }

  /** Says how the machine gets to the config repo. */
  giveAccess(): void {
    if (this.home() === "no say") return;
    this.line?.send({ type: "config-access", ...this.access });
  }

  /** Says which den the machine may trust besides this one. */
  introduce(): void {
    const den = this.home();
    if (den === "no say") return;
    this.line?.send({ type: "home-den", ...(den && { den }) });
  }

  detach(line: Line): void {
    if (this.line !== line) return;
    this.line = undefined;
    this.boot = undefined;
    this.held = undefined;
    if (!this.isReady) return;
    this.isReady = false;
    for (const one of this.waiting.values()) this.waitForLine(one);
    for (const { end } of [...this.readers.values()]) {
      const problem = `The connection to ${this.name} was lost. Load the logs again.`;
      end(new Problem(problem, 503));
    }
    for (const { end } of [...this.consoles.values()]) {
      end(new Problem(`The connection to ${this.name} was lost.`, 503));
    }
    this.tell("lost");
  }

  /** Throws when the agent contradicts itself. */
  hear(line: Line, message: AgentMessage): void {
    // It may have been on its way when another line took over.
    if (line !== this.line || message.type === "alive") return;
    if (message.type === "job") {
      const { job } = message;
      for (const report of [this.report, this.held]) {
        if (report) noteJob(report, job);
      }
      // The first report names it too. Before that, nobody could see what it has done.
      if (!this.isReady) return;
      // What a change has done must be on screen when it ends.
      if (job.status !== "running" && this.waiting.has(job.id) && this.held) {
        this.take(line, this.held);
      }
      // An automation shows whether it runs.
      // So does what the other den has begun.
      const isOthers = job.den !== undefined && !this.waiting.has(job.id);
      if (job.kind === "run-job" || isOthers) this.tell("apps");
      this.hearJob(job);
      return;
    }
    if (message.type === "apps") {
      this.apps = tidyApps(message.apps);
      this.fresh.add("apps");
      this.tell("apps");
      return;
    }
    if (message.type === "machine") {
      this.own = tidyOwn(message.machine);
      this.fresh.add("own");
      this.tell("own");
      return;
    }
    if (message.type === "usage") {
      const { type: _, ...usage } = message;
      this.usage = usage;
      noteNow(this.past, usage);
      this.tell("usage");
      return;
    }
    if (message.type === "past-usage") {
      hearPast(this.past, message);
      this.tell("usage");
      return;
    }
    if (message.type === "log" || message.type === "log-end") {
      const reader = this.readers.get(message.id);
      if (message.type === "log") reader?.tell(message.lines);
      else
        reader?.end(message.problem ? new Problem(message.problem) : undefined);
      return;
    }
    if (message.type === "console") {
      const bytes = Buffer.from(message.data, "base64");
      this.consoles.get(message.id)?.tell(bytes);
      return;
    }
    if (message.type === "console-end") {
      const { id, problem } = message;
      this.consoles.get(id)?.end(problem ? new Problem(problem) : undefined);
      return;
    }
    if (message.type === "backups") {
      this.backups = tidyBackups(message.backups);
      this.tell("backups");
      return;
    }
    if (message.type !== "report") {
      this.answers.get(message.id)?.(message);
      return;
    }
    const { report } = message;
    this.boot ??= report.bootId;
    if (report.bootId !== this.boot) {
      throw new Error("A machine can't restart without a new connection.");
    }
    line.send({ type: "heard" });
    if (this.pause) this.held = report;
    else this.take(line, report);
  }

  /** Sends a request once and follows it, also when the line gets lost. */
  request(
    request: Request,
    options: Follow,
    id: string = randomUUID(),
  ): Followed {
    const { line } = this;
    if (!line || !this.isReady) throw this.silent();
    const followed = this.follow(id, options, line);
    line.send({ type: "request", id, after: line.received(), request });
    return followed;
  }

  /** The last lines of an app, and then each new one until `signal` aborts. */
  async *followLogs(
    app: string,
    lines: number,
    signal: AbortSignal,
    service?: string,
  ): AsyncGenerator<LogLine[]> {
    const { line } = this;
    if (!line || !this.isReady) throw this.silent();
    const id = randomUUID();
    let waiting: LogLine[] = [];
    let isOver = false;
    let problem: Problem | undefined;
    let changed = Promise.withResolvers<void>();
    const end = (why?: Problem) => {
      isOver = true;
      problem = why;
      changed.resolve();
    };
    this.readers.set(id, {
      tell(more) {
        waiting = [...waiting, ...more].slice(-mostLines);
        changed.resolve();
      },
      end,
    });
    const leave = () => end();
    signal.addEventListener("abort", leave, { once: true });
    try {
      const after = line.received();
      const request = { kind: "follow-logs" as const, app, service, lines };
      line.send({ type: "request", id, after, request });
      while (!signal.aborted) {
        const batch = waiting;
        waiting = [];
        if (batch.length > 0) yield batch;
        if (waiting.length > 0) continue;
        if (problem) throw problem;
        if (isOver) return;
        await changed.promise;
        changed = Promise.withResolvers();
      }
    } finally {
      signal.removeEventListener("abort", leave);
      this.readers.delete(id);
      if (this.line === line) line.send({ type: "stop-logs", id });
    }
  }

  /** The text console of a VM, for as long as somebody looks at it. */
  openConsole(
    vm: string,
    size: ConsoleSize,
    { tell, end }: ConsoleReader,
  ): OpenConsole {
    const { line } = this;
    if (!line || !this.isReady) throw this.silent();
    const id = randomUUID();
    const leave = (problem?: Problem) => {
      if (!this.consoles.delete(id)) return;
      end(problem);
    };
    this.consoles.set(id, { tell, end: leave });
    const request = { kind: "open-console" as const, vm, ...size };
    line.send({ type: "request", id, after: line.received(), request });
    const say = (message: DenMessage) => {
      if (this.line === line && this.consoles.has(id)) line.send(message);
    };
    return {
      input: (bytes) =>
        say({ type: "console-input", id, data: bytes.toString("base64") }),
      resize: ({ columns, rows }) =>
        say({ type: "console-size", id, columns, rows }),
      close: () => {
        say({ type: "close-console", id });
        leave();
      },
    };
  }

  /** Sends a request whose answer comes as a message of this type. */
  async ask<T extends Answer["type"]>(
    request: Request,
    type: T,
    options: Follow,
  ): Promise<Extract<Answer, { type: T }>> {
    const id = randomUUID();
    let answer: Answer | undefined;
    this.answers.set(id, (given) => (answer = given));
    try {
      await this.request(request, options, id).done;
    } finally {
      this.answers.delete(id);
    }
    if (answer?.type !== type) throw new Problem(options.late, 502);
    return answer as Extract<Answer, { type: T }>;
  }

  /** Waits for the end of a request. Without a line, another den has sent it. */
  follow(id: string, options: Follow, line?: Line): Followed {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const drop = () => {
      clearTimeout(waiting.limit);
      clearTimeout(waiting.away);
      this.waiting.delete(id);
    };
    const waiting: Waiting = {
      line,
      sentAt: performance.now(),
      known: false,
      options,
      limit: setTimeout(
        () => waiting.settle(new Problem(options.late, 504)),
        options.limitMs,
      ),
      settle: (problem) => {
        drop();
        if (problem) reject(problem);
        else resolve();
      },
    };
    this.waiting.set(id, waiting);
    if (!this.isReady) this.waitForLine(waiting);
    return { done: promise, drop };
  }

  silent(): Problem {
    return new Problem(
      `${this.name} doesn't answer. Make sure that it's on, and try again.`,
      503,
    );
  }

  /** The machine was removed. */
  end(): void {
    const { line } = this;
    this.ending.abort();
    this.stop();
    line?.close();
    const gone = new Problem(`${this.name} was removed.`, 404);
    for (const one of [...this.waiting.values()]) one.settle(gone);
    for (const { end } of [...this.readers.values()]) end(gone);
    for (const { end } of [...this.consoles.values()]) end(gone);
  }

  private stop(): void {
    clearTimeout(this.pause);
    for (const { limit, away } of this.waiting.values()) {
      clearTimeout(limit);
      clearTimeout(away);
    }
    this.listeners.clear();
    this.line = undefined;
    this.isReady = false;
  }

  get clockOffMs(): number {
    return this.clockMs;
  }

  /** To the clock of the den. */
  moveDate(date: string): string {
    return past(date, this.clockMs);
  }

  private tell(event: LinkEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private take(line: Line, report: Report): void {
    this.held = undefined;
    clearTimeout(this.pause);
    this.pause = setTimeout(() => {
      this.pause = undefined;
      if (this.held && this.line) this.take(this.line, this.held);
    }, this.pace.reportEveryMs);
    // The way of a message takes a moment, and dates that move with each report would only make noise.
    const apart = Date.now() - Date.parse(report.now);
    if (Math.abs(apart - this.clockMs) > 5000) this.clockMs = apart;
    if (this.report && this.report.bootId !== report.bootId) {
      // The machine has restarted, so what it said about them before isn't true anymore.
      if (this.apps && !this.fresh.has("apps")) {
        const starting = this.apps.apps.map((app) =>
          app.deployed && !app.stopped && app.state !== "missing"
            ? { ...app, state: "starting" as const }
            : app,
        );
        this.apps = { ...this.apps, apps: starting };
      }
      if (this.own && !this.fresh.has("own")) {
        const vms = this.own.vms.map((vm) => ({
          ...vm,
          state: "unknown" as const,
        }));
        this.own = { ...this.own, vms };
      }
    }
    this.report = tidy(report, this.clockMs);
    this.isReady = true;
    this.tell("report");
    for (const [id, one] of [...this.waiting]) {
      clearTimeout(one.away);
      one.away = undefined;
      const job = report.jobs.findLast((job) => job.id === id);
      if (job) this.hearJob(job);
      // The report can be older than the request, but only on the same line and only for a while.
      else if (
        line !== one.line ||
        performance.now() - one.sentAt > this.pace.answerMs
      ) {
        one.settle(
          one.known
            ? new Problem(
                `${this.name} can't say how this ended. Check it before you try again.`,
              )
            : new Problem(
                `${this.name} didn't get the request. Try again.`,
                503,
              ),
        );
      }
    }
  }

  private hearJob({
    id,
    status,
    step,
    recovery,
    problem,
    note,
    asks,
  }: Job): void {
    if (status === "failed") {
      const why = problem ?? `${this.name} can't do that.`;
      this.readers.get(id)?.end(new Problem(why));
      // An older program on the machine doesn't know what a console is.
      this.consoles.get(id)?.end(new Problem(why));
    }
    const waiting = this.waiting.get(id);
    if (!waiting) return;
    waiting.known = true;
    if (step) waiting.options.onStep?.(step, recovery);
    if (status === "succeeded") {
      if (note) waiting.options.onNote?.(note);
      waiting.settle();
    }
    if (status === "failed") {
      const why = problem ?? `${this.name} couldn't do that. Try again.`;
      waiting.settle(asks ? new NeedsAgreement(asks, why) : new Problem(why));
    }
  }

  private waitForLine(waiting: Waiting): void {
    waiting.away ??= setTimeout(
      () =>
        waiting.settle(
          new Problem(
            `The connection to ${this.name} was lost. Check the machine before you try again.`,
            503,
          ),
        ),
      waiting.options.awayMs,
    );
  }

  private hearRun(run: string): void {
    if (this.runs.at(-1) === run) return;
    const now = performance.now();
    if (this.runs.includes(run) || this.isCopied) this.mixedAt = now;
    this.runs = [...this.runs.filter((one) => one !== run), run].slice(
      -mostRuns,
    );
  }
}

function noteJob(report: Report, job: Job): void {
  const place = report.jobs.findIndex(({ id }) => id === job.id);
  if (place < 0) {
    report.jobs.push(job);
    if (report.jobs.length > mostJobs) report.jobs.shift();
  } else report.jobs[place] = job;
}
