import {
  type AppFiles,
  type FoundVersion,
  type DriverUpdate,
  gitFile,
  type Undeployed,
} from "../../core/drivers.ts";
import type {
  App,
  AppAction,
  Automation,
  ConfigChange,
  ConfigSource,
  RunState,
} from "../../core/types.ts";
import type {
  AppsState,
  Job,
  OwnState,
  ReportedApp,
} from "../../agent/protocol.ts";
import { isImageOf, readImage } from "../../config/image.ts";
import {
  isDateTag,
  isLocalImage,
  isRecipe,
  isRecipeTag,
  newestTag,
} from "../../config/source.ts";
import { isTag } from "../../config/newer-tags.ts";
import { isDigest, placeOf } from "../../core/registry.ts";
import { mistakesOf, mistakesOfMachine, notesOf } from "./git-alerts.ts";
import { ownChanges } from "./own.ts";
import { describeSchedule } from "../../config/schedule-words.ts";

export type Place = {
  machine: { id: string; name: string };
  /** The config repo, as "owner/name" on GitHub. Without it, nobody can say where a file is. */
  repo?: string;
  /** Whether the den itself runs on this machine. */
  hasDen: boolean;
};

export const sourceIdOf = ({ machine }: Place) => `agent:${machine.id}`;
export const appIdOf = ({ machine }: Place, app: { id: string }) =>
  `${machine.id}/${app.id}`;

/** The name of a file of an app in Git, as other drivers write it. */
export const fileOf = (
  { machine, repo }: Place,
  app: { id: string },
  path: string,
) => gitFile(repo ?? "", "main", `${machine.id}/${app.id}/${path}`);

/** Translates what the agent says about its apps into what the den shows. */
export function describeApps(
  place: Place,
  state: AppsState,
  jobs: Job[],
  own?: OwnState,
): Pick<DriverUpdate, "apps" | "appFiles" | "automations" | "configSources"> {
  const { apps } = state;
  return {
    apps: apps.map((app) => describeApp(place, app, state)),
    appFiles: place.repo
      ? apps.flatMap((app) => describeFiles(place, app) ?? [])
      : [],
    automations: apps.flatMap((app) => automationsOf(place, app, state, jobs)),
    configSources: place.repo ? [configSourceOf(place, state, own)] : [],
  };
}

const serviceStates: Record<
  ReportedApp["services"][number]["state"],
  RunState
> = {
  running: "running",
  starting: "starting",
  stopped: "stopped",
  unhealthy: "unhealthy",
  failed: "unhealthy",
  done: "stopped",
};

function describeApp(place: Place, app: ReportedApp, state: AppsState): App {
  const { automations } = state;
  const mistakes = mistakesOf(place, app, state);
  const { about, deployed, changes, data, snapshots, services } = app;
  // Automations have a page of their own, and what has done its work isn't meant to run.
  const lasting = services.filter(
    ({ role, state }) =>
      role === "service" || (role === "once" && state !== "done"),
  );
  const isInstalled = deployed !== undefined;
  const canInstall = changes !== undefined && changes.problems.length === 0;
  const mustRun = mustKeepRunning(place, app);
  return {
    id: appIdOf(place, app),
    machineId: place.machine.id,
    name: about.name,
    ...(about.description && { description: about.description }),
    ...(about.icon && { icon: about.icon }),
    ...(about.group && { group: about.group }),
    links: about.links,
    state: app.state === "missing" ? "stopped" : app.state,
    services: lasting.map(({ name, image, state }) => ({
      ...{ name, image },
      state: serviceStates[state],
    })),
    // Whoever has changed only settings looks at them under Config first.
    updateAvailable:
      isInstalled &&
      canInstall &&
      !changes.failedBefore &&
      changes.images.length > 0,
    ...(!isInstalled && canInstall && { startInstalls: true }),
    ...(!isInstalled &&
      !canInstall && {
        installProblem:
          changes?.problems.join(" ") ??
          "Git doesn't say how to install this app.",
      }),
    ...(mistakes.length > 0 && { mistakesInGit: mistakes }),
    ...(app.busy && { isBusy: true }),
    actions: isInstalled
      ? actionsFor(app.state, mustRun)
      : canInstall
        ? ["start"]
        : [],
    ...(data && { dataBytes: data.bytes }),
    ...(about.updates === "auto" && { updatesItself: true }),
    ...(app.newerProblem && { versionsProblem: app.newerProblem }),
    ...(deployed && { installed: deployed.folder }),
    ...(snapshots.length > 0 && {
      earlier: snapshots.map(({ id, at, before, images }) => ({
        ...{ id, at, images },
        before: before === "deploy" ? "update" : before,
      })),
    }),
    ...(isInstalled && !mustRun && { canRemove: true }),
    ...(isInstalled && automations && { automations }),
  };
}

