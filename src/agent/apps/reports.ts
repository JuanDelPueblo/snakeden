import { createHash } from "node:crypto";
import { posix } from "node:path";
import { YAML } from "bun";
import { setTimeout as sleep } from "node:timers/promises";
import type { Container } from "../docker/types.ts";
import { composeFile } from "../../config/app.ts";
import { isName } from "../../config/files.ts";
import { readImage } from "../../config/image.ts";
import type { About } from "../../config/plan.ts";
import { isRecipe } from "../../config/source.ts";
import { emptyTree } from "./config-repo.ts";
import { stateOf } from "./health.ts";
import type { NewerImages } from "./newer-images.ts";
import type { PrepareOptions } from "./prepare.ts";
import { toMistakes } from "../mistakes.ts";
import { shorten } from "../store.ts";
import { missingMount, missingWords, readPlan } from "./prepare.ts";
import type { Snapshots } from "./snapshots.ts";
import type { AppState, AppStates, Version } from "./state.ts";
import {
  type AppChanges,
  AppProblem,
  type AppReport,
  type RunState,
  type ServiceReport,
} from "./types.ts";

/** What Git has for this machine at the newest commit. */
type InGit = { commit: string; folders: Map<string, string> };
type Comparison = Omit<AppChanges, "commit" | "failedBefore"> & {
  about: About;
};

/** How long to wait for more to happen, before a report is made of it. */
const gatherMs = 250;
const lookAfterMs = 60_000;

export type ReportsOptions = PrepareOptions & {
  states: AppStates;
  snapshots: Snapshots;
  busy: ReadonlyMap<string, NonNullable<AppReport["busy"]>>;
  isMounted: (path: string) => boolean;
  /** The build that a change of an app waits for. */
  building: (app: string) => AppReport["building"];
  jobProblems: (app: string) => NonNullable<AppReport["jobProblems"]>;
  newerImages: Pick<NewerImages, "ofApp" | "problemOf">;
};

/** Tells how the apps are. It never changes one. */
export class Reports {
  private readonly options: ReportsOptions;
  private inGit?: InGit;
  /** Two folders always differ in the same way, so each pair is only compared once. */
  private readonly comparisons = new Map<string, Comparison>();
  /** The last one of each app. */
  private readonly latest = new Map<string, Comparison>();
  /** By the name of the folder, which always holds the same. */
  private readonly files = new Map<string, string[]>();
  /** Apps whose containers may have changed. "*" stands for all of them. */
  private readonly stale = new Set<string>();
  private woken = Promise.withResolvers<void>();

  constructor(options: ReportsOptions) {
    this.options = options;
  }

  /** Something has changed, for one app or for all. */
  wake(app = "*"): void {
    this.stale.add(app);
    this.woken.resolve();
  }

  async list(): Promise<AppReport[]> {
    return await this.make(await this.containersByApp());
  }

  async watch(
    tell: (apps: AppReport[]) => void,
    signal: AbortSignal,
    lookAfter: (reconnected?: boolean) => void,
  ): Promise<void> {
    const stopped = new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    void this.listen(signal, () => lookAfter(true));
    const clock = setInterval(() => {
      lookAfter();
      // A line to Docker can be silent for another reason than that nothing happens.
      this.wake();
    }, lookAfterMs);
    lookAfter();
    let told = "";
    let containers: Map<string, Container[]> | undefined;
    this.wake();
    try {
      while (!signal.aborted) {
        await Promise.race([this.woken.promise, stopped]);
        await Promise.race([sleep(gatherMs), stopped]);
        if (signal.aborted) return;
        this.woken = Promise.withResolvers();
        const stale = [...this.stale];
        this.stale.clear();
        try {
          if (!containers || stale.includes("*")) {
            containers = await this.containersByApp();
          } else {
            for (const app of stale) {
              const own = await this.options.docker.containers(app);
              containers.set(app, own);
            }
          }
          const apps = await this.make(containers);
          const text = JSON.stringify(apps);
          if (text !== told) tell(apps);
          told = text;
        } catch (error) {
          console.error("Couldn't look at the apps:", error);
          containers = undefined;
        }
      }
    } finally {
      clearInterval(clock);
    }
  }

