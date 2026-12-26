import { isImageOf } from "../config/image.ts";
import type { Access, RepoAccess } from "./access.ts";
import { fitApps } from "./app-reports.ts";
import { Queue } from "./apps/queue.ts";
import {
  type AppAction,
  type AppEngine,
  AppProblem,
  type AppReport,
  type AppResult,
} from "./apps/types.ts";
import type {
  AppRequest,
  AppsState,
  ConfigAccess,
  Job,
  LogLine,
  Request,
} from "./protocol.ts";
import { cut, sizeOf } from "./log-feed.ts";
import type { RestoreApp } from "./machine-backups.ts";
import type { Main } from "./read-main.ts";
import { Schedules } from "./schedules.ts";
import { type SealOptions, sealSecrets } from "./seal-secrets.ts";
import { AgentProblem, type Step } from "./system.ts";

const defaultTiming = {
  /** The least time between two reports. */
  tellMs: 1_000,
  /** How often to look for news in Git without being asked. */
  fetchMs: 10 * 60_000,
  scheduleMs: 10_000,
  /** How often to ask the repos that automations wait for. */
  watchMs: 15 * 60_000,
  /** How often to look whether it's time to ask the registries about an image. */
  newerMs: 5 * 60_000,
};
/** What the den gets of a log, so that it fits into one message. */
const longestLog = 200 * 1024;
type Timing = typeof defaultTiming;

/** How a change ended that this process didn't see through to its end. */
export type Ending =
  | { status: "succeeded"; note?: string }
  | {
      status: "failed";
      problem: string;
      step?: string;
      recovery?: Job["recovery"];
    };

const actionOf = (request: AppRequest): AppAction => {
  switch (request.kind) {
    case "deploy":
      return "deploy";
    case "app-action":
      return request.action;
    case "undo-app":
      return "undo";
    case "remove-app":
      return "remove";
    case "run-job":
      return "job";
    case "restore-app":
      return "restore";
  }
};

/** The apps of this machine: runs the engine, tells how they are, and does what was asked. */
export class MachineApps {
  private readonly options: MachineAppsOptions;
  private readonly timing: Timing;
  private readonly schedules: Schedules;
  private engine: AppEngine | undefined;
  private stopWatching = new AbortController();
  private signal: AbortSignal | undefined;
  /** Until then, nobody knows anything, and to say nothing is better than to say that there are no apps. */
  private isStarted = false;
  private apps: AppReport[] = [];
  private main: Main | undefined;
  private mistakes: AppsState["mistakes"];
  private checkedAt: string | undefined;
  private isStarting = false;
  /** Ends when the newest access has been taken over. */
  private taking: Promise<unknown> | undefined;
  private isLooking = false;
  /** The config repo may have had something new for a build while another look went on. */
  private isLookDue = false;
  private readonly refreshing = new Queue();
  /** A look at the apps waits for its turn. */
  private isRefreshDue = false;
  /** Why Git can't be read. */
  private gitProblem: string | undefined;
  private isOtherRepo = false;
  private toldAt = -Infinity;
  private telling: Timer | undefined;
  /** Those that `recover` has ended. */
  private recovered: AppResult[] = [];

  constructor(options: MachineAppsOptions) {
    this.options = options;
    this.timing = { ...defaultTiming, ...options.timing };
    this.schedules = new Schedules(
      async (app, job) =>
        // Two apps often have the same time. The second one can be used as usual until its turn.
        this.engine?.mustWait(job)
          ? "later"
          : await options.runByItself(app, job),
      options.now,
    );
  }

  /** Ends what an earlier process has left unfinished. Has to be over before anything else happens. */
  async start(signal: AbortSignal): Promise<void> {
    this.signal = signal;
    const access = this.options.access.repo();
    try {
      if (access) await this.use(access);
    } catch (error) {
      // The clock tries again.
      console.error("Couldn't start to look after the apps:", error);
    }
    this.isStarted = true;
    this.tellSoon();
    const clock = setInterval(
      () => void this.look(),
      this.timing.fetchMs + Math.random() * 1000,
    );
    const schedule = setInterval(
      () => void this.schedules.run(this.apps),
      this.timing.scheduleMs,
    );
    const watch = setInterval(
      () => void this.lookAtRepos(),
      // Not all machines at the same moment.
      this.timing.watchMs * (1 + Math.random() / 10),
    );
    void this.lookAtRepos();
    const newer = setInterval(
      () =>
        this.findNewer({ again: false }).catch((error) =>
          console.error("Couldn't look for newer versions:", error),
        ),
      this.timing.newerMs * (1 + Math.random() / 10),
    );
    signal.addEventListener(
      "abort",
      () => {
        clearInterval(clock);
        clearInterval(watch);
        clearInterval(newer);
        clearInterval(schedule);
        clearTimeout(this.telling);
      },
      { once: true },
    );
    if (access) void this.look();
  }

