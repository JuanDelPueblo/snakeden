import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { composeFile, settingsFile } from "../../config/app.ts";
import { readImage } from "../../config/image.ts";
import { watchedBy } from "../../config/plan.ts";
import { isBuildId, isLocalImage, isRecipe } from "../../config/source.ts";
import type { Docker } from "../docker/types.ts";
import type { Step } from "../system.ts";
import type { Builds, Renewed } from "./builds.ts";
import type { ConfigRepo } from "./config-repo.ts";
import { isRunning, isStoppedByHand } from "./health.ts";
import type { Layout } from "./layout.ts";
import type { KeptLogs } from "./logs.ts";
import type { Runner } from "./runner.ts";
import type { Snapshots } from "./snapshots.ts";
import type { StandIns } from "./stand-ins.ts";
import type { AppState, AppStates, Change, Version } from "./state.ts";
import type { Volumes } from "./volumes.ts";

/** What a change has done, and what to remember about the app in the same moment. */
export type Outcome = {
  state?: Partial<AppState>;
  /** Set when it failed. */
  problem?: string;
  /** What was being done when it failed. The last step, unless something else is said. */
  step?: string;
  message?: string;
  snapshot?: string;
  /** Somebody has ended it early. */
  stopped?: true;
};

export type ChangesOptions = {
  layout: Layout;
  docker: Docker;
  repo: ConfigRepo;
  states: AppStates;
  volumes: Volumes;
  snapshots: Snapshots;
  runner: Runner;
  builds: Builds;
  standIns: StandIns;
  keptLogs: KeptLogs;
  keep: { count: number; days: number };
  /** Called between the parts of a change. */
  atPoint: (name: string) => Promise<void>;
};

/**
 * Changes what is on the machine, so that it can be killed at any moment. What it's about to do is on the
 * disk before it happens, and `settle` ends whatever a kill has left. The change is only over when the
 * state that these functions answer with is written.
 */
export class Changes {
  private readonly options: ChangesOptions;

  constructor(options: ChangesOptions) {
    this.options = options;
  }

  /** Puts another version in the place of the one that runs. Everything it needs is there already. */
  async replace(
    app: string,
    change: Change & { version: Version; snapshot: string },
    step: Step,
  ): Promise<Outcome> {
    const { states, docker, runner, snapshots, volumes, atPoint } =
      this.options;
    const { deployed, images, stopped } = states.read(app);
    const isStopped =
      stopped || (deployed && isStoppedByHand(await docker.containers(app)));
    states.update(app, {
      change,
      stopped: isStopped || undefined,
      images: [...images, ...imagesOf(change.version)],
    });
    await atPoint("begun");
    let doing = "Preparing the app";
    const say: Step = (title) => {
      doing = title;
      step(title);
    };
    try {
      // What other programs have written can take the disk a while. While that lasts, the app still runs.
      if (deployed && !isStopped) await volumes.sync(this.options.layout.root);
      // For a new app, these are over before anybody could read them.
      if (deployed) say("Stopping the app");
      await runner.takeDown(app);
      await atPoint("stopped");
      if (deployed) say("Saving its data");
      const { data } = this.options.layout.app(app);
      await volumes.repair(data);
      // Again, because the app could still change it until now.
      await volumes.requireWhole(data);
      await volumes.adopt(data);
      await atPoint("adopted");
      await snapshots.take(app, {
        ...{ id: change.snapshot, at: change.startedAt },
        before: change.action === "remove" ? "deploy" : change.action,
        ...(deployed && { version: deployed }),
      });
      await atPoint("saved");
      states.update(app, { change: { ...change, phase: "switching" } });
      await atPoint("switching");
      say("Installing the new version");
      await this.install(app, change);
      await atPoint("installed");
      if (!isStopped) await runner.bringUp(app, change.version, say);
      await atPoint("healthy");
      states.update(app, { change: { ...change, phase: "proven" } });
      await atPoint("proven");
    } catch (error) {
      const why = runner.explain(app, error);
      return { ...(await this.goBack(app, why, step, doing)), step: doing };
    }
    return await this.finish(app);
  }

