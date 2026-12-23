import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isName } from "../../config/files.ts";
import { connectDocker } from "../docker/docker.ts";
import type { Docker } from "../docker/types.ts";
import { run as runProgram, type Run } from "../run.ts";
import { shorten } from "../store.ts";
import type { Step } from "../system.ts";
import { Changes, type Outcome } from "./changes.ts";
import { ConfigRepo } from "./config-repo.ts";
import { createFirewall, type Firewall } from "./firewall.ts";
import { defaultTiming, type HealthTiming, type Traefik } from "./health.ts";
import { type Layout, layoutOf } from "./layout.ts";
import { endLeftovers, markOf, withMark } from "./leftovers.ts";
import { KeptLogs, readLogs } from "./logs.ts";
import { isMountPoint, renderGroupOf, timeZoneOf } from "./machine.ts";
import {
  clearPrepared,
  prepare,
  type PrepareOptions,
  projectOf,
  requireSpace,
  signIn,
} from "./prepare.ts";
import { changeIdOf, Reports } from "./reports.ts";
import { Registries } from "./registries.ts";
import { Runner } from "./runner.ts";
import { Secrets } from "./secrets.ts";
import { Snapshots } from "./snapshots.ts";
import { AppStates, type Version } from "./state.ts";
import {
  type AppAction,
  type AppEngine,
  type AppLogLine,
  AppProblem,
  type AppReport,
  type AppResult,
  type LogOptions,
} from "./types.ts";
import { Volumes } from "./volumes.ts";

