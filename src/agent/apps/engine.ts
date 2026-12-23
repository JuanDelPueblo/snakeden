import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { chown, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { connectDocker } from "../docker/docker.ts";
import { type Docker, DockerError, type Project } from "../docker/types.ts";
import { run as runProgram, type Run } from "../run.ts";
import { shorten, writeSafely } from "../store.ts";
import type { Step } from "../system.ts";
import { ConfigRepo } from "./config-repo.ts";
import { createFirewall, type Firewall } from "./firewall.ts";
import {
  defaultTiming,
  type HealthTiming,
  isStoppedByHand,
  judge,
  type Traefik,
  waitUntilHealthy,
} from "./health.ts";
import { type AppPaths, isName, type Layout, layoutOf } from "./layout.ts";
import { endLeftovers, markOf, withMark } from "./leftovers.ts";
import { KeptLogs, readLogs } from "./logs.ts";
import {
  clearPrepared,
  missingMount,
  missingWords,
  prepare,
  type PrepareOptions,
  projectOf,
  requireSpace,
} from "./prepare.ts";
import { changeIdOf, Reports } from "./reports.ts";
import { hideSecrets, Secrets } from "./secrets.ts";
import { Snapshots } from "./snapshots.ts";
import {
  type AppState,
  AppStates,
  type Change,
  type Version,
} from "./state.ts";
import {
  type AppAction,
  type AppEngine,
  type AppLogLine,
  AppProblem,
  type AppReport,
  type AppResult,
  type LogOptions,
  type ReadApp,
} from "./types.ts";
import { Volumes } from "./volumes.ts";
import { isMountPoint, renderGroupOf, timeZoneOf } from "./machine.ts";

export type EngineOptions = {
  /** The name of the folder of this machine in the config repo. */
  machine: string;
  /** The config repo. Its address has no secret in it, and only root can read the file with the token. */
  repo: { url: string; tokenFile?: string };
  /** The age key of this machine. */
  keyFile: string;
  readApp: ReadApp;
  /** Where everything is. */
  root?: string;
  /** The socket of Docker. */
  socket?: string;
  traefik?: Traefik;
  keep?: {
    snapshots: { count: number; days: number };
  };
  /** With less than this on the disk, nothing new is installed. */
  leastFreeBytes?: number;
  // The rest is for tests.
  docker?: Docker;
  firewall?: Firewall;
  run?: Run;
  isMounted?: (path: string) => boolean;
  timing?: Partial<HealthTiming>;
  /** Called between the parts of a change. The change goes on when the answer is there. */
  atPoint?: (name: string) => Promise<void>;
};

export const createAppEngine = (options: EngineOptions): AppEngine =>
  new Engine(options);

/** What a change has done, and what to remember about the app in the same moment. */
type Outcome = {
  state?: Partial<AppState>;
  /** Set when it failed. */
  problem?: string;
  /** What was being done when it failed. The last step, unless something else is said. */
  step?: string;
  message?: string;
  snapshot?: string;
};
type Busy = NonNullable<AppReport["busy"]>;
type Begun = Pick<AppResult, "id" | "startedAt" | "commit" | "job">;

const jobLimitMs = 6 * 3_600_000;
const retryMs = 10 * 60_000;

class Engine implements AppEngine {
  private readonly layout: Layout;
  private readonly docker: Docker;
  private readonly repo: ConfigRepo;
  private readonly states: AppStates;
  private readonly volumes: Volumes;
  private readonly snapshots: Snapshots;
  private readonly firewall: Firewall;
  private readonly keptLogs: KeptLogs;
  private readonly reports: Reports;
  private readonly preparing: PrepareOptions;
  private readonly traefik: Traefik;
  private readonly timing: HealthTiming;
  private readonly keep: { count: number; days: number };
  private readonly isMounted: (path: string) => boolean;
  private readonly atPoint: (name: string) => Promise<void>;

  private readonly busy = new Map<string, Busy>();
  private isHeld = false;
  /** Those who wait until nothing is busy. */
  private readonly waiting = new Set<() => void>();
  private lastRetry = 0;
  private isMeasuring = false;

  constructor(options: EngineOptions) {
    const {
      root = "/var/lib/snakeden",
      socket = "/var/run/docker.sock",
      traefik = { host: "127.0.0.1", port: 443 },
    } = options;
    this.layout = layoutOf(root);
    const run = withMark(options.run ?? runProgram, root);
    this.docker =
      options.docker ??
      connectDocker({
        ...{ run: options.run ?? runProgram, socket },
        ...{ emptyFolder: this.layout.empty, mark: markOf(root) },
      });
    this.repo = new ConfigRepo({
      ...options.repo,
      run,
      folder: this.layout.repo,
    });
    this.states = new AppStates(this.layout);
    this.volumes = new Volumes(run);
    this.snapshots = new Snapshots(this.layout, this.volumes);
    this.firewall = options.firewall ?? createFirewall(run);
    this.keptLogs = new KeptLogs(this.layout);
    this.traefik = traefik;
    this.timing = { ...defaultTiming, ...options.timing };
    this.keep = options.keep?.snapshots ?? { count: 5, days: 14 };
    this.isMounted = options.isMounted ?? isMountPoint;
    this.atPoint = options.atPoint ?? (async () => {});
    const renderGroup = renderGroupOf();
    this.preparing = {
      ...{ layout: this.layout, docker: this.docker, repo: this.repo },
      ...{ readApp: options.readApp, machine: options.machine, traefik },
      secrets: new Secrets({ run, keyFile: options.keyFile }),
      variables: {
        TZ: timeZoneOf(),
        MACHINE: options.machine,
        ...(renderGroup !== undefined && { RENDER_GROUP: renderGroup }),
      },
      leastFreeBytes: options.leastFreeBytes ?? 1024 ** 3,
    };
    this.reports = new Reports({
      ...this.preparing,
      ...{ states: this.states, snapshots: this.snapshots, busy: this.busy },
      isMounted: this.isMounted,
    });
    mkdirSync(this.layout.empty, { recursive: true, mode: 0o700 });
    // Traefik may run as somebody else.
    mkdirSync(this.layout.traefik, { recursive: true, mode: 0o755 });
  }

  async recover(): Promise<AppResult[]> {
    await endLeftovers(this.layout.root);
    await this.clearHalfDone();
    const results = await Promise.all(
      this.states.names().map(async (app) => {
        try {
          return await this.recoverApp(app);
        } catch (error) {
          // One damaged app must not keep the others from starting.
          console.error(`Couldn't look after ${app}:`, error);
          return undefined;
        }
      }),
    );
    return results.filter((one) => one !== undefined);
  }

  list(): Promise<AppReport[]> {
    return this.reports.list();
  }

  async check(): Promise<AppReport[]> {
    await this.repo.fetch();
    this.reports.wake();
    return await this.reports.list();
  }

  usage(): ReturnType<AppEngine["usage"]> {
    return this.reports.usage();
  }

  async watch(
    tell: (apps: AppReport[]) => void,
    signal: AbortSignal,
  ): Promise<void> {
    await this.reports.watch(tell, signal, () => this.lookAfter());
  }

  async deploy(
    app: string,
    commit: string,
    options: { seen?: string; byItself?: boolean } = {},
    step?: Step,
  ): Promise<AppResult> {
    return await this.change(
      app,
      "deploy",
      { commit },
      step,
      async (step, begun) => {
        step("Getting the new version from Git");
        await this.repo.fetch();
        await this.repo.requireOnMain(commit);
        const { machine } = this.preparing;
        const folder = await this.repo.folderAt(commit, `${machine}/${app}`);
        if (!folder) {
          throw new AppProblem("Git doesn't have this app for this machine.");
        }
        const { deployed, failed } = this.states.read(app);
        const { seen, byItself } = options;
        if (seen !== undefined && seen !== changeIdOf(deployed, folder)) {
          throw new AppProblem(
            "Git has something else by now. Look at it again before you install it.",
          );
        }
        if (byItself && failed.some((one) => one.folder === folder)) {
          throw new AppProblem(
            "This version went wrong here before, so it isn't installed again by itself.",
          );
        }
        step("Checking the new version");
        const version = await prepare(
          this.preparing,
          app,
          commit,
          folder,
          step,
        );
        this.requireMounts(version);
        return await this.replace(app, step, {
          ...{ id: begun.id, startedAt: begun.startedAt, action: "deploy" },
          ...{ phase: "untouched", snapshot: begun.id, version },
        });
      },
    );
  }

  async undo(app: string, snapshot: string, step?: Step): Promise<AppResult> {
    return await this.change(app, "undo", {}, step, async (step, begun) => {
      this.requireDeployed(app);
      const { version } = this.snapshots.require(app, snapshot);
      if (!version) {
        throw new AppProblem("This app wasn't there yet at that time.");
      }
      begun.commit = version.commit;
      this.requireMounts(version);
      requireSpace(this.layout.root, this.preparing.leastFreeBytes);
      step("Downloading images");
      const { folder, secrets } = this.snapshots.contents(app, snapshot);
      await this.docker.pull(projectOf(this.preparing, app, folder, secrets));
      return await this.replace(app, step, {
        ...{ id: begun.id, startedAt: begun.startedAt, action: "undo" },
        ...{ phase: "untouched", snapshot: begun.id, version, from: snapshot },
      });
    });
  }

  async start(app: string, step?: Step): Promise<AppResult> {
    return await this.change(app, "start", {}, step, async (step) => {
      const version = this.requireDeployed(app);
      this.requireMounts(version);
      this.states.update(app, { stopped: undefined, waitsFor: undefined });
      await this.bringUp(app, version, step);
      return {};
    });
  }

  async stop(app: string, step?: Step): Promise<AppResult> {
    return await this.change(app, "stop", {}, step, async (step) => {
      this.requireDeployed(app);
      this.states.update(app, { stopped: true, waitsFor: undefined });
      await this.takeDown(app, "last", step);
      return {};
    });
  }

  async restart(app: string, step?: Step): Promise<AppResult> {
    return await this.change(app, "restart", {}, step, async (step) => {
      const version = this.requireDeployed(app);
      this.requireMounts(version);
      this.states.update(app, { stopped: undefined, waitsFor: undefined });
      await this.takeDown(app, "last", step);
      await this.atPoint("restart: down");
      await this.bringUp(app, version, step);
      return {};
    });
  }

  async remove(
    app: string,
    { keepData }: { keepData: boolean },
    step?: Step,
  ): Promise<AppResult> {
    return await this.change(app, "remove", {}, step, async (step, begun) => {
      this.requireDeployed(app);
      const keeps = keepData && existsSync(this.layout.app(app).data);
      this.states.update(app, {
        change: {
          ...{ id: begun.id, startedAt: begun.startedAt, action: "remove" },
          phase: "removing",
          ...(keeps && {
            keepDataIn: join(this.layout.removed, `${app}-${begun.id}`),
          }),
        },
      });
      await this.atPoint("remove: begun");
      return await this.finishRemoval(app, step);
    });
  }

  async runJob(app: string, service: string, step?: Step): Promise<AppResult> {
    const extra = { job: service };
    return await this.change(app, "job", extra, step, async (step) => {
      const { services } = this.requireDeployed(app);
      if (!services.some((one) => one.name === service && one.role === "job")) {
        throw new AppProblem("This app doesn't have this automation.");
      }
      if (this.states.read(app).stopped) {
        throw new AppProblem("The app is stopped. Start it first.");
      }
      step("Running");
      const lines: AppLogLine[] = [];
      const project = this.project(app);
      const onLine = (text: string) => {
        const at = new Date().toISOString();
        lines.push({ at, service, stream: "stdout", text });
        if (lines.length > 2_000) lines.shift();
      };
      try {
        await this.docker.ensureNetwork(sharedNetwork);
        const code = await this.docker.runOnce(
          ...([project, service, onLine, jobLimitMs] as const),
        );
        if (code === 0) return {};
        throw new AppProblem(
          `It ended with exit code ${code}. Its log says more.`,
        );
      } finally {
        this.keptLogs.save(app, `job-${service}`, lines);
      }
    });
  }

  async logs(app: string, options: LogOptions = {}): Promise<AppLogLine[]> {
    requireName(app);
    return await readLogs(this.docker, this.keptLogs, app, options);
  }

  async followLogs(
    app: string,
    { service }: Pick<LogOptions, "service">,
    tell: (lines: AppLogLine[]) => void,
    signal: AbortSignal,
  ): Promise<void> {
    requireName(app);
    const since = new Date().toISOString();
    const containers = await this.docker.containers(app);
    await Promise.all(
      containers
        .filter((one) => !service || one.service === service)
        .map(async (container) => {
          try {
            await this.docker.followLogs(container, since, tell, signal);
          } catch (error) {
            if (!signal.aborted) throw error;
          }
        }),
    );
  }

  async hold(): Promise<() => void> {
    if (this.isHeld) throw new AppProblem(busyMachine);
    this.isHeld = true;
    while (this.busy.size > 0) {
      await new Promise<void>((resolve) => this.waiting.add(resolve));
    }
    return () => {
      this.isHeld = false;
    };
  }

  /** Does one change, unless another one runs, and remembers how it went. */
  private async change(
    app: string,
    action: AppAction,
    extra: Partial<Begun>,
    outerStep: Step | undefined,
    work: (step: Step, begun: Begun) => Promise<Outcome>,
  ): Promise<AppResult> {
    requireName(app);
    if (this.isHeld) throw new AppProblem(busyMachine);
    const begun = { ...newBegun(), ...extra };
    const result = await this.carryOut(
      app,
      action,
      begun,
      outerStep,
      async (step) => {
        // An earlier change that got stuck comes first, or this one would build on something half done.
        if (this.states.read(app).change) {
          const earlier = await this.settle(app, step);
          this.states.update(app, earlier.state ?? {});
        }
        return await work(step, begun);
      },
    );
    if (!result.succeeded) throw new AppProblem(result.message);
    return result;
  }

  private async carryOut(
    app: string,
    action: AppAction,
    begun: Begun,
    outerStep: Step | undefined,
    work: (step: Step) => Promise<Outcome>,
  ): Promise<AppResult> {
    if (this.busy.has(app)) {
      throw new AppProblem(
        "This app is still busy with another change. Try again when it's done.",
      );
    }
    const now: Busy = { action, step: "", startedAt: begun.startedAt };
    this.busy.set(app, now);
    const step = (title: string) => {
      now.step = title;
      outerStep?.(title);
      this.reports.wake(app);
    };
    let outcome: Outcome;
    let failedAt: string | undefined;
    try {
      outcome = await work(step);
      if (outcome.problem) failedAt = outcome.step || now.step;
    } catch (error) {
      failedAt = now.step;
      outcome = { problem: this.explain(app, error) };
    }
    try {
      const { problem, message = problem, snapshot } = outcome;
      const result: AppResult = {
        ...begun,
        ...{ app, action, endedAt: new Date().toISOString() },
        succeeded: problem === undefined,
        ...(message && { message: shorten(message, 1500) }),
        ...(failedAt && { step: failedAt }),
        ...(snapshot && { snapshot }),
      };
      const isKnown =
        existsSync(this.layout.app(app).state) ||
        (await this.reports.isInGit(app));
      // Nobody may fill the disk with the names of apps that don't exist.
      if (!isKnown) return result;
      const { change, history } = this.states.read(app);
      const isStuck = problem !== undefined && !outcome.state && change;
      this.states.update(app, {
        ...(isStuck && { change: { ...change, stuck: result.message } }),
        ...outcome.state,
        history: [result, ...history.filter(({ id }) => id !== result.id)],
      });
      if (!isStuck) await clearPrepared(this.layout.app(app));
      return result;
    } finally {
      this.busy.delete(app);
      this.reports.wake(app);
      if (this.busy.size === 0) {
        for (const go of this.waiting) go();
        this.waiting.clear();
      }
    }
  }

  /** Puts another version in the place of the one that runs. Everything it needs is there already. */
  private async replace(
    app: string,
    step: Step,
    change: Change,
  ): Promise<Outcome> {
    const { states } = this;
    const { deployed, images, stopped } = states.read(app);
    const isStopped =
      stopped ||
      (deployed && isStoppedByHand(await this.docker.containers(app)));
    states.update(app, {
      change,
      stopped: isStopped || undefined,
      images: [...images, ...imagesOf(change.version)],
    });
    await this.atPoint("begun");
    // For a new app, these are over before anybody could read them.
    const stepBefore: Step = deployed ? step : () => {};
    try {
      await this.takeDown(app, "last", stepBefore);
      await this.atPoint("stopped");
      stepBefore("Saving its data");
      await this.snapshots.take(app, {
        ...{ id: change.id, at: change.startedAt },
        before: change.action === "undo" ? "undo" : "deploy",
        ...(deployed && { version: deployed }),
      });
      await this.atPoint("saved");
      states.update(app, { change: { ...change, phase: "switching" } });
      await this.atPoint("switching");
      step("Installing the new version");
      await this.install(app, change);
      await this.atPoint("installed");
      if (!isStopped) await this.bringUp(app, change.version!, step);
      await this.atPoint("healthy");
      states.update(app, { change: { ...change, phase: "proven" } });
      await this.atPoint("proven");
    } catch (error) {
      return await this.goBack(app, step, this.explain(app, error));
    }
    return await this.finish(app);
  }

  private async install(app: string, change: Change): Promise<void> {
    const paths = this.layout.app(app);
    if (change.from) {
      await this.snapshots.restore(app, change.from);
    } else {
      await this.volumes.create(paths.data);
      for (const [now, next] of [
        [paths.folder, paths.nextFolder],
        [paths.secrets, paths.nextSecrets],
      ] as const) {
        await rm(now, { recursive: true, force: true });
        await this.atPoint("removed the old files");
        await rename(next, now);
      }
      await this.volumes.sync(this.layout.root);
    }
    await this.atPoint("files are there");
    await this.connect(app, change.version);
  }

  /** The new version has worked, so nothing here may take it back. */
  private async finish(app: string): Promise<Outcome> {
    const { change, deployed, failed } = this.states.read(app);
    const { version, action, snapshot } = change!;
    const isUndo = action === "undo";
    // There is nothing to go back to when this is its first version.
    if (snapshot && !deployed) await this.snapshots.remove(app, snapshot);
    await this.tidy(app, version);
    await this.atPoint("tidy");
    return {
      state: {
        change: undefined,
        deployed: { ...version!, at: new Date().toISOString() },
        failed:
          isUndo && deployed
            ? [
                failureOf(
                  deployed,
                  "Somebody went back from this version to an earlier one.",
                ),
                ...failed,
              ]
            : failed.filter(({ folder }) => folder !== version!.folder),
      },
      ...(snapshot && deployed && { snapshot }),
    };
  }

  /** Puts everything back as it was before the change, and starts it when it ran before. */
  private async goBack(app: string, step: Step, why: string): Promise<Outcome> {
    const { states } = this;
    const { deployed, stopped, ...state } = states.read(app);
    let { change } = state;
    const failedAt = this.busy.get(app)?.step;
    if (!change?.version || !change.snapshot) throw new Error("Nothing to do.");
    step(deployed ? "Going back to the version before" : "Removing it again");
    if (change.phase === "switching") {
      await this.takeDown(app, "failed", () => {});
      await this.atPoint("back: stopped");
      await this.snapshots.restore(app, change.snapshot);
      await this.atPoint("back: restored");
      await this.connect(app, deployed);
      // From here on it's all as before, so this is never done twice.
      change = { ...change, phase: "untouched", why };
      const failure = failureOf(change.version!, why);
      states.update(app, { change, failed: [failure, ...state.failed] });
      await this.atPoint("back: written down");
    }
    let now = "It isn't on this machine any more.";
    let isAsBefore = true;
    let waitsFor: string | undefined;
    if (deployed && stopped) {
      now = "The version before is back, and it stays stopped.";
    } else if (deployed) {
      try {
        this.requireMounts(deployed);
        await this.bringUp(app, deployed, () => {});
        now = "The version before runs again, with its data from before.";
      } catch (error) {
        isAsBefore = false;
        waitsFor = missingMount(deployed, this.isMounted);
        now = `The version before is back, but it doesn't work now either. ${this.explain(app, error)}`;
      }
    } else {
      await this.volumes.remove(this.layout.app(app).cache);
    }
    if (isAsBefore) await this.snapshots.remove(app, change.snapshot!);
    await this.tidy(app, deployed);
    return {
      state: { change: undefined, waitsFor },
      problem: `${why} ${now}`,
      ...(failedAt && { step: failedAt }),
      ...(!isAsBefore && { snapshot: change.snapshot }),
    };
  }

  private async finishRemoval(app: string, step: Step): Promise<Outcome> {
    const { keepDataIn } = this.states.read(app).change!;
    const paths = this.layout.app(app);
    await this.takeDown(app, "last", step);
    await this.atPoint("remove: stopped");
    step("Removing it");
    await this.connect(app, undefined);
    if (keepDataIn && existsSync(paths.data)) {
      await mkdir(this.layout.removed, { recursive: true, mode: 0o700 });
      await rename(paths.data, keepDataIn);
    }
    await this.atPoint("remove: data");
    await this.volumes.remove(paths.data);
    await this.volumes.remove(paths.cache);
    await this.snapshots.removeAll(app);
    await this.atPoint("remove: snapshots");
    for (const path of [paths.folder, paths.secrets, paths.logs]) {
      await rm(path, { recursive: true, force: true });
    }
    await this.volumes.sync(this.layout.root);
    await this.tidy(app, undefined);
    return {
      state: {
        ...{ change: undefined, deployed: undefined, stopped: undefined },
        ...{ waitsFor: undefined, data: undefined },
      },
      ...(keepDataIn && { message: `Its data is in ${keepDataIn} now.` }),
    };
  }

  /** Ends a change that was interrupted. */
  private async settle(app: string, step: Step): Promise<Outcome> {
    const { change, stopped } = this.states.read(app);
    if (change?.phase === "removing")
      return await this.finishRemoval(app, step);
    if (change?.phase !== "proven") {
      const why = change?.why ?? "This stopped before it was done.";
      return await this.goBack(app, step, why);
    }
    const missing = missingMount(change.version!, this.isMounted);
    if (stopped) return await this.finish(app);
    if (missing) {
      await this.takeDown(app, "last", step);
      const { state, ...outcome } = await this.finish(app);
      return { ...outcome, state: { ...state, waitsFor: missing } };
    }
    try {
      step("Starting the app");
      await this.docker.ensureNetwork(sharedNetwork);
      await this.docker.up(this.project(app));
      return await this.finish(app);
    } catch (error) {
      // It has worked before, so this isn't about the version.
      const message = `The new version is installed, but it doesn't run. ${this.explain(app, error)}`;
      return { ...(await this.finish(app)), message };
    }
  }

  /** What was being prepared, secrets among it, and files that were half written. */
  private async clearHalfDone(): Promise<void> {
    const { nextFolder, nextSecrets } = this.layout.app("any");
    for (const [place, isHalfDone] of [
      [dirname(nextFolder), /\.next(\.index)?$/],
      [dirname(nextSecrets), /\.next$/],
      [this.layout.states, /\.tmp$/],
      [this.layout.traefik, /\.tmp$/],
    ] as const) {
      if (!existsSync(place)) continue;
      for (const name of readdirSync(place)) {
        if (!isHalfDone.test(name)) continue;
        await rm(join(place, name), { recursive: true, force: true });
      }
    }
  }

  private async recoverApp(app: string): Promise<AppResult | undefined> {
    const { change, deployed, stopped } = this.states.read(app);
    if (change) {
      const { id, action, startedAt, version } = change;
      const begun = {
        ...{ id, startedAt },
        ...(version && { commit: version.commit }),
      };
      return await this.carryOut(app, action, begun, undefined, (step) =>
        this.settle(app, step),
      );
    }
    if (!deployed) return undefined;
    const containers = await this.docker.containers(app);
    const missing = missingMount(deployed, this.isMounted);
    if (stopped || missing) {
      // Docker starts what ran before on its own, also with an empty folder in the place of a disk.
      if (containers.length > 0) await this.takeDown(app, "last", () => {});
      this.states.update(app, { waitsFor: stopped ? undefined : missing });
      return undefined;
    }
    const isWhole = deployed.services.every(
      ({ name, role }) =>
        role === "job" || containers.some(({ service }) => service === name),
    );
    if (isWhole) return undefined;
    return await this.startByItself(app, deployed);
  }

  /** What the clock brings: disks that are back, changes that got stuck, and data that has grown. */
  private async lookAfter(): Promise<void> {
    if (this.isHeld) return;
    const isTimeToRetry = Date.now() - this.lastRetry > retryMs;
    if (isTimeToRetry) this.lastRetry = Date.now();
    for (const app of this.states.names()) {
      if (this.busy.has(app)) continue;
      try {
        const { change, deployed, waitsFor } = this.states.read(app);
        if (change ? isTimeToRetry : waitsFor && deployed) {
          if (!change && missingMount(deployed!, this.isMounted)) continue;
          await this.recoverApp(app);
        }
      } catch (error) {
        console.error(`Couldn't look after ${app}:`, error);
      }
    }
    if (!this.isMeasuring) void this.measure();
  }

  private async startByItself(app: string, version: Version) {
    return await this.carryOut(
      app,
      "start",
      newBegun(),
      undefined,
      async (step) => {
        this.states.update(app, { waitsFor: undefined });
        await this.bringUp(app, version, step);
        return {};
      },
    );
  }

  /** Looks once a day how large the data of each app is, one after the other. */
  private async measure(): Promise<void> {
    this.isMeasuring = true;
    try {
      for (const app of this.states.names()) {
        const { data, deployed } = this.states.read(app);
        const age = Date.now() - Date.parse(data?.measuredAt ?? "1970-01-01");
        if (!deployed || (age >= 0 && age < 24 * 3_600_000)) continue;
        const bytes = await this.volumes.measure(this.layout.app(app).data);
        const measuredAt = new Date().toISOString();
        if (!this.states.read(app).deployed) continue;
        this.states.update(app, {
          data: { measuredAt, ...(bytes !== undefined && { bytes }) },
        });
        this.reports.wake(app);
      }
    } catch (error) {
      console.error("Couldn't measure the data of the apps:", error);
    } finally {
      this.isMeasuring = false;
    }
  }

  private async bringUp(
    app: string,
    version: Version,
    step: Step,
  ): Promise<void> {
    step("Starting the app");
    await this.docker.ensureNetwork(sharedNetwork);
    for (const { path, user, group } of version.folders) {
      await makeFolder(this.layout.app(app), path, user, group);
    }
    await this.atPoint("starting");
    try {
      await this.docker.up(this.project(app));
    } catch (error) {
      // Compose only says that something didn't start. The containers say why.
      const containers = await this.docker.containers(app).catch(() => []);
      const late = this.timing.crashingMs + 1;
      const verdict = judge(version.services, containers, late, this.timing);
      if (verdict.is === "bad") throw new AppProblem(verdict.why);
      throw error;
    }
    await this.atPoint("up");
    step("Waiting until it works");
    const { docker, traefik, timing } = this;
    await waitUntilHealthy(docker, app, version, traefik, timing);
  }

  /** Removes the containers, so that Docker can't start any of them again by itself. */
  private async takeDown(
    app: string,
    logs: "last" | "failed",
    step: Step,
  ): Promise<void> {
    step("Stopping the app");
    await this.keptLogs.saveFrom(this.docker, app, logs);
    await this.docker.down(app);
  }

  /** Makes the app reachable: the file for Traefik, and the ports in the firewall. */
  private async connect(
    app: string,
    version: Version | undefined,
  ): Promise<void> {
    const paths = this.layout.app(app);
    const source = join(paths.folder, "traefik.yaml");
    if (version && existsSync(source)) {
      writeSafely(paths.traefik, readFileSync(source, "utf8"), 0o644);
    } else {
      await rm(paths.traefik, { force: true });
    }
    await this.firewall.open(app, version?.ports ?? []);
  }

  /** Removes what nobody needs any more. When that fails, the change has still worked. */
  private async tidy(app: string, version: Version | undefined): Promise<void> {
    try {
      if (existsSync(this.layout.repo)) {
        await this.repo.keep(app, version?.commit);
      }
      await this.snapshots.prune(app, this.keep);
      const [before] = this.snapshots.list(app);
      const own = [version, before?.version].flatMap(imagesOf);
      const others = this.states
        .names()
        .filter((name) => name !== app)
        .flatMap((name) => this.states.read(name).images);
      const { images } = this.states.read(app);
      const needed = new Set([...own, ...others]);
      for (const image of images) {
        if (!needed.has(image)) await this.docker.removeImage(image);
      }
      this.states.update(app, { images: own });
    } catch (error) {
      console.error(`Couldn't tidy up after ${app}:`, error);
    }
  }

  private project(app: string): Project {
    const { folder, secrets } = this.layout.app(app);
    return projectOf(this.preparing, app, folder, secrets);
  }

  private requireDeployed(app: string): Version {
    const { deployed } = this.states.read(app);
    if (!deployed) throw new AppProblem("This app isn't on this machine.");
    return deployed;
  }

  private requireMounts(version: Version): void {
    const missing = missingMount(version, this.isMounted);
    if (missing) throw new AppProblem(missingWords(missing));
  }

  /** The words for a person, without any secret of the app. */
  private explain(app: string, error: unknown): string {
    const { secrets, nextSecrets } = this.layout.app(app);
    if (!(error instanceof AppProblem) && !(error instanceof DockerError)) {
      console.error(`${app}:`, error);
      return "Something unexpected went wrong. The log of the machine has the details.";
    }
    const text =
      error instanceof DockerError ? wordsFor(error.message) : error.message;
    return shorten(hideSecrets(text, [secrets, nextSecrets]), 700);
  }
}

/** The network on which Traefik reaches the apps. */
const sharedNetwork = "proxy";
const busyMachine =
  "This machine is busy with its own system. Try again when that is done.";

const newBegun = (): Begun => ({
  // Sorts by time, and says it to whoever sees a folder with this name.
  id: `${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${randomBytes(3).toString("hex")}`,
  startedAt: new Date().toISOString(),
});

const imagesOf = (version: Version | undefined): string[] =>
  version?.services.map(({ image }) => image) ?? [];

const failureOf = ({ folder }: Version, message: string) => ({
  folder,
  at: new Date().toISOString(),
  message,
});

function requireName(app: string): void {
  if (!isName(app)) throw new AppProblem("That isn't the name of an app.");
}

/** Makes a missing folder inside the data or the cache of an app, for the user who writes to it. */
async function makeFolder(
  { data, cache }: AppPaths,
  path: string,
  user: number,
  group: number,
): Promise<void> {
  const top = path.startsWith(`${data}/`) ? data : cache;
  await mkdir(top, { recursive: true });
  let folder = top;
  for (const name of path.slice(top.length + 1).split("/")) {
    folder = join(folder, name);
    const stat = lstatSync(folder, { throwIfNoEntry: false });
    // What is there is the app's own. A link could lead anywhere, so root doesn't follow it.
    if (stat && !stat.isDirectory()) return;
    if (stat) continue;
    await mkdir(folder);
    if (user || group) await chown(folder, user, group);
  }
}

function wordsFor(message: string): string {
  if (/toomanyrequests|rate limit/i.test(message)) {
    return "The registry doesn't let this machine download more images for now. Try again in a few hours.";
  }
  if (/no space left/i.test(message)) {
    return "The disk of this machine is full. Free some space, and try again.";
  }
  if (/manifest unknown|not found/i.test(message)) {
    return `Docker can't find something: ${message}`;
  }
  return `Docker says: ${message}`;
}