  private async listen(
    signal: AbortSignal,
    reconnected: () => void,
  ): Promise<void> {
    let retrying = false;
    while (!signal.aborted) {
      try {
        await this.options.docker.events((app) => {
          // Docker sends the first notification once the new event stream is open.
          if (retrying && app === undefined) {
            retrying = false;
            reconnected();
          }
          this.wake(app);
        }, signal);
      } catch {
        // Docker restarts, or isn't there yet.
      }
      if (signal.aborted) return;
      retrying = true;
      this.wake();
      await sleep(1_000);
    }
  }

  async isInGit(app: string): Promise<boolean> {
    return (await this.readGit())?.folders.has(app) ?? false;
  }

  /** Undefined when Docker doesn't answer. */
  private async containersByApp(): Promise<
    Map<string, Container[]> | undefined
  > {
    try {
      const all = await this.options.docker.containers();
      return Map.groupBy(all, ({ project }) => project ?? "");
    } catch {
      return undefined;
    }
  }

  private async readGit(): Promise<InGit | undefined> {
    const { repo, machine } = this.options;
    const commit = await repo.head();
    if (!commit) return undefined;
    if (this.inGit?.commit !== commit) {
      const all = await repo.foldersWith(commit, machine, composeFile);
      const folders = new Map([...all].filter(([app]) => isName(app)));
      this.inGit = { commit, folders };
    }
    return this.inGit;
  }

  private async make(
    containers: Map<string, Container[]> | undefined,
  ): Promise<AppReport[]> {
    const { states } = this.options;
    const git = await this.readGit();
    const names = new Set([...states.names(), ...(git?.folders.keys() ?? [])]);
    const reports: AppReport[] = [];
    for (const app of [...names].sort()) {
      try {
        const own = containers && (containers.get(app) ?? []);
        const report = await this.makeOne(app, states.read(app), own, git);
        if (report) reports.push(report);
      } catch (error) {
        if (!(error instanceof AppProblem)) console.error(`${app}:`, error);
        reports.push({
          ...{ id: app, state: "unknown", services: [], about: aboutOf(app) },
          ...{ files: [], snapshots: [], history: [] },
          problem:
            error instanceof AppProblem
              ? error.message
              : "Something is wrong with this app. The log of the machine has the details.",
        });
      }
    }
    return reports;
  }

  private async makeOne(
    app: string,
    state: AppState,
    containers: Container[] | undefined,
    git: InGit | undefined,
  ): Promise<AppReport | undefined> {
    const { deployed, stopped, change, history, data } = state;
    const jobProblems = this.options.jobProblems(app);
    const inGit = git?.folders.get(app);
    const { standIns } = this.options;
    const folder = inGit && (await standIns.folderFor(app, inGit));
    const renewed = inGit ? await standIns.unwritten(app, inGit) : [];
    // It was removed here and in Git.
    if (!deployed && !folder) return undefined;
    const comparison =
      folder && folder !== deployed?.folder
        ? await this.compare(app, deployed, git!.commit, folder)
        : undefined;
    const compared =
      deployed && comparison && isNothing(comparison) ? undefined : comparison;
    const { about: newAbout, ...changes } = compared ?? {};
    const failed = state.failed.find((one) => one.folder === folder);
    const services = deployed ? servicesOf(deployed, containers ?? []) : [];
    const busy = this.options.busy.get(app);
    const building = this.options.building(app);
    const problem = this.problemOf(state, containers);
    return {
      id: app,
      about: deployed?.about ?? newAbout ?? aboutOf(app),
      state: !deployed ? "missing" : containers ? sumUp(services) : "unknown",
      services,
      ...(deployed && {
        deployed: {
          ...{ commit: deployed.commit, folder: deployed.folder },
          at: deployed.at,
        },
      }),
      ...(stopped && deployed && { stopped: true }),
      ...(busy && { busy: { ...busy } }),
      ...(building && { building }),
      ...(problem && !busy && { problem }),
      ...(compared && {
        changes: {
          ...(changes as Omit<Comparison, "about">),
          commit: git!.commit,
          ...(failed && {
            failedBefore: { at: failed.at, message: failed.message },
          }),
        },
      }),
      ...(git && deployed && !folder && { goneFromGit: true }),
      files: await this.filesOf(folder ?? deployed!.folder),
      snapshots: await this.snapshotsOf(app, change?.snapshot, containers),
      ...(data?.bytes !== undefined && {
        data: { bytes: data.bytes, measuredAt: data.measuredAt },
      }),
      history,
      ...(deployed?.builds && {
        built: await this.builtOf(app, state, compared?.images ?? []),
      }),
      ...(deployed && this.newerOf(imagesInGit(deployed, compared?.images))),
      ...(renewed.length > 0 && { renewed }),
      ...(deployed && jobProblems.length > 0 && { jobProblems }),
      ...(deployed && state.jobsSince && { jobsSince: state.jobsSince }),
    };
  }