  /**
   * Puts a version in place that differs only in its automations, while the app runs. A kill in between
   * leaves files that say more than the state, or less. That does no harm, because only the state says what
   * may run, and the next try writes them again.
   */
  async takeOver(
    app: string,
    version: Version,
    renewed: Renewed[],
  ): Promise<Outcome> {
    const { layout, states, volumes, atPoint } = this.options;
    const { folder, nextFolder } = layout.app(app);
    const { failed, images, deployed } = states.read(app);
    states.update(app, { images: [...images, ...imagesOf(version)] });
    // One file after the other. To change the folder would take what containers have mounted from it away.
    for (const name of [composeFile, settingsFile]) {
      const next = join(nextFolder, name);
      if (existsSync(next)) await rename(next, join(folder, name));
      else await rm(join(folder, name), { force: true });
      await atPoint(`took over ${name}`);
    }
    await volumes.sync(layout.root);
    await this.tidy(app, version);
    return {
      state: {
        deployed: { ...version, at: new Date().toISOString() },
        failed: failed.filter((one) => one.folder !== version.folder),
        ...this.takeOverJobs(app, deployed, version),
        ...(await this.standInFor(app, renewed)),
      },
    };
  }

  /**
   * What the machine remembers about automations goes with them, or one that gets the name of an old one
   * would begin with its failures. One that only has another name keeps it.
   */
  private takeOverJobs(
    app: string,
    before: Version | undefined,
    after: Version,
  ): Pick<AppState, "seen" | "jobsSince" | "failedBuilds"> {
    const { states, keptLogs } = this.options;
    const {
      history,
      seen = [],
      jobsSince = [],
      failedBuilds = [],
    } = states.read(app);
    /** A build with other settings, such as more memory, gets another chance at once. */
    const isSameBuild = (image: string | undefined) => {
      const [was, is] = [before, after].map((version) => {
        const { name, schedule, isByHand, isOff, ...rest } =
          version?.builds?.find((one) => one.image === image) ?? {};
        return rest;
      });
      return Bun.deepEquals(was, is);
    };
    const old = before?.about.jobs ?? [];
    const now = after.about.jobs;
    const renamed = renamedIn(old, now);
    const nameOf = (job: string) => renamed.get(job) ?? job;
    const ids = now.map(({ service }) => service);
    const known = old
      .map(({ service }) => nameOf(service))
      .filter((id) => ids.includes(id));
    // For the result of the change that runs now, this is read again.
    states.update(app, {
      history: history.flatMap((one) => {
        if (one.job === undefined) return [one];
        const job = nameOf(one.job);
        return known.includes(job) ? [{ ...one, job }] : [];
      }),
    });
    // The first image of a new build was made a moment ago, for this version.
    const builds = ids.filter(isBuildId);
    keptLogs.keepJobs(app, [...known, ...builds], renamed);
    const at = new Date().toISOString();
    return {
      jobsSince: ids.flatMap((job) => {
        if (!known.includes(job)) return [{ job, at }];
        const since = jobsSince.find((one) => nameOf(one.job) === job);
        return since ? [{ ...since, job }] : [];
      }),
      failedBuilds: failedBuilds.filter(({ image }) => isSameBuild(image)),
      seen: seen.flatMap((one) => {
        const job = nameOf(one.job);
        const next = now.find(({ service }) => service === job);
        const [was, is] = [
          old.find(({ service }) => service === one.job),
          next,
        ].map((job) => job && watchedBy(job));
        // What it has seen of another repo says nothing about the one that it looks at now.
        const isSame =
          is &&
          Bun.deepEquals(was, is) &&
          (!next?.builds || isSameBuild(next.builds.image));
        return isSame ? [{ ...one, job }] : [];
      }),
    };
  }

  private async standInFor(
    app: string,
    renewed: Renewed[],
  ): Promise<Pick<AppState, "standIns">> {
    if (renewed.length === 0) return {};
    return { standIns: await this.options.standIns.after(app, renewed) };
  }

  /** Images from folders that an app has had a problem with, and not before. */
  private badImagesOf(
    app: string,
    { builds = [], services }: Version,
  ): Pick<AppState, "badImages"> {
    const { badImages = [], deployed } = this.options.states.read(app);
    const own = services
      .map(({ image }) => image)
      .filter(
        (image) =>
          !deployed?.services.some((one) => one.image === image) &&
          builds.some(
            (one) =>
              one.image === readImage(image).name && isRecipe(one.source),
          ),
      );
    if (own.length === 0) return {};
    return { badImages: [...new Set([...own, ...badImages])].slice(0, 20) };
  }