  /**
   * Takes over how to reach Git and the registry, once `ready` is over. Whoever asks for a look at Git
   * from here on gets it with the new access.
   */
  async setAccess(
    message: ConfigAccess,
    ready: Promise<unknown> = Promise.resolve(),
  ): Promise<void> {
    const taking = this.takeOver(message, Promise.all([ready, this.taking]));
    this.taking = taking.catch(() => {});
    await taking;
    // The token may be the one that was missing.
    if (!this.isOtherRepo && this.engine) await this.look();
    this.tellSoon();
  }

  private async takeOver(
    message: ConfigAccess,
    before: Promise<unknown>,
  ): Promise<void> {
    await before;
    const { access } = this.options;
    const result = access.update(message);
    this.isOtherRepo = result === "other repo";
    if (result === "changed") await this.use(access.repo()!);
  }

  async check(): Promise<void> {
    // The engine before may have a token that is worth nothing anymore.
    await this.taking;
    const engine = this.requireEngine();
    try {
      await engine.check();
      await this.refresh();
      this.checkedAt = new Date().toISOString();
      this.gitProblem = undefined;
      void this.lookAtRepos({ onlyFolders: true });
    } catch (error) {
      this.gitProblem =
        error instanceof AppProblem
          ? error.message
          : "The config repo can't be read. The log of the machine has the details.";
      throw error;
    } finally {
      // Whoever hears that the look is over also knows what it has found.
      this.tell();
      await this.options.checked?.();
    }
  }

  /** Asks the registries for newer versions. Without `again`, only when it's time for that. */
  async findNewer({ again = true } = {}): Promise<void> {
    if (!this.engine) return;
    const { hasNews, problems } = await this.engine.findNewer({ again });
    if (hasNews) {
      await this.refresh();
      this.tell();
    }
    const [first, ...others] = problems;
    // By itself, the machine tries again, and says so only when that goes on for a day.
    if (!again || !first) return;
    throw new AppProblem(
      others.length === 0
        ? first
        : `${problems.length} images couldn't be checked. ${first}`,
    );
  }

  canMakeSpace = async (): Promise<boolean> =>
    (await this.engine?.canMakeSpace()) ?? false;

  /** The answer says what is gone, for the history. */
  async makeSpace(step: Step): Promise<string | undefined> {
    const removed = await this.engine?.makeSpace(step);
    if (!removed) return undefined;
    const { snapshots, images } = removed;
    const what = [
      ...(snapshots > 0
        ? [`${snapshots} old ${snapshots === 1 ? "snapshot" : "snapshots"}`]
        : []),
      ...(images > 0
        ? [`${images} old ${images === 1 ? "image" : "images"}`]
        : []),
    ];
    return what.length > 0 ? what.join(" and ") : undefined;
  }

  /** Whether `list` has all of them. It doesn't when Docker or the config repo is in trouble at the start. */
  get isKnown(): boolean {
    return !!this.engine || !this.options.access.repo();
  }

  async list(): Promise<AppReport[]> {
    return (await this.engine?.list()) ?? [];
  }

  /** The names of the apps, as the last look at them found them. */
  names(): string[] {
    return this.apps.map(({ id }) => id);
  }

  /** Whether the den itself runs here. */
  get hasDen(): boolean {
    return this.apps.some(({ services }) =>
      services.some(({ image }) => isImageOf(image, "snakeden")),
    );
  }

