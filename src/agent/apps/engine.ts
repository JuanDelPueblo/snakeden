import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { composeFile, settingsFile } from "../../config/app.ts";
import { differOnlyInAutomations } from "../../config/only-automations.ts";
import { isName } from "../../config/files.ts";
import { readImage } from "../../config/image.ts";
import type { Build } from "../../config/app-settings.ts";
import { watchedBy } from "../../config/plan.ts";
import {
  buildIdOf,
  commitIn,
  isBuildId,
  isRecipe,
  newestTag,
  type Recipe,
  type Source,
} from "../../config/source.ts";
import { connectDocker } from "../docker/docker.ts";
import type { Docker } from "../docker/types.ts";
import { run as runProgram, type Run } from "../run.ts";
import { shorten } from "../store.ts";
import { isTight, readSpace, type Usage } from "../disk-space.ts";
import type { Step } from "../system.ts";
import {
  Builds,
  type Renewed,
  type SourceVersion,
  StoppedBuild,
} from "./builds.ts";
import { Changes, type Outcome } from "./changes.ts";
import { ConfigRepo } from "./config-repo.ts";
import { NewerImages, type NewerImagesOptions } from "./newer-images.ts";
import { createFirewall, type Firewall } from "./firewall.ts";
import {
  defaultTiming,
  type HealthTiming,
  isHealthy,
  isRunning,
  type Traefik,
} from "./health.ts";
import { type Layout, layoutOf } from "./layout.ts";
import { endLeftovers, markOf, withMark } from "./leftovers.ts";
import { KeptLogs, LastLines, readLogs } from "./logs.ts";
import { isMountPoint, renderGroupOf, timeZoneOf } from "./machine.ts";
import {
  clearPrepared,
  decryptSecrets,
  freeBytesIn,
  missingWords,
  prepare,
  type PrepareOptions,
  projectOf,
  putInto,
  requireSpace,
  allSignIns,
  signIn,
  signInsFor,
} from "./prepare.ts";
import { changeIdOf, Reports } from "./reports.ts";
import { type RecipeBuild, Recipes } from "./recipes.ts";
import { Registries } from "./registries.ts";
import { Runner } from "./runner.ts";
import { secretHider, Secrets } from "./secrets.ts";
import { Snapshots } from "./snapshots.ts";
import { StandIns } from "./stand-ins.ts";
import { AppStates, type Version } from "./state.ts";
import {
  type AppAction,
  type AppEngine,
  type AppLogLine,
  AppProblem,
  type AppReport,
  type AppResult,
  type LogOptions,
  type NewerLook,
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
  /** How to reach registries. Only tests change it. */
  registries?: Pick<NewerImagesOptions, "registry" | "everyMs">;
  /** How full the disk with the apps is. Only tests change it. */
  readSpace?: () => Promise<Usage | undefined>;
  // The rest is for tests.
  docker?: Docker;
  firewall?: Firewall;
  run?: Run;
  isMounted?: (path: string) => boolean;
  timing?: Partial<HealthTiming>;
  /** How much room the disk has. */
  freeBytes?: () => number;
  /** Called between the parts of a change. The change goes on when the answer is there. */
  atPoint?: (name: string) => Promise<void>;
};

export const createAppEngine = (options: EngineOptions): AppEngine =>
  new Engine(options);

type Busy = NonNullable<AppReport["busy"]>;
type Begun = Pick<AppResult, "id" | "startedAt" | "commit" | "job">;