  /** Takes an app away. Its state already says so. */
  async remove(app: string, step: Step): Promise<Outcome> {
    const { layout, states, volumes, snapshots, runner, atPoint } =
      this.options;
    const { keepDataIn } = states.read(app).change!;
    const paths = layout.app(app);
    step("Stopping the app");
    await runner.takeDown(app);
    await atPoint("remove: stopped");
    step("Removing it");
    await runner.connect(app, undefined);
    if (keepDataIn && existsSync(paths.data)) {
      await mkdir(layout.removed, { recursive: true, mode: 0o700 });
      await rename(paths.data, keepDataIn);
    }
    await atPoint("remove: data");
    await volumes.remove(paths.data);
    await volumes.remove(paths.cache);
    await snapshots.removeAll(app);
    await atPoint("remove: snapshots");
    for (const path of [paths.folder, paths.secrets, paths.logs]) {
      await rm(path, { recursive: true, force: true });
    }
    await volumes.sync(layout.root);
    await this.tidy(app, undefined);
    await this.forgetBuilds(app);
    return {
      state: {
        ...{ change: undefined, deployed: undefined, stopped: undefined },
        ...{ down: undefined, data: undefined },
        ...{ built: undefined, seen: undefined, failedBuilds: undefined },
        ...{ standIns: undefined, badImages: undefined },
      },
      ...(keepDataIn && { message: `Its data is in ${keepDataIn} now.` }),
    };
  }

  /** Ends a change that was interrupted, or that got stuck. */
  async settle(app: string, step: Step): Promise<Outcome> {
    const { states, docker, runner } = this.options;
    const { change, stopped } = states.read(app);
    if (change?.phase === "removing") return await this.remove(app, step);
    if (change?.phase !== "proven") {
      const why = change?.why ?? "The change stopped before it was done.";
      return await this.goBack(app, why, step, change?.failedAt);
    }
    // The app may have accepted writes since it passed its checks. Recheck it without rolling back.
    const version = change.version!;
    let down: AppState["down"];
    const runs =
      !stopped &&
      !runner.missingMount(version) &&
      isRunning(version.services, await docker.containers(app));
    if (!runs) await runner.takeDown(app);
    if (!stopped) {
      try {
        runner.requireMounts(version);
        if (runs) await runner.waitUntilReady(app, version, step);
        else await runner.bringUp(app, version, step);
      } catch (error) {
        const why = runner.explain(app, error);
        down = { id: change.id, why, mount: runner.missingMount(version) };
      }
    }
    const { state, ...outcome } = await this.finish(app);
    return {
      ...outcome,
      state: { ...state, down },
      ...(down && {
        message: `The new version is installed, but it isn't ready. ${down.why}`,
      }),
    };
  }

  private async install(app: string, change: Change): Promise<void> {
    const { layout, volumes, snapshots, runner, atPoint } = this.options;
    const paths = layout.app(app);
    if (change.data) {
      if (change.keepDataIn && existsSync(paths.data)) {
        await mkdir(layout.removed, { recursive: true, mode: 0o700 });
        await rename(paths.data, change.keepDataIn);
      }
      await volumes.remove(paths.data);
      await atPoint("removed the old data");
      await rename(change.data, paths.data);
    }
    if (change.from) {
      await snapshots.restore(app, change.from, paths.nextSecrets);
    } else if (!change.keepsFiles) {
      for (const [now, next] of [
        [paths.folder, paths.nextFolder],
        [paths.secrets, paths.nextSecrets],
      ] as const) {
        await rm(now, { recursive: true, force: true });
        await atPoint("removed the old files");
        await rename(next, now);
      }
    }
    await volumes.sync(layout.root);
    await atPoint("files are there");
    await runner.connect(app, change.version);
  }