function actionsFor(
  state: ReportedApp["state"],
  mustRun: boolean,
): AppAction[] {
  if (state === "unknown") return [];
  if (state === "stopped") return ["start", "update"];
  return [
    ...(state === "partial" ? (["start"] as const) : []),
    ...(mustRun ? [] : (["stop"] as const)),
    ...(["restart", "update"] as const),
  ];
}

/** SnakeDen never offers to stop what it depends on: itself, and what leads people to it. */
export function mustKeepRunning(place: Place, app: ReportedApp): boolean {
  return (
    place.hasDen &&
    (isDen(app) ||
      app.services.some(({ image }) => isImageOf(image, "traefik")))
  );
}

export const isDen = ({ services }: ReportedApp) =>
  services.some(({ image }) => isImageOf(image, "snakeden"));

/** Undefined for an app that Git doesn't have, because nobody can change its files. */
function describeFiles(place: Place, app: ReportedApp): AppFiles | undefined {
  const { files = [], deployed, services } = app;
  if (files.length === 0) return undefined;
  const undeployed = undeployedOf(place, app);
  // Nobody can write a version into a file that Git doesn't have anymore.
  const found = app.goneFromGit
    ? []
    : [...builtOf(place, app), ...newerOf(place, app)];
  // What a machine says ends up in Git, so nothing but another version of the same image gets there.
  const renewed = (app.renewed ?? []).filter(({ before, image }) => {
    const { name, tag = "" } = readImage(image);
    return (
      isLocalImage(name) &&
      name === readImage(before).name &&
      isRecipeTag(tag) &&
      image === `${name}:${tag}`
    );
  });
  return {
    appId: appIdOf(place, app),
    files: files.map(({ path }) => fileOf(place, app, path)),
    ...(undeployed && { undeployed }),
    ...(found.length > 0 && { found }),
    ...(renewed.length > 0 && {
      renewed: { file: fileOf(place, app, "compose.yaml"), images: renewed },
    }),
    ...(deployed && {
      runs: deployed.commit,
      images: Object.fromEntries(
        services.map(({ name, image }) => [name, image]),
      ),
    }),
  };
}

/** The newest versions that were built and that Git doesn't name yet. */
function builtOf(place: Place, app: ReportedApp): FoundVersion[] {
  const { about, built = [] } = app;
  const inGit = imagesInGit(app);
  return built.flatMap(
    ({ image: name, tag, commit, isOld }): FoundVersion[] => {
      if (isOld) return [];
      const image = `${name}:${tag}`;
      const images = [...inGit].flatMap(([service, before]) =>
        readImage(before).name === name && before !== image
          ? [{ service, before, image }]
          : [],
      );
      const { builds } =
        about.jobs.find((one) => one.builds?.image === name) ?? {};
      if (images.length === 0 || !builds) return [];
      const file = fileOf(place, app, "compose.yaml");
      if (isRecipe(builds)) {
        if (!isRecipeTag(tag)) return [];
        const folder = `${place.machine.id}/${app.id}/${builds.folder}`;
        // Many versions come from the same files, so `commit` would tell nobody which one this is.
        return [
          {
            ...{ app: app.id, file, images, major: false },
            url: `https://github.com/${place.repo}/tree/main/${folder}`,
          },
        ];
      }
      const isTag = builds.ref === newestTag;
      const first = (text: string) =>
        /\d+/.exec(readImage(text).tag ?? "")?.[0];
      return [
        {
          ...{ app: app.id, file, commit, images },
          url: pageOf(builds, isTag ? { tag } : { commit }),
          major:
            isTag &&
            !isDateTag(tag) &&
            first(images[0]!.before) !== first(image),
        },
      ];
    },
  );
}

/** The image of each service as Git has it now, which can be more than what is installed. */
function imagesInGit({ services, changes }: ReportedApp): Map<string, string> {
  const images = new Map(services.map(({ name, image }) => [name, image]));
  for (const { service, to } of changes?.images ?? []) {
    if (to) images.set(service, to);
    else images.delete(service);
  }
  return images;
}