export type EngineOptions = {
  /** The name of the folder of this machine in the config repo. */
  machine: string;
  /** The config repo. Its address has no secret in it, and only root can read the file with the token. */
  repo: { url: string; tokenFile?: string };
  /** The age key of this machine. */
  keyFile: string;
  /** Where everything is. */
  root?: string;
  /** The socket of Docker. */
  socket?: string;
  traefik?: Traefik;
  /** The home folder in which Docker keeps its sign-ins. */
  home?: string;
  keepSnapshots?: { count: number; days: number };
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
  private readonly keptLogs: KeptLogs;
  private readonly reports: Reports;
  private readonly preparing: PrepareOptions;
  private readonly runner: Runner;
  private readonly changes: Changes;
  private readonly atPoint: (name: string) => Promise<void>;

  private readonly busy = new Map<string, Busy>();
  private isHeld = false;
  /** Those who wait until nothing is busy. */
  private readonly waiting = new Set<() => void>();
  private lastRetry = 0;
  private isMeasuring = false;
  /** Apps that `recover` couldn't look at, for example because Docker didn't answer. */
  private readonly unsettled = new Set<string>();

  constructor(options: EngineOptions) {
    const {
      root = "/var/lib/snakeden",
      socket = "/var/run/docker.sock",
      traefik = { host: "127.0.0.1", port: 443 },
      home = "/root",
    } = options;
    if (!isName(options.machine)) throw new Error("A machine needs a name.");
    this.layout = layoutOf(root);
    const run = withMark(options.run ?? runProgram, root);
    this.docker =
      options.docker ??
      connectDocker({
        ...{ run: options.run ?? runProgram, socket },
        ...{ emptyFolder: this.layout.empty, mark: markOf(root), home },
      });
    this.repo = new ConfigRepo({
      ...options.repo,
      run,
      folder: this.layout.repo,
    });
    this.states = new AppStates(this.layout);
    this.volumes = new Volumes(run);
    this.snapshots = new Snapshots(this.layout, this.volumes);
    this.keptLogs = new KeptLogs(this.layout);
    const isMounted = options.isMounted ?? isMountPoint;
    this.atPoint = options.atPoint ?? (async () => {});
    const renderGroup = renderGroupOf();
    const secrets = new Secrets({ run, keyFile: options.keyFile });
    this.preparing = {
      ...{ layout: this.layout, docker: this.docker, repo: this.repo },
      ...{ machine: options.machine, traefik, secrets },
      registries: new Registries({ layout: this.layout, secrets, home }),
      variables: {
        TZ: timeZoneOf(),
        MACHINE: options.machine,
        ...(renderGroup !== undefined && { RENDER_GROUP: renderGroup }),
      },
      leastFreeBytes: options.leastFreeBytes ?? 1024 ** 3,
    };
    const { layout, docker, repo, states, volumes, snapshots } = this;
    const { keptLogs, atPoint } = this;
    this.runner = new Runner({
      ...{ layout, docker, keptLogs, volumes, traefik, isMounted, atPoint },
      firewall: options.firewall ?? createFirewall(run),
      timing: { ...defaultTiming, ...options.timing },
      variables: this.preparing.variables,
    });
    this.changes = new Changes({
      ...{ layout, docker, repo, states, volumes, snapshots, atPoint },
      runner: this.runner,
      keep: options.keepSnapshots ?? { count: 5, days: 14 },
    });
    this.reports = new Reports({
      ...this.preparing,
      ...{ states, snapshots, busy: this.busy, isMounted },
    });
    mkdirSync(this.layout.empty, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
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
          this.unsettled.add(app);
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
    await this.reports.watch(tell, signal, () => {
      this.lookAfter().catch((error) =>
        console.error("Couldn't look after the apps:", error),
      );
    });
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
        await this.volumes.requireWhole(this.layout.app(app).data);
        if (!deployed && (await this.docker.containers(app)).length > 0) {
          throw new AppProblem(
            `This machine already runs containers of a project called ${app}, and they aren't from here. Remove them first.`,
          );
        }
        const version = await prepare(
          this.preparing,
          app,
          commit,
          folder,
          step,
        );
        this.runner.requireMounts(version);
        return await this.changes.replace(
          app,
          {
            ...{ id: begun.id, startedAt: begun.startedAt, action: "deploy" },
            ...{ phase: "untouched", snapshot: begun.id, version },
          },
          step,
        );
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
      this.runner.requireMounts(version);
      await this.volumes.requireWhole(this.layout.app(app).data);
      requireSpace(this.layout.root, this.preparing.leastFreeBytes);
      step("Downloading images");
      const { folder, secrets } = this.snapshots.contents(app, snapshot);
      // The passwords of now, because old ones may not be good any more.
      const head = await this.repo.head();
      const images = version.services.map(({ image }) => image);
      if (head) await signIn(this.preparing, images, head);
      await this.docker.pull(projectOf(this.preparing, app, folder, secrets));
      return await this.changes.replace(
        app,
        {
          ...{ id: begun.id, startedAt: begun.startedAt, action: "undo" },
          ...{
            phase: "untouched",
            snapshot: begun.id,
            version,
            from: snapshot,
          },
        },
        step,
      );
    });
  }

  async start(app: string, step?: Step): Promise<AppResult> {
    return await this.change(app, "start", {}, step, async (step) => {
      const version = this.requireDeployed(app);
      this.runner.requireMounts(version);
      this.states.update(app, {
        ...{ stopped: undefined, restarts: undefined, waitsFor: undefined },
      });
      await this.runner.bringUp(app, version, step);
      return {};
    });
  }

  async stop(app: string, step?: Step): Promise<AppResult> {
    return await this.change(app, "stop", {}, step, async (step) => {
      this.requireDeployed(app);
      this.states.update(app, {
        ...{ stopped: true, restarts: undefined, waitsFor: undefined },
      });
      step("Stopping the app");
      await this.runner.takeDown(app);
      return {};
    });
  }

  async restart(app: string, step?: Step): Promise<AppResult> {
    return await this.change(app, "restart", {}, step, async (step) => {
      const version = this.requireDeployed(app);
      this.runner.requireMounts(version);
      await this.startAnew(app, version, step);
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
      const { data } = this.layout.app(app);
      // What is mounted in there isn't meant.
      if (!keepData) await this.volumes.requireWhole(data);
      const keeps = keepData && existsSync(data);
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
      return await this.changes.remove(app, step);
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
      const onLine = (text: string) => {
        const at = new Date().toISOString();
        lines.push({ at, service, stream: "stdout", text });
        if (lines.length > 2_000) lines.shift();
      };
      try {
        const code = await this.runner.runJob(
          ...([app, service, onLine, jobLimitMs] as const),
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
    const start = new Date().toISOString();
    /** When the line to each container has ended. It's undefined while it's open. */
    const ends = new Map<string, string | undefined>();
    // Containers come and go, for example with an update.
    while (!signal.aborted) {
      for (const container of await this.docker.containers(app)) {
        const { id, state } = container;
        const isKnown = ends.has(id);
        const end = ends.get(id);
        if (service && container.service !== service) continue;
        if (isKnown && (!end || state !== "running")) continue;
        ends.set(id, undefined);
        void this.docker
          .followLogs(container, end ?? start, tell, signal)
          .catch(() => {})
          .finally(() => ends.set(id, new Date().toISOString()));
      }
      await sleep(1_000, undefined, { signal }).catch(() => {});
    }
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
          const earlier = await this.changes.settle(app, step);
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
      outcome = { problem: this.runner.explain(app, error) };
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
    const { change, deployed, stopped, restarts } = this.states.read(app);
    if (change) {
      const { id, action, startedAt, version } = change;
      const begun = {
        ...{ id, startedAt },
        ...(version && { commit: version.commit }),
      };
      return await this.carryOut(app, action, begun, undefined, (step) =>
        this.changes.settle(app, step),
      );
    }
    if (!deployed) return undefined;
    const containers = await this.docker.containers(app);
    const missing = this.runner.missingMount(deployed);
    if (stopped || missing) {
      // Docker starts what ran before on its own, also with an empty folder in the place of a disk.
      if (containers.length > 0) await this.runner.takeDown(app);
      this.states.update(app, { waitsFor: stopped ? undefined : missing });
      return undefined;
    }
    // What Docker doesn't start again after a restart of the machine is missing too.
    const isWhole = deployed.services.every(
      ({ name, role }) =>
        role === "job" ||
        containers.some(
          ({ service, comesBack, state }) =>
            service === name &&
            (role === "once" || comesBack || state === "running"),
        ),
    );
    if (isWhole && !restarts) return undefined;
    return await this.carryOut(
      ...([app, "start", newBegun(), undefined] as const),
      async (step) => {
        await this.startAnew(app, deployed, step);
        return {};
      },
    );
  }

  /** What the clock brings: disks that are back, changes that got stuck, and data that has grown. */
  private async lookAfter(): Promise<void> {
    const isTimeToRetry = Date.now() - this.lastRetry > retryMs;
    if (isTimeToRetry) this.lastRetry = Date.now();
    for (const app of this.states.names()) {
      if (this.busy.has(app)) continue;
      if (this.isHeld) return;
      try {
        const { change, deployed, waitsFor } = this.states.read(app);
        const isBack =
          waitsFor && deployed && !this.runner.missingMount(deployed);
        if (change ? isTimeToRetry : isBack || this.unsettled.has(app)) {
          await this.recoverApp(app);
          this.unsettled.delete(app);
        }
      } catch (error) {
        console.error(`Couldn't look after ${app}:`, error);
      }
    }
    if (!this.isMeasuring) void this.measure();
  }

  /**
   * Stops and starts it. After a kill in between, `recover` does it again, because Docker may still be
   * stopping what looks as if it ran.
   */
  private async startAnew(app: string, version: Version, step: Step) {
    const change = { stopped: undefined, waitsFor: undefined };
    this.states.update(app, { ...change, restarts: true });
    step("Stopping the app");
    await this.runner.takeDown(app);
    await this.atPoint("restart: down");
    this.states.update(app, { restarts: undefined });
    await this.runner.bringUp(app, version, step);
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

  private requireDeployed(app: string): Version {
    const { deployed } = this.states.read(app);
    if (!deployed) throw new AppProblem("This app isn't on this machine.");
    return deployed;
  }
}

const busyMachine =
  "This machine is busy with its own system. Try again when that is done.";

const newBegun = (): Begun => ({
  // Sorts by time, and says it to whoever sees a folder with this name.
  id: `${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${randomBytes(3).toString("hex")}`,
  startedAt: new Date().toISOString(),
});

function requireName(app: string): void {
  if (!isName(app)) throw new AppProblem("That isn't the name of an app.");
}