  /** The new version has worked, so nothing here may take it back. */
  private async finish(app: string): Promise<Outcome> {
    const { states, snapshots, atPoint } = this.options;
    const { change, deployed, failed } = states.read(app);
    const { version, action, snapshot, keepDataIn } = change!;
    // There is nothing to go back to when this is its first version.
    if (snapshot && !deployed) await snapshots.remove(app, snapshot);
    await this.tidy(app, version);
    await atPoint("tidy");
    const folders = [version!.folder, change!.asked];
    const others = failed.filter(({ folder }) => !folders.includes(folder));
    const left =
      action === "undo" && deployed
        ? [
            failureOf(
              deployed,
              "Somebody went back from it to another version.",
            ),
          ]
        : [];
    return {
      state: {
        ...{ change: undefined, down: undefined },
        deployed: { ...version!, at: new Date().toISOString() },
        failed: [...left, ...others],
        ...this.takeOverJobs(app, deployed, version!),
        ...(await this.standInFor(app, change!.renewed ?? [])),
      },
      ...(snapshot && deployed && { snapshot }),
      ...(keepDataIn && {
        message: `The data that was here before is in ${keepDataIn} now.`,
      }),
    };
  }

  /** Puts everything back as it was before the change, and starts it when it ran before. */
  private async goBack(
    app: string,
    why: string,
    step: Step,
    failedAt?: string,
  ): Promise<Outcome> {
    const { layout, states, snapshots, volumes, runner, atPoint } =
      this.options;
    const { change, deployed, stopped, failed } = states.read(app);
    const { version, snapshot, action, data, keepDataIn } = change!;
    const title = deployed
      ? "Going back to the version before"
      : "Removing it again";
    step(title, { failedAt, status: "running" });
    if (change!.phase === "switching") {
      await runner.takeDown(app, "failed");
      await atPoint("back: stopped");
      const { oldSecrets } = layout.app(app);
      await snapshots.restore(app, snapshot!, oldSecrets);
      await atPoint("back: restored");
      await runner.connect(app, deployed);
      // It is back at its place, from the snapshot.
      if (keepDataIn) await volumes.remove(keepDataIn);
      // From here on it's all as before, so this is never done twice.
      states.update(app, {
        change: { ...change!, phase: "untouched", why, failedAt },
        // Other data says nothing about the version.
        ...(action !== "restore" && {
          failed: [
            failureOf({ folder: change!.asked ?? version!.folder }, why),
            ...failed,
          ],
          ...this.badImagesOf(app, version!),
        }),
      });
      await atPoint("back: written down");
    } else {
      // After a kill, Docker may still be stopping what looks as if it ran.
      await runner.takeDown(app);
      await volumes.repair(layout.app(app).data);
    }
    if (data) await volumes.remove(data);

    let now = "The app isn't on this machine anymore.";
    let isAsBefore = true;
    let down: AppState["down"];
    if (deployed && stopped) {
      now = "The version before is back, and stays stopped.";
    } else if (deployed) {
      try {
        runner.requireMounts(deployed);
        await runner.bringUp(app, deployed, () => {});
        now = "The version before runs again, with its data from before.";
      } catch (error) {
        isAsBefore = false;
        const why = runner.explain(app, error);
        down = { id: change!.id, why, mount: runner.missingMount(deployed) };
        now = `The version before is back, but it doesn't work now either. ${why}`;
      }
    } else {
      await volumes.remove(layout.app(app).cache);
    }
    if (isAsBefore) await snapshots.remove(app, snapshot!);
    await this.tidy(app, deployed);
    if (isAsBefore) step(title, { failedAt, status: "succeeded" });
    return {
      state: { change: undefined, down },
      problem: `${why} ${now}`,
      ...(!isAsBefore && { snapshot }),
    };
  }

  /** Keeps the last two of each build, and what the app runs or can go back to. */
  async pruneBuilds(app: string): Promise<void> {
    const { docker, states, snapshots } = this.options;
    try {
      const { deployed, built = [], images } = states.read(app);
      const versions = [
        ...(deployed ? [deployed] : []),
        ...snapshots.list(app).flatMap(({ version }) => version ?? []),
      ];
      const needed = new Set([
        ...built.map(({ image, tag }) => `${image}:${tag}`),
        ...[...images, ...versions.flatMap(imagesOf)],
      ]);
      const names = [
        ...built.map(({ image }) => image),
        ...versions.flatMap(({ builds = [] }) => builds.map((b) => b.image)),
        ...images.filter(isLocalImage).map((one) => readImage(one).name),
      ];
      for (const name of new Set(names)) {
        for (const tag of await docker.versionsOf(name)) {
          const image = `${name}:${tag}`;
          if (!needed.has(image)) await docker.removeImage(image);
        }
      }
    } catch (error) {
      console.error(`Couldn't remove old builds of ${app}:`, error);
    }
  }