  private newerOf(images: string[]) {
    const { newerImages } = this.options;
    const newer = newerImages.ofApp(images);
    const [newerProblem] = images.flatMap(
      (image) => newerImages.problemOf(image) ?? [],
    );
    return {
      ...(newer.length > 0 && { newer }),
      ...(newerProblem && { newerProblem }),
    };
  }

  /** The images of all apps that run here, as Git has them now, each one with its app. */
  async images(): Promise<Map<string, string>> {
    const all = (await this.list()).flatMap(
      ({ id, deployed, services, changes }) =>
        deployed
          ? imagesInGit({ services }, changes?.images).map(
              (image) => [image, id] as const,
            )
          : [],
    );
    return new Map(all);
  }

  private async builtOf(
    app: string,
    { deployed, built = [] }: AppState,
    changed: AppChanges["images"],
  ): Promise<NonNullable<AppReport["built"]>> {
    const found: NonNullable<AppReport["built"]> = [];
    for (const build of deployed?.builds ?? []) {
      const { image } = build;
      const newest = built.find((one) => one.image === image);
      if (!newest) continue;
      const { tag, commit, at } = newest;
      // Git can name another one than the app runs.
      const wanted = deployed!.services.map(
        (one) => changed.find(({ service }) => service === one.name) ?? one,
      );
      let isOld = false;
      for (const one of wanted) {
        const reference = "image" in one ? one.image : one.to;
        const now = reference && readImage(reference);
        if (!now || now.name !== image || now.tag === tag) continue;
        const { builds } = this.options;
        isOld ||= await builds.isOlder(app, build, newest, now.tag ?? "");
      }
      found.push({ image, tag, commit, at, ...(isOld && { isOld }) });
    }
    return found;
  }

  private problemOf(
    { deployed, stopped, change, down }: AppState,
    containers: Container[] | undefined,
  ): string | undefined {
    if (change?.stuck) return change.stuck;
    if (!deployed) return undefined;
    if (!containers) return "Docker doesn't answer on this machine.";
    const missing = !stopped && missingMount(deployed, this.options.isMounted);
    return missing ? missingWords(missing) : down?.why;
  }

  private async filesOf(folder: string): Promise<string[]> {
    const known = this.files.get(folder);
    if (known) return known;
    const files = (await this.options.repo.filesIn(folder)).slice(0, 200);
    if (this.files.size > 500) this.files.clear();
    // Without any, this copy of the repo may only not have it yet.
    if (files.length > 0) this.files.set(folder, files);
    return files;
  }