const jobLimitMs = 6 * 3_600_000;
const keptBuilds = 2;
const retryMs = 10 * 60_000;
/** After that, code that no image could be made from gets another chance, because its images move on too. */
const failedBuildMs = 24 * 60 * 60_000;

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
  private readonly builds: Builds;
  private readonly standIns: StandIns;
  /** Automations that run, by app. */
  private readonly jobs = new Map<string, RunningJob>();
  /** Builds of images without which a change of an app or its start can't go on, by app. */
  private readonly needed = new Map<
    string,
    Pick<RunningJob, "id" | "lines" | "stopping"> & { name: string }
  >();
  /** Builds that wait until no other one runs, by app. Meanwhile, anything can happen to the app. */
  private readonly waiting = new Map<
    string,
    { id: string; stopping: AbortController }
  >();
  /** The app whose automation builds now. */
  private builder?: string;
  /** What a repo had at the last look, by app and automation, until the automation begins. */
  private readonly news = new Map<string, string>();
  /** Why a repo couldn't be asked, by app and automation. */
  private readonly lookProblems = new Map<string, string>();
  /** Old ones that Docker keeps, because some other container uses them. */
  private readonly usedImages = new Set<string>();
  private readonly readSpace: () => Promise<Usage | undefined>;
  private readonly newerImages: NewerImages;
  private readonly endingMs = 200;
  private lastRetry = 0;
  private isMeasuring = false;
  /** Apps that `recover` couldn't look at, for example because Docker didn't answer. */
  private readonly unsettled = new Set<string>();
  /** A busy app may have to wait until the next tick after Docker reconnects. */
  private readonly recheck = new Set<string>();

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
        builderFolder: join(this.layout.builds, "builder"),
      });
    this.repo = new ConfigRepo({
      ...options.repo,
      run,
      folder: this.layout.repo,
    });
    this.states = new AppStates(this.layout);
    this.readSpace = options.readSpace ?? (() => readSpace(run, root));
    this.volumes = new Volumes(run);
    this.snapshots = new Snapshots(this.layout, this.volumes, (...of) =>
      decryptSecrets(this.preparing, ...of),
    );
    this.keptLogs = new KeptLogs(this.layout);
    const isMounted = options.isMounted ?? isMountPoint;
    this.atPoint = options.atPoint ?? (async () => {});
    const renderGroup = renderGroupOf();
    const secrets = new Secrets({ run, keyFile: options.keyFile });
    const leastFreeBytes = options.leastFreeBytes ?? 1024 ** 3;
    const { machine } = options;
    this.standIns = new StandIns({
      ...{ repo: this.repo, states: this.states, docker: this.docker, machine },
    });
    this.builds = new Builds({
      ...{ layout: this.layout, docker: this.docker, run, leastFreeBytes },
      recipes: new Recipes({
        ...{ repo: this.repo, docker: this.docker, machine },
        installed: (app) => this.states.read(app).deployed?.folder,
        last: (app, image) =>
          this.states.read(app).built?.find((one) => one.image === image),
        isBad: (app, image) =>
          this.states.read(app).badImages?.includes(image) ?? false,
      }),
      freeBytes: options.freeBytes ?? (() => freeBytesIn(root)),
      begins: (app, { image, name }, lines) => {
        const stopping = new AbortController();
        const id = buildIdOf(image);
        this.needed.set(app, { id, name, lines, stopping });
        this.reports.wake(app);
        return stopping.signal;
      },
      ends: (app) => {
        this.needed.delete(app);
        this.reports.wake(app);
      },
      knownTags: (...of) => this.knownTags(...of),
      installedTags: (...of) => this.installedTags(...of),
      renewed: (app, image, version) => {
        const id = buildIdOf(image);
        this.remember(app, id, image, version);
        this.markSeen(app, id, version.commit);
      },
      saveLog: (app, job, lines, secrets) =>
        this.saveJobLog(app, job, lines, secrets),
      ended: (...ended) => this.buildEnded(...ended),
      problemOf: (...of) => this.buildProblemOf(...of),
      signIns: (hosts) => signInsFor(this.preparing, hosts),
    });
    this.preparing = {
      ...{ layout: this.layout, docker: this.docker, repo: this.repo },
      ...{ machine: options.machine, traefik, secrets },
      registries: new Registries({ layout: this.layout, secrets, home }),
      variables: {
        TZ: timeZoneOf(),
        MACHINE: options.machine,
        ...(renderGroup !== undefined && { RENDER_GROUP: renderGroup }),
      },
      leastFreeBytes,
      ...{ builds: this.builds, standIns: this.standIns },
    };
    const { layout, docker, repo, states, volumes, snapshots } = this;
    const { keptLogs, atPoint, builds } = this;
    this.runner = new Runner({
      ...{ layout, docker, keptLogs, volumes, traefik, isMounted, atPoint },
      firewall: options.firewall ?? createFirewall(run),
      timing: { ...defaultTiming, ...options.timing },
      variables: this.preparing.variables,
      ...{ leastFreeBytes, builds },
    });
    this.changes = new Changes({
      ...{ layout, docker, repo, states, volumes, snapshots, atPoint },
      ...{ runner: this.runner, builds, standIns: this.standIns, keptLogs },
      keep: options.keepSnapshots ?? { count: 5, days: 14 },
    });
    this.newerImages = new NewerImages({
      ...{ folder: root, ...options.registries },
      signIns: () => allSignIns(this.preparing),
      local: async (reference) => {
        const image = await this.docker.image(reference);
        const source = image?.labels?.["org.opencontainers.image.source"];
        return image && { ...image, source };
      },
    });
    this.reports = new Reports({
      ...this.preparing,
      newerImages: this.newerImages,
      ...{ states, snapshots, busy: this.busy, isMounted },
      building: (app) => {
        const { id, name = "" } = this.needed.get(app) ?? {};
        return id === undefined ? undefined : { service: id, name };
      },
      jobProblems: (app) =>
        [...this.lookProblems].flatMap(([key, text]) => {
          const [own, job = ""] = key.split(" ");
          return own === app ? [{ job, text }] : [];
        }),
    });
    mkdirSync(this.layout.empty, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    mkdirSync(this.layout.traefik, { recursive: true });
    // Traefik may run as somebody else, and by default nobody can read what this service makes.
    chmodSync(this.layout.traefik, 0o755);
  }

  async recover(): Promise<AppResult[]> {
    await endLeftovers(this.layout.root);
    await this.clearHalfDone();
    await this.repo.unlock();
    this.builds.mayBuild = false;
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
    // From now on, `lookAfter` starts what still needs its image.
    this.builds.mayBuild = true;
    void this.tidyBuilder();
    return results.filter((one) => one !== undefined);
  }

  /** Ends the builder, or removes it when no app has a build anymore. */
  private async tidyBuilder(): Promise<void> {
    await this.builds.tidyBuilder(() =>
      this.states
        .names()
        .some(
          (app) => (this.states.read(app).deployed?.builds?.length ?? 0) > 0,
        ),
    );
  }

  list(): Promise<AppReport[]> {
    return this.reports.list();
  }

  async check(): Promise<AppReport[]> {
    await this.repo.fetch();
    await this.forgetWritten();
    this.reports.wake();
    return await this.reports.list();
  }

  private async forgetWritten(): Promise<void> {
    const head = await this.repo.head();
    for (const app of this.states.names()) {
      const place = `${this.preparing.machine}/${app}`;
      const folder = head && (await this.repo.folderAt(head, place));
      if (folder) await this.standIns.forgetWritten(app, folder);
    }
  }

  async watch(
    tell: (apps: AppReport[]) => void,
    signal: AbortSignal,
  ): Promise<void> {
    await this.reports.watch(tell, signal, (reconnected) => {
      if (reconnected) {
        for (const app of this.states.names()) this.recheck.add(app);
      }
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
        const folder = await this.fetchFolder(app, commit, step);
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
        const isExact = true;
        const { version, renewed } = await this.prepare(
          ...([app, commit, folder, step, { isExact }] as const),
        );
        if (
          deployed &&
          (await this.isOnlyAboutJobs(app, deployed, version.folder))
        ) {
          step("Changing the automations");
          return await this.changes.takeOver(app, version, renewed);
        }
        return await this.changes.replace(
          app,
          {
            ...{ id: begun.id, startedAt: begun.startedAt, action: "deploy" },
            ...{ phase: "untouched", snapshot: begun.id, version },
            ...{ renewed, asked: folder },
          },
          step,
        );
      },
    );
  }

  private async fetchFolder(
    app: string,
    commit: string,
    step: Step,
  ): Promise<string> {
    step("Getting the new version from Git");
    await this.repo.fetch();
    await this.repo.requireOnMain(commit);
    const path = `${this.preparing.machine}/${app}`;
    const folder = await this.repo.folderAt(commit, path);
    if (!folder) {
      throw new AppProblem("Git doesn't have this app for this machine.");
    }
    return await this.standIns.folderFor(app, folder);
  }

  /** Whether the app can go on while a version takes the place of the one that is deployed. */
  private async isOnlyAboutJobs(
    app: string,
    { folder: before }: Version,
    after: string,
  ): Promise<boolean> {
    // After the copy of the repo was made anew, nobody can tell.
    if (!(await this.repo.has(before))) return false;
    const changed = await this.repo.compare(before, after);
    const isKnown = ({ path }: { path: string }) =>
      path === composeFile || path === settingsFile;
    if (!changed.every(isKnown)) return false;
    const { folder, nextFolder } = this.layout.app(app);
    const read = (place: string) => {
      const [settings = "", compose = ""] = [settingsFile, composeFile].map(
        (name) => {
          const path = join(place, name);
          return existsSync(path) ? readFileSync(path, "utf8") : "";
        },
      );
      return { settings, compose };
    };
    return differOnlyInAutomations(read(folder), read(nextFolder));
  }

  private async prepare(
    app: string,
    commit: string,
    folder: string,
    step: Step,
    options?: { isExact: boolean },
  ): ReturnType<typeof prepare> {
    step("Checking the new version");
    await this.volumes.requireWhole(this.layout.app(app).data);
    const { deployed } = this.states.read(app);
    if (!deployed && (await this.docker.containers(app)).length > 0) {
      throw new AppProblem(
        `This machine already runs containers of a project called ${app}, and they aren't from here. Remove them first.`,
      );
    }
    const prepared = await prepare(
      ...([this.preparing, app, commit, folder, step, options] as const),
    );
    this.runner.requireMounts(prepared.version);
    return prepared;
  }

  async restoreData(
    app: string,
    { data, commit }: { data: string; commit?: string },
    step?: Step,
  ): Promise<AppResult> {
    return await this.change(app, "restore", {}, step, async (step, begun) => {
      const { deployed } = this.states.read(app);
      const now = this.layout.app(app).data;
      if (!existsSync(data)) throw new AppProblem("The data isn't there.");
      await this.volumes.requireWhole(data);
      await this.volumes.requireWhole(now);
      requireSpace(this.layout.root, this.preparing.leastFreeBytes);
      const other = commit && commit !== deployed?.commit ? commit : undefined;
      let version = deployed;
      let renewed: Renewed[] = [];
      if (other) {
        begun.commit = other;
        const folder = await this.fetchFolder(app, other, step);
        ({ version, renewed } = await this.prepare(app, other, folder, step));
      }
      if (!version) throw new AppProblem("This app isn't on this machine.");
      if (!other) version = await this.withImages(app, version, step);
      begun.commit = version.commit;
      this.runner.requireMounts(version);
      const isAside = !deployed && existsSync(now);
      return await this.changes.replace(
        app,
        {
          ...{ id: begun.id, startedAt: begun.startedAt, action: "restore" },
          ...{ phase: "untouched", snapshot: begun.id, version, data, renewed },
          ...(!other && { keepsFiles: true }),
          ...(isAside && {
            keepDataIn: join(this.layout.removed, `${app}-${begun.id}`),
          }),
        },
        step,
      );
    });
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
      const { nextSecrets: secrets } = this.layout.app(app);
      const folder = this.snapshots.contents(app, snapshot);
      await decryptSecrets(this.preparing, app, folder, secrets);
      step("Downloading images");
      const wanted = version.services.map(({ image }) => image);
      const work = { secrets, step };
      await this.builds.ensure(app, version.builds ?? [], wanted, work);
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
    return await this.change(app, "start", {}, step, async (step, { id }) => {
      const version = this.requireDeployed(app);
      this.runner.requireMounts(version);
      const { stopped } = this.states.read(app);
      const containers = await this.docker.containers(app);
      if (stopped || !isRunning(version.services, containers)) {
        await this.startAnew(app, version, step, id);
      }
      return {};
    });
  }

  async stop(app: string, step?: Step): Promise<AppResult> {
    requireName(app);
    await this.endJob(app, "app");
    return await this.change(app, "stop", {}, step, async (step) => {
      this.requireDeployed(app);
      this.states.update(app, {
        ...{ stopped: true, restarts: undefined, down: undefined },
      });
      step("Stopping the app");
      await this.runner.takeDown(app);
      return {};
    });
  }

  async restart(app: string, step?: Step): Promise<AppResult> {
    return await this.change(app, "restart", {}, step, async (step, { id }) => {
      const version = this.requireDeployed(app);
      this.runner.requireMounts(version);
      await this.startAnew(app, version, step, id);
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

  async runJob(
    app: string,
    id: string,
    options: { byItself?: boolean } = {},
    step?: Step,
  ): Promise<AppResult> {
    if (!isBuildId(id)) return await this.startJob(app, id, options, step);
    requireName(app);
    if (!(await this.waitForTurn(app, id, step))) {
      const problem = "Somebody stopped it before it was done.";
      return await this.change(app, "job", { job: id }, step, async () => ({
        ...{ problem, stopped: true },
      }));
    }
    this.builder = app;
    try {
      return await this.startJob(app, id, options, step);
    } finally {
      this.builder = undefined;
    }
  }

  /** Two builds at once would only make both slower. False when somebody has stopped this one meanwhile. */
  private async waitForTurn(
    app: string,
    id: string,
    step?: Step,
  ): Promise<boolean> {
    if (!this.mustWait(id)) return true;
    if (this.waiting.has(app)) {
      throw new AppProblem(
        "A build of this app waits already until another one is done.",
      );
    }
    const stopping = new AbortController();
    this.waiting.set(app, { id, stopping });
    step?.("Waiting until another build is done");
    try {
      while (this.mustWait(id) || this.busy.has(app)) {
        if (stopping.signal.aborted) return false;
        await sleep(this.endingMs);
      }
      return true;
    } finally {
      this.waiting.delete(app);
    }
  }

  mustWait(job: string): boolean {
    return (
      isBuildId(job) && (this.builder !== undefined || this.builds.isBuilding)
    );
  }

  isWaiting(app: string): boolean {
    return this.waiting.has(app);
  }

  private async startJob(
    app: string,
    id: string,
    { byItself = false }: { byItself?: boolean },
    step?: Step,
  ): Promise<AppResult> {
    const extra = { job: id };
    return await this.change(app, "job", extra, step, async (step, begun) => {
      const version = this.requireDeployed(app);
      const isThere = isBuildId(id)
        ? version.builds?.some(({ image }) => buildIdOf(image) === id)
        : version.about.jobs.some(({ service }) => service === id);
      if (!isThere) {
        throw new AppProblem("This app doesn't have this automation.");
      }
      if (this.states.read(app).stopped) {
        throw new AppProblem("The app is stopped. Start it first.");
      }
      const lines = new LastLines(id);
      const stopping = new AbortController();
      const run = begun.id;
      const job: RunningJob = { id, run, lines, stopping, byItself };
      this.jobs.set(app, job);
      try {
        return isBuildId(id)
          ? await this.build(app, version, job, step)
          : await this.runService(app, version, job, step);
      } catch (error) {
        if (!job.stoppedBy) throw error;
        // Otherwise it would begin again with the next look.
        this.markSeen(app, id, this.news.get(`${app} ${id}`));
        const problem =
          job.stoppedBy === "app"
            ? "Somebody stopped the app before it was done."
            : "Somebody stopped it before it was done.";
        return { problem, stopped: true };
      } finally {
        this.jobs.delete(app);
        // A look that finds nothing to build says nothing, and the log of the last build stays.
        if (!isBuildId(id) || lines.kept.length > 0) {
          this.saveJobLog(app, id, lines, this.layout.app(app).secrets);
        }
      }
    });
  }

  private async runService(
    app: string,
    version: Version,
    { id, run, lines }: RunningJob,
    step: Step,
  ): Promise<Outcome> {
    this.runner.requireMounts(version);
    this.markSeen(app, id, this.news.get(`${app} ${id}`));
    step("Running");
    const { runs } = version.about.jobs.find((one) => one.service === id) ?? {};
    const start = async () => {
      if (!runs) {
        const { runner } = this;
        return await runner.runJob(app, version, id, lines.add, jobLimitMs);
      }
      // Another agent may have to end it.
      this.states.update(app, { run });
      const found = [app, runs, run, lines.add, jobLimitMs] as const;
      return await this.runner.runCommand(...found);
    };
    let code: number;
    try {
      code = await start();
    } catch (error) {
      await this.endRun(app);
      if (!/took longer than/.test(`${error}`)) throw error;
      throw new AppProblem(
        "Stopped, because no run may take more than 6 hours.",
      );
    }
    // What it has left running belongs to the app from now on.
    this.states.update(app, { run: undefined });
    if (code === 0) return {};
    throw new AppProblem(`Exit code ${code}. The log has the details.`);
  }

  /**
   * Ends a command in the app that hasn't ended by itself, with all that it has started. A part that waits in
   * Linux has got its signal, and can do nothing more once the wait is over. So that one is forgotten too.
   */
  private async endRun(app: string): Promise<void> {
    const { run } = this.states.read(app);
    if (run === undefined) return;
    await this.docker.endExec(run);
    // Another one may have begun meanwhile.
    if (this.states.read(app).run === run) {
      this.states.update(app, { run: undefined });
    }
  }

  /** Ends the automation that an agent before this one has left. Nobody hears it any more. */
  private async endLostRun(app: string): Promise<void> {
    try {
      await Promise.all([this.docker.endRuns(app), this.endRun(app)]);
    } catch (error) {
      console.error(`Couldn't end an automation of ${app}:`, error);
    }
  }

  /** Builds the newest version of a project, unless that is here already. */
  private async build(
    app: string,
    version: Version,
    { id, lines, stopping, byItself }: RunningJob,
    step: Step,
  ): Promise<Outcome> {
    const build = version.builds!.find(({ image }) => buildIdOf(image) === id)!;
    if (isRecipe(build.source)) {
      return await this.buildAgain(app, version, build, stopping, lines, step);
    }
    const { image, source } = build;
    const { secrets } = this.layout.app(app);
    const { signal } = stopping;
    step("Looking for a new version");
    const newest = await this.builds.newest(app, build, secrets, signal);
    const { tag } = newest;
    // Only once it's clear how it ended. After a kill in between, the next look begins again.
    const seen = () => this.markSeen(app, id, seenName(source, newest));
    const [higher] = await this.higherThan(app, build, version, newest);
    if (higher) {
      this.remember(app, id, image);
      seen();
      return {
        message: `Nothing to build. The app has ${higher}, and the project only has ${tag} now.`,
      };
    }
    if (await this.docker.image(`${image}:${tag}`)) {
      this.remember(app, id, image, newest);
      seen();
      return {
        message: `${tag} is the newest version, and its image is here already.`,
      };
    }
    try {
      await this.builds.make(app, build, newest, {
        ...{ secrets, step, onLine: lines.add, signal, byItself },
      });
    } catch (error) {
      if (!signal.aborted) seen();
      throw error;
    }
    this.remember(app, id, image, newest);
    seen();
    await this.changes.pruneBuilds(app);
    return { message: `Built ${tag}.` };
  }

  /**
   * Builds an image from a folder of the app. The folder doesn't say whether the image is a new one, only
   * the image itself does. When it holds what the last one did, it goes away again.
   */
  private async buildAgain(
    app: string,
    version: Version,
    build: Build,
    { signal }: AbortController,
    lines: LastLines,
    step: Step,
  ): Promise<Outcome> {
    const { image } = build;
    const id = buildIdOf(image);
    const { secrets } = this.layout.app(app);
    step("Getting the newest files from Git");
    const newest = await this.builds.newest(app, build, secrets, signal);
    const { tag, commit } = newest;
    const before = await this.builtBefore(app, version, image);
    try {
      const news = await this.builds.make(app, build, newest, {
        ...{ secrets, step, onLine: lines.add, signal, before },
      });
      if (news?.length === 0) {
        await this.docker.removeImage(`${image}:${tag}`);
        this.markSeen(app, id, commit);
        const message = `Nothing in the image is new, so ${before} stays.`;
        lines.add(message);
        return { message };
      }
      if (news) lines.add(`New since ${before}:`);
      for (const line of news ?? []) lines.add(line);
    } catch (error) {
      await this.docker.removeImage(`${image}:${tag}`);
      if (!signal.aborted) this.markSeen(app, id, commit);
      throw error;
    }
    this.remember(app, id, image, newest);
    this.markSeen(app, id, commit);
    await this.changes.pruneBuilds(app);
    return { message: `Built ${tag}.` };
  }

  /** The last version of an image that is still here to compare a new one with. */
  private async builtBefore(
    app: string,
    { services }: Version,
    image: string,
  ): Promise<string | undefined> {
    const { built = [] } = this.states.read(app);
    const tags = [
      ...built.filter((one) => one.image === image).map(({ tag }) => tag),
      ...services.flatMap((one) => {
        const { name, tag } = readImage(one.image);
        return name === image && tag ? [tag] : [];
      }),
    ];
    for (const tag of tags) {
      if (await this.docker.image(`${image}:${tag}`)) return tag;
    }
    return undefined;
  }

  private knownTags(app: string, image: string): string[] {
    const { built = [], standIns = [] } = this.states.read(app);
    return [
      ...built.flatMap((one) => (one.image === image ? [one.tag] : [])),
      ...standIns.flatMap((one) => (one.image === image ? [one.to] : [])),
      ...this.installedTags(app, image),
    ];
  }

  private installedTags(app: string, image: string): string[] {
    const { services = [] } = this.states.read(app).deployed ?? {};
    return services.flatMap((one) => {
      const { name, tag } = readImage(one.image);
      return name === image && tag ? [tag] : [];
    });
  }

  /**
   * The installed version, with new images in the place of those from folders that are gone, for example
   * after Docker has lost everything. Does nothing in most cases.
   */
  private async withImages(
    app: string,
    version: Version,
    step: Step,
    byItself = false,
  ): Promise<Version> {
    const { builds = [], services } = version;
    const { folder: files, secrets } = this.layout.app(app);
    const images = services.map(({ image }) => image);
    const { folder } = version;
    const work = { folder, secrets, step, byItself };
    const renewed = await this.builds.renew(app, builds, images, work);
    if (renewed.length === 0) return version;
    putInto(files, renewed);
    const imageNow = (image: string) => {
      const { name, tag } = readImage(image);
      const own = renewed.find((one) => one.image === name && one.from === tag);
      return own ? `${name}:${own.to}` : image;
    };
    const next: Version = {
      ...version,
      folder: await this.standIns.folderWith(folder, renewed),
      services: services.map((one) => ({
        ...one,
        image: imageNow(one.image),
      })),
      folders: version.folders.map(({ uses, ...one }) => ({
        ...one,
        ...(uses && {
          uses: uses.map((use) => ({ ...use, image: imageNow(use.image) })),
        }),
      })),
    };
    const known = this.states.read(app).images;
    this.states.update(app, {
      deployed: next,
      standIns: await this.standIns.after(app, renewed),
      images: [...known, ...next.services.map(({ image }) => image)],
    });
    return next;
  }

  /** The versions of an image that the app runs and that are newer than another one. */
  private async higherThan(
    app: string,
    build: Build,
    { services }: Version,
    newest: SourceVersion,
  ): Promise<string[]> {
    const higher: string[] = [];
    for (const { name, tag = "" } of services.map((one) =>
      readImage(one.image),
    )) {
      if (name !== build.image || tag === newest.tag) continue;
      if (await this.builds.isOlder(app, build, newest, tag)) higher.push(tag);
    }
    return higher;
  }

  /** Remembers the newest version of a project, or that there is none to offer. */
  private remember(
    app: string,
    id: string,
    image: string,
    version?: SourceVersion,
  ): void {
    const { built = [] } = this.states.read(app);
    const at = new Date().toISOString();
    const others = built.filter((one) => one.id !== id);
    const own = built.filter((one) => one.id === id);
    const known = own.find((one) => one.tag === version?.tag);
    const kept = own.filter((one) => one !== known).slice(0, keptBuilds - 1);
    this.states.update(app, {
      built: version
        ? [known ?? { id, image, ...version, at }, ...kept, ...others]
        : others,
    });
  }

  private buildEnded(
    app: string,
    image: string,
    commit: string,
    problem?: string,
  ): void {
    const { failedBuilds = [] } = this.states.read(app);
    const others = failedBuilds.filter(
      (one) => one.image !== image || one.commit !== commit,
    );
    const at = new Date().toISOString();
    const message = shorten(problem ?? "", 1500);
    this.states.update(app, {
      failedBuilds: problem
        ? [{ image, commit, at, message }, ...others].slice(0, 20)
        : others,
    });
  }

  private buildProblemOf(app: string, image: string, commit: string) {
    const found = this.states
      .read(app)
      .failedBuilds?.find(
        (one) => one.image === image && one.commit === commit,
      );
    const age = Date.now() - Date.parse(found?.at ?? "");
    return age >= 0 && age < failedBuildMs ? found?.message : undefined;
  }

  private markSeen(app: string, job: string, version?: string): void {
    if (version === undefined) return;
    this.news.delete(`${app} ${job}`);
    const { seen = [] } = this.states.read(app);
    this.states.update(app, {
      seen: [{ job, version }, ...seen.filter((one) => one.job !== job)],
    });
  }

  /** Whatever the program has said, nobody may read a password there. */
  private saveJobLog(
    app: string,
    job: string,
    { kept }: LastLines,
    secrets: string,
  ): void {
    const hide = secretHider([secrets]);
    const lines = kept.map((line) => ({ ...line, text: hide(line.text) }));
    this.keptLogs.save(app, `job-${job}`, lines);
  }

  async findDue({ onlyFolders = false } = {}): Promise<
    { app: string; job: string }[]
  > {
    const due: { app: string; job: string }[] = [];
    /** Several apps can wait for the same project. */
    const answers = new Map<string, Promise<string>>();
    for (const app of this.states.names()) {
      const { deployed, stopped } = this.states.read(app);
      if (!deployed || stopped) continue;
      for (const about of deployed.about.jobs) {
        const { service: job, isOff } = about;
        const source = watchedBy(about);
        if (!source || isOff) continue;
        if (onlyFolders && !isRecipe(source)) continue;
        const key = `${app} ${job}`;
        try {
          const now = await this.lookAt(app, deployed, job, source, answers);
          this.lookProblems.delete(key);
          // It says at its end what it has seen.
          if (this.jobs.get(app)?.id === job) continue;
          if (this.waiting.get(app)?.id === job) continue;
          const { seen = [] } = this.states.read(app);
          const before = seen.find((one) => one.job === job)?.version;
          if (now === before) continue;
          const isFirst = before === undefined;
          const { built = [], badImages = [] } = this.states.read(app);
          const last = built.find(({ id }) => id === job);
          // Its last image was made from just this, also when somebody has tried something else since then.
          const isKnown =
            isRecipe(source) &&
            last?.commit === now &&
            !badImages.includes(`${last.image}:${last.tag}`);
          if (isKnown || (isFirst && !isNewFor(deployed, job, now))) {
            this.markSeen(app, job, now);
            continue;
          }
          this.news.set(key, now);
          due.push({ app, job });
        } catch (error) {
          const text = this.runner.explain(app, error);
          this.lookProblems.set(key, text);
        }
        this.reports.wake(app);
      }
    }
    return due;
  }

  async findNewer(options: { again?: boolean } = {}): Promise<NewerLook> {
    const images = await this.reports.images();
    return await this.newerImages.look([...images.keys()], {
      ...options,
      appOf: (image) => images.get(image)!,
    });
  }

  private lookAt(
    app: string,
    { builds = [] }: Version,
    job: string,
    source: Source | Recipe,
    answers: Map<string, Promise<string>>,
  ): Promise<string> {
    const build = builds.find(({ image }) => buildIdOf(image) === job);
    const name = build?.token;
    const { secrets } = this.layout.app(app);
    if (isRecipe(source)) {
      return this.builds.look(app, build as RecipeBuild);
    }
    // Another app may have another token for the same repo.
    const key = [source.repo, source.ref, name && `${app} ${name}`].join(" ");
    const known = answers.get(key);
    if (known) return known;
    const answer = this.builds.look(app, source, { name, secrets });
    answers.set(key, answer);
    return answer;
  }

  async stopJob(app: string, job: string): Promise<void> {
    requireName(app);
    const waiting = this.waiting.get(app);
    if (waiting?.id === job) waiting.stopping.abort();
    if (this.jobs.get(app)?.id === job) await this.endJob(app, "itself");
    const needed = this.needed.get(app);
    if (needed?.id !== job) return;
    // What needed the image ends too, and then the app is as it was before.
    needed.stopping.abort();
    while (this.needed.get(app) === needed) await sleep(this.endingMs);
  }

  /** An automation can take hours, and somebody who stops the app doesn't want to wait for it. */
  private async endJob(app: string, by: "app" | "itself"): Promise<void> {
    if (by === "app") this.waiting.get(app)?.stopping.abort();
    const job = this.jobs.get(app);
    if (!job) return;
    const now = this.busy.get(app);
    job.stoppedBy = by;
    job.stopping.abort();
    // Its container may only just be made, so one time isn't always enough.
    while (this.jobs.get(app) === job) {
      await this.docker.endRuns(app);
      if (!(await this.docker.endExec(job.run))) {
        throw new AppProblem(
          "The command can't end yet, because it waits for something that doesn't answer, such as a network folder. As soon as that is back, the command ends.",
        );
      }
      await sleep(this.endingMs);
    }
    // The next one may have begun already.
    while (this.busy.get(app) === now) await sleep(this.endingMs);
  }

  async logs(app: string, options: LogOptions = {}): Promise<AppLogLine[]> {
    requireName(app);
    const { of, lines = 200 } = options;
    const running = [this.jobs.get(app), this.needed.get(app)].find(
      (one) => typeof of === "object" && one?.id === of.job,
    );
    if (running) {
      const hide = secretHider([this.layout.app(app).secrets]);
      return running.lines.kept
        .slice(-lines)
        .map((line) => ({ ...line, text: hide(line.text) }));
    }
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

  async hold({ limitMs = 15 * 60_000 } = {}): Promise<() => void> {
    if (this.isHeld) throw new AppProblem(busyMachine);
    this.isHeld = true;
    const deadline = performance.now() + limitMs;
    while (this.busy.size > 0) {
      if (performance.now() > deadline) {
        this.isHeld = false;
        const [app] = this.busy.keys();
        throw new AppProblem(
          `${app} is still busy. Try again when it's done, or stop it.`,
        );
      }
      await sleep(this.endingMs);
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
    const hadBuilds = this.states.read(app).deployed?.builds !== undefined;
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
    if (hadBuilds && !this.states.read(app).deployed?.builds) {
      void this.tidyBuilder();
    }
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
    return await this.alone(app, action, begun.startedAt, async (now) => {
      let recovery: AppResult["recovery"];
      const step: Step = (title, progress) => {
        now.step = title;
        recovery = progress && { title, ...progress };
        outerStep?.(title, progress);
        this.reports.wake(app);
      };
      let outcome: Outcome;
      let failedAt: string | undefined;
      try {
        outcome = await work(step);
        if (outcome.problem)
          failedAt = outcome.step || recovery?.failedAt || now.step;
      } catch (error) {
        failedAt = recovery?.failedAt ?? now.step;
        outcome = {
          problem: this.runner.explain(app, error),
          ...(error instanceof StoppedBuild && { stopped: true }),
        };
      }
      const { problem, message = problem, snapshot, stopped } = outcome;
      const result: AppResult = {
        ...begun,
        ...{ app, action, endedAt: new Date().toISOString() },
        succeeded: problem === undefined,
        ...(message && { message: shorten(message, 1500) }),
        ...(failedAt && { step: failedAt }),
        ...(problem && recovery && { recovery }),
        ...(snapshot && { snapshot }),
        ...(stopped && { stopped }),
      };
      const isKnown =
        existsSync(this.layout.app(app).state) ||
        (await this.reports.isInGit(app));
      // Nobody may fill the disk with the names of apps that don't exist.
      if (!isKnown) return result;
      const { change, history } = this.states.read(app);
      const isStuck = problem !== undefined && !outcome.state && change;
      this.states.update(app, {
        ...(isStuck && {
          change: {
            ...change,
            ...(recovery?.failedAt && { failedAt: recovery.failedAt }),
            stuck: result.message,
          },
        }),
        ...outcome.state,
        history: [result, ...history.filter(({ id }) => id !== result.id)],
      });
      if (!isStuck) await clearPrepared(this.layout.app(app));
      return result;
    });
  }

  /** Makes sure that nothing else changes the app meanwhile. */
  private async alone<T>(
    app: string,
    action: AppAction,
    startedAt: string,
    work: (now: Busy) => Promise<T>,
  ): Promise<T> {
    if (this.busy.has(app)) {
      throw new AppProblem(
        this.jobs.has(app)
          ? "An automation of this app is running. Wait for its end, or stop it."
          : "This app is still busy with another change. Try again when it's done.",
      );
    }
    const now: Busy = { action, step: "", startedAt };
    this.busy.set(app, now);
    try {
      return await work(now);
    } finally {
      this.busy.delete(app);
      this.reports.wake(app);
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
      [this.layout.builds, /\.tmp$/],
    ] as const) {
      if (!existsSync(place)) continue;
      for (const name of readdirSync(place)) {
        if (!isHalfDone.test(name)) continue;
        await rm(join(place, name), { recursive: true, force: true });
      }
    }
  }

  private async recoverApp(app: string): Promise<AppResult | undefined> {
    const { change, deployed } = this.states.read(app);
    // Neither this app nor the others wait for it, because its end can take long.
    if (deployed) void this.endLostRun(app);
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
    await rm(this.layout.app(app).oldSecrets, { recursive: true, force: true });
    await this.snapshots.forgetSecrets(app);
    if (!deployed) return undefined;
    try {
      // An older agent may have written its rules in another way.
      await this.runner.allow(app);
    } catch (error) {
      console.error(`Couldn't set the firewall for ${app}:`, error);
    }
    return await this.recoverContainers(app, deployed);
  }

  /** A Docker restart can leave services stopped even while the agent continues to run. */
  private async recoverContainers(app: string, deployed: Version) {
    const { stopped, restarts } = this.states.read(app);
    const begun = newBegun();
    const mount = stopped ? undefined : this.runner.missingMount(deployed);
    if (stopped || mount) {
      // Docker starts what ran before on its own, also with an empty folder in the place of a disk.
      return await this.alone(app, "stop", begun.startedAt, async () => {
        if ((await this.docker.containers(app)).length > 0) {
          await this.runner.takeDown(app);
        }
        const why = mount && missingWords(mount);
        this.states.update(app, {
          down: why ? { id: begun.id, why, mount } : undefined,
        });
        return undefined;
      });
    }
    // What Docker doesn't start again after a restart of the machine is missing too.
    const containers = await this.docker.containers(app);
    const isWhole = deployed.services.every(
      ({ name, role }) =>
        role === "job" ||
        containers.some(
          ({ service, restart, state, isOneOff }) =>
            service === name &&
            !isOneOff &&
            (role === "once" ||
              restart === "always" ||
              restart === "unless-stopped" ||
              state === "running" ||
              state === "restarting" ||
              state === "paused"),
        ),
    );
    if (isWhole && !restarts) return undefined;
    return await this.startByItself(app, deployed, begun);
  }

  private async startByItself(app: string, version: Version, begun: Begun) {
    return await this.carryOut(
      ...([app, "start", begun, undefined] as const),
      async (step) => {
        await this.startAnew(app, version, step, begun.id, true);
        return {};
      },
    );
  }

  /** What the clock brings: disks that are back, what went wrong for a moment, and data that has grown. */
  private async lookAfter(): Promise<void> {
    const isTimeToRetry = Date.now() - this.lastRetry > retryMs;
    if (isTimeToRetry) this.lastRetry = Date.now();
    await Promise.all(
      this.states.names().map(async (app) => {
        if (this.busy.has(app) || this.isHeld) return;
        // A second reconnect can arrive while a service is starting. Leave its request queued.
        const recheck = this.recheck.delete(app);
        try {
          await this.lookAfterOne(app, isTimeToRetry, recheck);
        } catch (error) {
          if (recheck) this.recheck.add(app);
          console.error(`Couldn't look after ${app}:`, error);
        }
      }),
    );
    if (!this.isMeasuring) void this.measure();
  }

  private async lookAfterOne(
    app: string,
    isTimeToRetry: boolean,
    recheck: boolean,
  ) {
    const { change, deployed, down, stopped } = this.states.read(app);
    if (this.unsettled.has(app) || (change && isTimeToRetry)) {
      await this.recoverApp(app);
      this.unsettled.delete(app);
      return;
    }
    if (change || !deployed || stopped) return;
    if (!down) {
      if (recheck) await this.recoverContainers(app, deployed);
      return;
    }
    if (this.runner.missingMount(deployed)) return;
    // Another Docker restart may have interrupted the previous attempt.
    if (!down.mount && !recheck && !isTimeToRetry) return;
    const containers = await this.docker.containers(app);
    // One that runs but isn't healthy may still need time, and to start it anew would take that away.
    if (isRunning(deployed.services, containers)) {
      const isGood = isHealthy(deployed.services, containers);
      if (isGood) this.states.update(app, { down: undefined });
      return;
    }
    // The same id, so that the history only has the last try.
    const begun = { ...newBegun(), id: down.id };
    await this.startByItself(app, deployed, begun);
  }

  /**
   * Stops and starts it. After a kill in between, `recover` does it again, because Docker may still be
   * stopping what looks as if it ran. When it doesn't start, that is tried again later.
   */
  private async startAnew(
    app: string,
    version: Version,
    step: Step,
    id: string,
    byItself = false,
  ): Promise<void> {
    const { stopped } = this.states.read(app);
    this.states.update(app, {
      ...{ stopped: undefined, down: undefined, restarts: true },
    });
    const start = async (version: Version) => {
      step("Stopping the app");
      await this.runner.takeDown(app);
      await this.atPoint("restart: down");
      await this.runner.bringUp(app, version, step, byItself);
    };
    try {
      await start(await this.withImages(app, version, step, byItself));
      this.states.update(app, { restarts: undefined });
    } catch (error) {
      const why = this.runner.explain(app, error);
      // The start never got to the app itself, so one that somebody had stopped stays that way.
      const isAsBefore = error instanceof StoppedBuild && stopped;
      this.states.update(app, {
        restarts: undefined,
        ...(isAsBefore ? { stopped } : { down: { id, why } }),
      });
      throw error;
    }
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

  /** The snapshots that nobody needs for the last undo, the oldest first. */
  private spareSnapshots(): { app: string; id: string; at: string }[] {
    return this.states
      .names()
      .filter((app) => !this.busy.has(app) && !this.states.read(app).change)
      .flatMap((app) =>
        this.snapshots
          .list(app)
          .slice(1)
          .map(({ id, at }) => ({ app, id, at })),
      )
      .sort((a, b) => a.at.localeCompare(b.at));
  }

  private async isTight(isCleaning: boolean): Promise<boolean> {
    const usage = await this.readSpace();
    return usage !== undefined && isTight(usage, isCleaning);
  }

  async canMakeSpace(): Promise<boolean> {
    if (this.isHeld || !(await this.isTight(false))) return false;
    if (this.spareSnapshots().length > 0) return true;
    for (const app of this.states.names()) {
      if (this.busy.has(app)) continue;
      const images = await this.changes.spareImages(app);
      if (images.some((one) => !this.usedImages.has(one))) return true;
    }
    return false;
  }

  async makeSpace(step: Step): Promise<{ snapshots: number; images: number }> {
    const removed = { snapshots: 0, images: 0 };
    const removeImages = async (app: string) => {
      await this.alone(app, "undo", newBegun().startedAt, async () => {
        for (const image of await this.changes.spareImages(app)) {
          await this.docker.removeImage(image);
          const isGone = (await this.docker.image(image)) === undefined;
          if (isGone) removed.images++;
          else this.usedImages.add(image);
        }
      });
    };
    step("Removing old images");
    for (const app of this.states.names()) {
      if (!this.busy.has(app) && !this.isHeld) await removeImages(app);
    }
    step("Removing old snapshots");
    // Otherwise a snapshot would go for the space that the images are just giving back.
    await this.volumes.settle(this.layout.root);
    while (!this.isHeld && (await this.isTight(true))) {
      const [oldest] = this.spareSnapshots();
      if (!oldest) break;
      const { app, id } = oldest;
      await this.alone(app, "undo", newBegun().startedAt, async () => {
        await this.snapshots.remove(app, id);
        removed.snapshots++;
      });
      await removeImages(app);
      // Otherwise it would go on and on, because the space isn't free yet.
      await this.volumes.settle(this.layout.root);
    }
    return removed;
  }

  private requireDeployed(app: string): Version {
    const { deployed } = this.states.read(app);
    if (!deployed) throw new AppProblem("This app isn't on this machine.");
    return deployed;
  }
}

type RunningJob = {
  /** The Compose service, or the id of a command or a build. */
  id: string;
  /** Names this one run. */
  run: string;
  lines: LastLines;
  stopping: AbortController;
  /** Nobody has asked for it now. */
  byItself: boolean;
  stoppedBy?: "app" | "itself";
};

/** What `Builds.look` answers for this version. */
const seenName = (
  { ref }: Source,
  { tag, commit }: { tag: string; commit: string },
) => (ref === newestTag ? tag : commit);

/** Whether the app runs another version of a project. For anything but a build, nobody can tell. */
function isNewFor(
  { builds = [], services }: Version,
  job: string,
  newest: string,
): boolean {
  const build = builds.find(({ image }) => buildIdOf(image) === job);
  if (!build) return false;
  const tags = services
    .map(({ image }) => readImage(image))
    .filter(({ name }) => name === build.image)
    .map(({ tag = "" }) => tag);
  return !tags.some((tag) =>
    isRecipe(build.source)
      ? false
      : build.source.ref === newestTag
        ? tag === newest
        : newest.startsWith(commitIn(tag) ?? " "),
  );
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