/**
 * What the registries have for an app. All of it is one version, because images of one app often belong
 * together. Those that a person has to decide about are others, so that nobody has to take them for the rest.
 */
function newerOf(place: Place, app: ReportedApp): FoundVersion[] {
  const { newer = [] } = app;
  const inGit = [...imagesInGit(app)];
  return ([undefined, "unsure", "major"] as const).flatMap((kind) => {
    const images = newer.flatMap(({ image, to, step, source, names }) =>
      step === kind && isVersionOf(image, to)
        ? inGit
            .filter(([, before]) => before === image)
            .map(([service, before]) => ({
              ...{ service, before, image: to },
              ...(source && { source }),
              ...(names && isTag(names.from) && isTag(names.to) && { names }),
            }))
        : [],
    );
    const [first] = images;
    if (!first) return [];
    const offered = newer.filter(
      (one) =>
        one.step === kind && images.some(({ image }) => image === one.to),
    );
    const highest = new Set(
      offered.flatMap(({ highest: one }) => (isTag(one) ? one : [])),
    );
    const why = new Set(
      offered.flatMap(({ to, why }) => {
        const own = images.filter(({ image }) => image === to);
        const services = own.map(({ service }) => service).join(", ");
        if (!why) return [];
        return own.length === images.length ? [why] : [`${services}: ${why}`];
      }),
    );
    return [
      {
        ...{ app: app.id, file: fileOf(place, app, "compose.yaml") },
        ...{ url: pageOfImage(first), major: kind === "major", images },
        ...(kind === "unsure" && { unsure: true as const }),
        ...(why.size > 0 && { why: [...why] }),
        ...(highest.size > 0 && { highest: [...highest] }),
      },
    ];
  });
}

/** What a machine says ends up in Git, so nothing but another version of the same image gets there. */
function isVersionOf(image: string, to: string): boolean {
  const { name, tag, digest } = readImage(to);
  return (
    name === readImage(image).name &&
    isTag(tag) &&
    (digest === undefined || isDigest(digest)) &&
    // Nothing else is in it.
    to === `${name}:${tag}${digest === undefined ? "" : `@${digest}`}`
  );
}

/** Where a person finds out more about an image. */
function pageOfImage({ image, source }: { image: string; source?: string }) {
  if (source) return source;
  const { host, path } = placeOf(readImage(image).name);
  if (host !== placeOf("x").host) return `https://${host}/${path}`;
  const [, official] = /^library\/(.*)$/.exec(path) ?? [];
  return official
    ? `https://hub.docker.com/_/${official}`
    : `https://hub.docker.com/r/${path}`;
}

/** Only for GitHub, nobody has to guess where a version is. */
function pageOf(
  { repo }: { repo: string },
  { tag, commit }: { tag?: string; commit?: string },
): string {
  if (!repo.startsWith("https://github.com/")) return repo;
  const project = repo.replace(/\.git$/, "");
  return tag ? `${project}/releases/tag/${tag}` : `${project}/commit/${commit}`;
}

function undeployedOf(place: Place, app: ReportedApp): Undeployed | undefined {
  const { changes, files = [] } = app;
  if (!changes) return undefined;
  const idOf = (path: string) =>
    files.find((file) => file.path === path)?.id ?? "";
  return {
    id: changes.id,
    files: changes.files.map(({ path, diff }) => {
      const full = `${place.machine.id}/${app.id}/${path}`;
      return {
        path: full,
        url: `https://github.com/${place.repo}/blob/main/${full}`,
        ...(diff !== undefined && { diff }),
      };
    }),
    contents: Object.fromEntries(
      changes.files.map(({ path }) => [fileOf(place, app, path), idOf(path)]),
    ),
    ...(changesOnlyVersions(changes) && {
      images: Object.fromEntries(
        changes.images.map(({ service, to = "" }) => [service, to]),
      ),
    }),
  };
}

/** A line of a diff that only says which image a service uses. */
export const imageLine = /^[+-]\s*image:\s/;

function changesOnlyVersions({
  files,
  images,
}: NonNullable<ReportedApp["changes"]>): boolean {
  return (
    images.length > 0 &&
    images.every(({ from, to }) => from && to) &&
    files.every(({ path, kind, diff }) => {
      if (path !== "compose.yaml" || kind !== "changed") return false;
      const lines = diff?.split("\n").filter((line) => /^[+-]/.test(line));
      return lines?.every((line) => imageLine.test(line)) ?? false;
    })
  );
}