  /** Without those whose images are gone and can't be made again, because nobody can go back to them. */
  private async snapshotsOf(
    app: string,
    unfinished: string | undefined,
    containers: Container[] | undefined,
  ) {
    const { snapshots, docker } = this.options;
    const all = snapshots.list(app);
    const isGone = new Map<string, boolean>();
    const own = all.flatMap(({ version }) =>
      version ? imagesFromFolders(version) : [],
    );
    for (const image of new Set(own)) {
      // Without an answer, nobody knows.
      const isThere = !containers || (await docker.image(image)) !== undefined;
      isGone.set(image, !isThere);
    }
    return all.flatMap(({ id, at, before, version }) =>
      version &&
      id !== unfinished &&
      !imagesFromFolders(version).some((image) => isGone.get(image))
        ? [
            {
              ...{ id, at, before, commit: version.commit },
              images: version.services.map(({ name, image }) => ({
                service: name,
                image,
              })),
            },
          ]
        : [],
    );
  }

  private async compare(
    app: string,
    deployed: Version | undefined,
    commit: string,
    folder: string,
  ): Promise<Comparison> {
    const id = changeIdOf(deployed, folder);
    const { repo, machine } = this.options;
    // The other apps count too, because two can't have the same address.
    const all = await repo.folderAt(commit, machine);
    const key = `${app} ${id} ${all}`;
    const known = this.comparisons.get(key);
    if (known) return known;
    let comparison: Comparison;
    try {
      const plan = await readPlan(this.options, app, commit, folder);
      const compose = await repo.text(folder, composeFile);
      const paths = await this.filesOf(folder);
      const from = deployed?.folder ?? emptyTree;
      const isThere = !deployed || (await repo.has(from));
      comparison = {
        ...{ id, folder, about: plan.about },
        problems: plan.problems.map((one) => shorten(one, 2000)).slice(0, 100),
        mistakes: toMistakes(
          plan.mistakes,
          new Map(paths.map((path) => [`${machine}/${app}/${path}`, ""])),
        ),
        // Without the old folder, for example after the copy of the repo was made anew, there is no diff.
        files: (isThere ? await repo.compare(from, folder) : []).filter(
          ({ path }) => !isOnlyForBuild(path, deployed, compose),
        ),
        images: compareImages(deployed?.services ?? [], imagesIn(compose)),
      };
    } catch (error) {
      // What is wrong in Git must not hide how the app is now.
      const place = { file: `${machine}/${app}`, kind: "folder" as const };
      const nothing = { files: [], images: [] };
      if (!(error instanceof AppProblem)) {
        console.error(`Couldn't check what Git has for ${app}:`, error);
        // What was found before is the best that is known. The next look tries again.
        const before = this.latest.get(app);
        if (before?.folder === folder) return before;
        const text =
          "This app couldn't be checked. The log of the machine has the details.";
        return {
          ...{ id, folder, about: aboutOf(app), ...nothing },
          ...{ problems: [text], mistakes: [{ ...place, text }] },
        };
      }
      const { message: text } = error;
      comparison = {
        ...{ id, folder, about: aboutOf(app), ...nothing },
        ...{ problems: [text], mistakes: [{ ...place, text }] },
      };
    }
    this.latest.set(app, comparison);
    if (this.comparisons.size > 200) this.comparisons.clear();
    this.comparisons.set(key, comparison);
    return comparison;
  }
}

/**
 * Files that an image is built from don't change what is installed. The machine builds another image from
 * them, and that one then comes as a new version.
 */
function isOnlyForBuild(
  path: string,
  deployed: Version | undefined,
  compose = "",
): boolean {
  const isInFolder = (deployed?.builds ?? []).some(
    ({ source }) => isRecipe(source) && path.startsWith(`${source.folder}/`),
  );
  // The app can also mount a file from there, or read its settings in one.
  return isInFolder && !pathsIn(compose).some((one) => isWithin(path, one));
}

const isWithin = (path: string, folder: string) =>
  folder === "." || path === folder || path.startsWith(`${folder}/`);