  /** What the den and the command line get to see. */
  state(): AppsState {
    const problem = this.isOtherRepo
      ? 'SnakeDen names another config repo than the one of this machine. If that\'s right, run "sudo snakeden repo" with the new address on the machine.'
      : !this.engine
        ? this.options.access.repo()
          ? "SnakeDen's program on this machine can't look after the apps. Its log has the details."
          : "This machine doesn't know the config repo yet."
        : this.gitProblem;
    const secretsKey = this.options.seal().publicKey;
    const recipients = this.main?.recipients;
    const keyInGit =
      secretsKey &&
      recipients &&
      (recipients.includes(secretsKey)
        ? "yes"
        : recipients.length === 0
          ? "no"
          : "other");
    return fitApps({
      now: new Date().toISOString(),
      ...(this.main && { commit: this.main.commit }),
      ...(this.checkedAt && { checkedAt: this.checkedAt }),
      ...(problem && { problem }),
      ...(secretsKey && { secretsKey }),
      ...(keyInGit && { keyInGit }),
      apps: this.apps,
      ...(this.mistakes && { mistakes: this.mistakes }),
      files: this.main?.files ?? new Map(),
      nextRuns: this.schedules.next(this.apps),
      automations: {
        // The one that the schedules go by.
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
    });
  }

  /** Tells how the apps are now, so that whoever hears of the end of a change also sees its effect. */
  async tellNow(): Promise<void> {
    if (!this.isStarted) return;
    await this.refresh();
    this.tell();
  }

  /** The answer is what else there is to know about a success. */
  async change(request: AppRequest, step: Step): Promise<string | undefined> {
    const engine = this.requireEngine();
    const { app } = request;
    switch (request.kind) {
      case "deploy": {
        const { commit, seen, byItself } = request;
        const result = engine.deploy(app, commit, { seen, byItself }, step);
        return (await result).message;
      }
      case "app-action":
        return (await engine[request.action](app, step)).message;
      case "undo-app":
        await this.requireSame(engine, app, request.seen);
        return (await engine.undo(app, request.snapshot, step)).message;
      case "remove-app": {
        await this.requireSame(engine, app, request.seen);
        const keepData = request.data === "keep";
        return (await engine.remove(app, { keepData }, step)).message;
      }
      case "run-job": {
        const { job, byItself } = request;
        return (await engine.runJob(app, job, { byItself }, step)).message;
      }
      case "restore-app":
        return await this.options.restoreApp(request, step);
    }
  }

  isWaiting = (app: string): boolean => this.engine?.isWaiting(app) ?? false;

  async stopJob(app: string, job: string): Promise<void> {
    await this.requireEngine().stopJob(app, job);
  }

  /** The end of a log, which says the most. */
  async readJobLog(app: string, job: string): Promise<LogLine[]> {
    const options = { lines: 2_000, of: { job } };
    const lines = await this.requireEngine().logs(app, options);
    const kept: LogLine[] = [];
    let left = longestLog;
    for (const { text, ...line } of lines.toReversed()) {
      const one = { ...line, text: cut(text) };
      left -= sizeOf(one);
      if (left < 0) break;
      kept.push(one);
    }
    return kept.reverse();
  }

  /** How a change ended that an earlier process had begun at `startedAt`. */
  async endingOf(request: AppRequest, startedAt: string): Promise<Ending> {
    const action = actionOf(request);
    const report = (await this.list()).find(({ id }) => id === request.app);
    // The journal of the engine is what counts. It has one entry for each change that got far enough.
    const result = [...this.recovered, ...(report?.history ?? [])].find(
      (one) =>
        one.app === request.app &&
        one.action === action &&
        one.startedAt >= startedAt,
    );
    if (result) {
      const { succeeded, message } = result;
      if (succeeded) return { status: "succeeded", note: message };
      const recovered = result.recovery;
      return {
        status: "failed",
        ...(recovered && {
          step: recovered.title,
          recovery: { status: recovered.status, failedAt: recovered.failedAt },
        }),
        problem:
          message ??
          "Something unexpected went wrong. The log of the machine has the details.",
      };
    }
    const isRunning =
      report &&
      ["running", "starting"].includes(report.state) &&
      // Without this, a restart that never began would look like one that worked.
      (action !== "restart" ||
        report.services
          .filter(({ role }) => role === "service")
          .every((one) => one.startedAt && one.startedAt >= startedAt));
    const isDone =
      action === "stop"
        ? report?.stopped
        : (action === "start" || action === "restart") && isRunning;
    if (isDone) return { status: "succeeded" };
    return {
      status: "failed",
      problem:
        action === "job"
          ? "SnakeDen's program on the machine was restarted while this ran, so it was stopped. Run it again."
          : "SnakeDen's program on the machine was restarted before this was done. Try again.",
    };
  }

  /** Keeps every app as it is until the answer is called. */
  async hold(): Promise<() => void> {
    return (await this.engine?.hold()) ?? (() => {});
  }

  /** For whoever reads logs. */
  requireEngine(): AppEngine {
    if (!this.engine) {
      throw new AgentProblem(
        "This machine doesn't know the config repo yet, so it has no apps.",
      );
    }
    return this.engine;
  }

  async seal(
    secret: Extract<Request, { kind: "seal-secrets" }>,
  ): Promise<{ text: string; seen?: string }> {
    this.requireEngine();
    const { publicKey, ...options } = this.options.seal();
    if (!publicKey) {
      throw new AgentProblem("This machine has no key for secrets.");
    }
    return await sealSecrets({ ...options, publicKey }, secret);
  }

  private async use(access: RepoAccess): Promise<void> {
    this.isStarting = true;
    try {
      await this.startEngine(access);
    } finally {
      this.isStarting = false;
    }
  }

  private async startEngine(access: RepoAccess): Promise<void> {
    const engine = this.options.makeEngine(access);
    this.stopWatching.abort();
    this.recovered = await engine.recover();
    for (const { app, action, message } of this.recovered) {
      console.log(`${app}: ended "${action}" from before. ${message ?? ""}`);
    }
    this.engine = engine;
    this.stopWatching = new AbortController();
    const ending = AbortSignal.any([this.signal!, this.stopWatching.signal]);
    await this.refresh();
    this.tellSoon();
    void engine
      .watch(() => {
        // One that waits already sees this too.
        if (this.isRefreshDue) return;
        this.isRefreshDue = true;
        this.refresh()
          .then(() => this.tellSoon())
          .catch((error) => console.error("Couldn't list the apps:", error));
      }, ending)
      .catch((error) => console.error("Couldn't watch the apps:", error));
  }

  /** Begins the automations whose project has a new version. */
  private async lookAtRepos({ onlyFolders = false } = {}): Promise<void> {
    if (!this.engine) return;
    if (this.isLooking) {
      this.isLookDue ||= onlyFolders;
      return;
    }
    this.isLooking = true;
    try {
      for (const { app, job } of await this.engine.findDue({ onlyFolders })) {
        this.schedules.add(app, job);
      }
      await this.schedules.run(this.apps);
    } catch (error) {
      console.error("Couldn't look for new versions:", error);
    } finally {
      this.isLooking = false;
    }
    if (!this.isLookDue) return;
    this.isLookDue = false;
    await this.lookAtRepos({ onlyFolders: true });
  }

  /** One after the other, so that the apps and the commit that they are compared with fit together. */
  private refresh(): Promise<void> {
    return this.refreshing.run(async () => {
      this.isRefreshDue = false;
      const apps = await this.list();
      this.main = await this.options.readMain();
      const { commit } = this.main ?? {};
      this.mistakes = commit && (await this.findMistakes(commit.id));
      this.apps = apps;
    });
  }

  /** Whatever goes wrong here must not hide how the apps are. */
  private async findMistakes(commit: string): Promise<AppsState["mistakes"]> {
    try {
      return await this.options.findMistakes?.(commit);
    } catch (error) {
      console.error("Couldn't check the config repo:", error);
      // Nothing was corrected, so what was found before still counts.
      return this.mistakes;
    }
  }

  /** A look at Git that nobody waits for. */
  private async look(): Promise<void> {
    const access = this.options.access.repo();
    if (!this.engine && access && !this.isStarting) {
      await this.use(access).catch((error) =>
        console.error("Couldn't start to look after the apps:", error),
      );
    }
    if (!this.engine) return;
    await this.check().catch((error) => {
      if (!(error instanceof AgentProblem)) console.error(error);
    });
  }

  private async requireSame(
    engine: AppEngine,
    app: string,
    seen: string,
  ): Promise<void> {
    const report = (await engine.list()).find(({ id }) => id === app);
    if (report?.deployed?.folder !== seen) {
      throw new AgentProblem(
        "Another version of this app runs by now. Look at it and try again.",
      );
    }
  }

  private tellSoon(): void {
    if (!this.isStarted || this.telling || this.signal?.aborted) return;
    const waitMs = this.toldAt + this.timing.tellMs - performance.now();
    this.telling = setTimeout(() => this.tell(), Math.max(0, waitMs));
  }

  private tell(): void {
    clearTimeout(this.telling);
    this.telling = undefined;
    this.toldAt = performance.now();
    this.options.tell(this.state());
  }
}

export type MachineAppsOptions = {
  access: Access;
  makeEngine(repo: RepoAccess): AppEngine;
  /** What the main branch holds, in the copy on this machine. */
  readMain(): Promise<Main | undefined>;
  /** What is wrong in a commit of it. */
  findMistakes?(commit: string): Promise<AppsState["mistakes"]>;
  /** What sealing a secret needs. Without a public key, this machine has none. */
  seal(): Omit<SealOptions, "publicKey"> & { publicKey?: string };
  tell(state: AppsState): void;
  /** Gets the data of an app from a backup. The engine takes it over from there. */
  restoreApp(request: RestoreApp, step: Step): Promise<string | undefined>;
  /** Called after each look at Git, before anybody hears that it's over. */
  checked?(): Promise<void>;
  /** Starts an automation whose time has come. False when it has to wait. */
  runByItself(app: string, job: string): Promise<boolean>;
  now?: () => number;
  timing?: Partial<Timing>;
};