  /**
   * Images that nothing here needs now or for the last undo: older ones that were built or stayed behind.
   * Those of older snapshots go together with these.
   */
  async spareImages(app: string): Promise<string[]> {
    const { docker, states, snapshots } = this.options;
    const { deployed, images, built = [], change } = states.read(app);
    if (change) return [];
    const earlier = snapshots.list(app).map(({ version }) => version);
    const newest = built.filter(
      ({ id }, i) => built.findIndex((one) => one.id === id) === i,
    );
    const others = states
      .names()
      .filter((name) => name !== app)
      .flatMap((name) => states.read(name).images);
    const needed = new Set([
      ...[deployed, earlier[0]].flatMap(imagesOf),
      ...earlier.flatMap(imagesOf).filter(isLocalImage),
      ...newest.map(({ image, tag }) => `${image}:${tag}`),
      ...others,
    ]);
    const all = [
      ...images,
      ...built.map(({ image, tag }) => `${image}:${tag}`),
    ];
    const spare: string[] = [];
    for (const image of new Set(all)) {
      const isThere = !needed.has(image) && (await docker.image(image));
      if (isThere) spare.push(image);
    }
    return spare;
  }

  private async forgetBuilds(app: string): Promise<void> {
    const { docker, states, builds } = this.options;
    try {
      const { deployed, built = [] } = states.read(app);
      const names = [...built, ...(deployed?.builds ?? [])];
      for (const image of new Set(names.map((one) => one.image))) {
        for (const tag of await docker.versionsOf(image)) {
          await docker.removeImage(`${image}:${tag}`);
        }
      }
      await builds.forget(app);
    } catch (error) {
      console.error(`Couldn't remove what was built for ${app}:`, error);
    }
  }

  /** Removes what nobody needs any more. When that fails, the change has still worked. */
  private async tidy(app: string, version: Version | undefined): Promise<void> {
    const { docker, repo, states, snapshots, keep } = this.options;
    try {
      await snapshots.forgetSecrets(app);
      // First what frees space.
      await snapshots.prune(app, keep);
      const earlier = snapshots.list(app).map((one) => one.version);
      // A registry still has the ones of older snapshots. What was built here is only here.
      const own = [
        ...[version, earlier[0]].flatMap(imagesOf),
        ...earlier.flatMap(imagesOf).filter(isLocalImage),
      ];
      const others = states
        .names()
        .filter((name) => name !== app)
        .flatMap((name) => states.read(name).images);
      const built = (states.read(app).built ?? []).map(
        ({ image, tag }) => `${image}:${tag}`,
      );
      const needed = new Set([...own, ...others, ...(version ? built : [])]);
      for (const image of states.read(app).images) {
        if (!needed.has(image)) await docker.removeImage(image);
      }
      states.update(app, { images: own });
      await repo.keep(app, version?.commit);
    } catch (error) {
      console.error(`Couldn't tidy up after ${app}:`, error);
    }
  }
}

/**
 * The names from now of commands that had another one before. Nothing in the files says so, but such a
 * command stands at the same place, and does the same.
 */
function renamedIn(
  before: Version["about"]["jobs"],
  after: Version["about"]["jobs"],
): Map<string, string> {
  if (before.length !== after.length) return new Map();
  const isIn = (jobs: typeof before, id: string) =>
    jobs.some(({ service }) => service === id);
  return new Map(
    before.flatMap((old, i) => {
      const now = after[i]!;
      const isRenamed =
        old.runs &&
        old.runs.command === now.runs?.command &&
        !isIn(after, old.service) &&
        !isIn(before, now.service);
      return isRenamed ? [[old.service, now.service] as const] : [];
    }),
  );
}

const imagesOf = (version: Version | undefined): string[] =>
  version?.services.map(({ image }) => image) ?? [];

const failureOf = ({ folder }: Pick<Version, "folder">, message: string) => ({
  folder,
  at: new Date().toISOString(),
  message,
});