function automationsOf(
  place: Place,
  { id, about, deployed, history, ...app }: ReportedApp,
  { nextRuns }: AppsState,
  jobs: Job[],
): Automation[] {
  const { building } = app;
  const known = deployed ? about.jobs : [];
  // The version that is installed may not have the build yet, or there is none.
  const isNew =
    building && !known.some(({ service }) => service === building.service);
  const all: ReportedApp["about"]["jobs"] = isNew
    ? [...known, building]
    : known;
  return all.map((job) => {
    const { name, service, schedule, source, builds, isOff } = job;
    const isOwn = (one: { app?: string; job?: string }) =>
      one.app === id && one.job === service;
    const last = history.find((one) => one.action === "job" && isOwn(one));
    const nextRunAt = nextRuns.find(isOwn)?.at;
    const since = app.jobsSince?.find((one) => one.job === service)?.at;
    const newest = app.built?.find(({ image }) => image === builds?.image)?.tag;
    const problem = app.jobProblems?.find((one) => one.job === service)?.text;
    return {
      id: `${place.machine.id}/${id}/${service}`,
      ...{ name: `${name} in ${about.name}`, shortName: name },
      ...{ appId: appIdOf(place, { id }), canStop: true, hasLog: true },
      ...(source && { waitsFor: source }),
      ...((builds || building?.service === service) && {
        builds: {
          ...(newest && { newest }),
          ...(builds && isRecipe(builds) && { folder: builds.folder }),
        },
      }),
      ...(since && { since }),
      ...(isOff && { isOff }),
      // Nobody looks there while it's off.
      ...(problem && !isOff && { problem }),
      running:
        building?.service === service ||
        jobs.some(
          (one) =>
            one.status === "running" && one.kind === "run-job" && isOwn(one),
        ),
      ...(schedule && { schedule: describeSchedule(schedule) }),
      ...(nextRunAt && { nextRunAt }),
      ...(last && {
        lastRun: {
          ...{ at: last.endedAt, startedAt: last.startedAt },
          succeeded: last.succeeded,
          ...(last.stopped
            ? { stopped: true }
            : !last.succeeded && { problem: last.message }),
        },
      }),
    };
  });
}

function configSourceOf(
  place: Place,
  state: AppsState,
  own: OwnState | undefined,
): ConfigSource {
  const { commit, checkedAt, problem, apps } = state;
  const ofMachine = mistakesOfMachine(place, state).map(
    ({ path, line, text }) =>
      `${path}${line === undefined ? "" : `, line ${line}`}: ${text}`,
  );
  const open = [
    ...ofMachine,
    // The machine says only the first one, and without its file.
    ...(own?.problem && ofMachine.length === 0 ? [own.problem] : []),
    ...(own?.look?.problems ?? []),
    ...notesOf(place, state),
  ];
  return {
    id: sourceIdOf(place),
    name: `Git for ${place.machine.name}`,
    ...(commit && { commit }),
    ...(checkedAt && { checkedAt }),
    ...(problem && { problem }),
    changes: [
      ...(own ? ownChanges(own) : []),
      ...apps.flatMap((app) => changeOf(place, app) ?? []),
    ],
    ...(open.length > 0 && { open }),
    ...(own?.trial && { trial: own.trial }),
  };
}

export function changeOf(
  { machine }: Place,
  { id: app, about, deployed, changes, goneFromGit }: ReportedApp,
): (ConfigChange & { kind: "add" | "change" | "remove" }) | undefined {
  const title = `${about.name} on ${machine.name}`;
  if (goneFromGit && deployed) {
    return { id: `${app} ${deployed.folder}`, kind: "remove", title };
  }
  if (!changes) return undefined;
  const { id, files, problems, failedBefore } = changes;
  const diff = files
    .map(({ path, diff }) =>
      diff === undefined
        ? `--- ${path}\n+++ ${path}`
        : `--- ${path}\n+++ ${path}\n${diff}`,
    )
    .join("\n");
  const problem =
    problems.join(" ") ||
    (failedBefore && `Went wrong before: ${failedBefore.message}`);
  return {
    ...{ id, kind: deployed ? "change" : "add", title },
    ...(diff && { diff }),
    ...(problem && { problem }),
  };
}