/** Each text in a Compose file that could be a path in the folder of the app, without the way to it. */
function pathsIn(compose: string): string[] {
  const found: string[] = [];
  const look = (value: unknown): void => {
    if (typeof value === "string") {
      // In front of the colon of a mount.
      const [path] = value.split(":");
      if (!path) return;
      found.push(posix.join(".", path).replace(/(?<=.)\/$/, ""));
    } else if (typeof value === "object" && value !== null) {
      Object.values(value).forEach(look);
    }
  };
  try {
    look(YAML.parse(compose));
  } catch {
    // The checks say what is wrong with it. Until then, any file could count.
    return ["."];
  }
  return found;
}

/** Those that nobody can make again. */
const imagesFromFolders = ({ builds = [], services }: Version): string[] =>
  services
    .map(({ image }) => image)
    .filter((image) =>
      builds.some(
        (one) => isRecipe(one.source) && one.image === readImage(image).name,
      ),
    );

const isNothing = ({ files, images, problems }: Comparison) =>
  files.length + images.length + problems.length === 0;

/** Each one once. Git can name others than the app runs. */
function imagesInGit(
  { services }: { services: { name: string; image: string }[] },
  changed: AppChanges["images"] = [],
): string[] {
  const images = new Map(services.map(({ name, image }) => [name, image]));
  for (const { service, to } of changed) {
    if (to) images.set(service, to);
    else images.delete(service);
  }
  return [...new Set(images.values())];
}

/** Names the difference between what is deployed and a folder in Git. */
export const changeIdOf = (
  deployed: Pick<Version, "folder"> | undefined,
  folder: string,
): string =>
  createHash("sha256")
    .update(`${deployed?.folder ?? ""} ${folder}`)
    .digest("hex")
    .slice(0, 32);

const aboutOf = (app: string): About => ({
  ...{ name: app, links: [], updates: "ask", jobs: [] },
});

/** The image of each service, as the Compose file has it. Empty when it can't be read. */
function imagesIn(compose = ""): Map<string, string> {
  const images = new Map<string, string>();
  try {
    const { services } = YAML.parse(compose) as {
      services: Record<string, { image?: unknown }>;
    };
    for (const [service, { image }] of Object.entries(services)) {
      if (typeof image === "string") images.set(service, image);
    }
  } catch {
    // The checks say what is wrong with it.
  }
  return images;
}

function compareImages(
  before: Version["services"],
  to: Map<string, string>,
): AppChanges["images"] {
  const from = new Map(before.map(({ name, image }) => [name, image]));
  return [...new Set([...from.keys(), ...to.keys()])]
    .filter((service) => from.get(service) !== to.get(service))
    .map((service) => {
      const [old, now] = [from.get(service), to.get(service)];
      return { service, ...(old && { from: old }), ...(now && { to: now }) };
    });
}

function servicesOf(
  { services }: Version,
  containers: Container[],
): ServiceReport[] {
  return services.map((service) => {
    const own = containers.find((one) => one.service === service.name);
    const version = versionOf(service.image, own?.version);
    return {
      ...service,
      ...(version && { version }),
      ...stateOf(service, containers),
    };
  });
}

/** The tag when it is a version, because images often still have the label of the image below them. */
function versionOf(image: string, label: string | undefined) {
  const [name = ""] = image.split("@");
  const tag = name.slice(name.lastIndexOf("/") + 1).split(":")[1];
  return tag && /\d/.test(tag) ? tag : (label ?? tag);
}

function sumUp(services: ServiceReport[]): RunState {
  const states = services
    .filter(({ role, state }) =>
      role === "once"
        ? ["failed", "unhealthy"].includes(state)
        : role !== "job",
    )
    .map(({ state }) => state);
  if (states.every((state) => state === "stopped")) return "stopped";
  if (states.some((state) => state === "stopped" || state === "failed")) {
    return states.some((state) => ["running", "starting"].includes(state))
      ? "partial"
      : "unhealthy";
  }
  if (states.includes("unhealthy")) return "unhealthy";
  return states.includes("starting") ? "starting" : "running";
}
