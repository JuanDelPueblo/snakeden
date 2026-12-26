import { aboutUnsure } from "../../core/change-words.ts";
import type { App, AppAction, AppService, AppUpdate } from "@/core/types.ts";
import { joinNames, type Part, partsOf } from "@/web/apps.ts";

/**
 * What an action does to the parts that people know by other names, for the question before it. A part
 * that is stopped already doesn't stop again.
 */
export function alsoAffected(app: App, action: AppAction): string | undefined {
  const stateOf = (service: string) =>
    app.services.find(({ name }) => name === service)?.state;
  const names = partsOf(app)
    .filter(({ label }) => label !== app.name)
    .filter(
      ({ tile }) => action !== "stop" || stateOf(tile.service) !== "stopped",
    )
    .map(({ label }) => label);
  if (names.length === 0) return undefined;
  const verb = names.length === 1 ? `${action}s` : action;
  return `${joinNames(names)} ${verb} too.`;
}

/** Whether an action takes something away from people who use the app right now. */
export function interrupts(app: App, action: AppAction): boolean {
  return action !== "start" && app.state !== "stopped";
}

/** The proposed version that "Update app" installs, if there is one without a problem. */
export const nextUpdate = (app: App): AppUpdate | undefined =>
  app.updates?.find(({ problem }) => problem === undefined);

/** Next to the name of an app: whether an update is there, and whether it can be made. */
export function updateLabel(app: App): string {
  const next = nextUpdate(app);
  if (next?.settings) return "New settings not in use";
  if (next?.accepted) return "Update unfinished";
  if (next?.failedBefore) return previousFailure(next);
  return app.updateAvailable ? "Update ready" : "Update on hold";
}

function previousFailure(update: AppUpdate) {
  const versions = [...new Set(update.changes.map(({ to }) => to))];
  return versions.length === 1
    ? `Version ${versions[0]} failed last time`
    : "Update failed last time";
}

/** What someone agrees to with an update, for the question before it. */
export function aboutUpdate(
  app: App,
  update: AppUpdate | undefined,
): string | undefined {
  const about = update ? describeUpdate(update) : describeHeld(app);
  const others = app.otherChanges && otherChangesText;
  const retry = update?.failedBefore && `${previousFailure(update)}.`;
  return [retry, about, others].filter(Boolean).join(" ") || undefined;
}

export const otherChangesText =
  "Git also has other changes for this app. They'll be installed too.";

function describeHeld(app: App): string | undefined {
  const held = app.updates?.flatMap(({ changes }) =>
    changes.map(({ to }) => to),
  );
  if (!held) return undefined;
  const names = [...new Set(held)];
  return `Installs the version that Git has now. ${joinNames(names)} ${names.length === 1 ? "stays" : "stay"} on hold.`;
}

function describeUpdate(update: AppUpdate): string | undefined {
  const { changes, major, unsure, why, settings } = update;
  // The title of the question says it all.
  if (settings) return undefined;
  const [change, ...others] = changes;
  const step =
    change &&
    others.every(({ from, to }) => change.from === from && change.to === to)
      ? `From ${change.from} to ${change.to}.`
      : `${changes.map(({ service, to }) => `${service} to ${to}`).join(", ")}.`;
  if (major) {
    return `${step} A major version can change how the app works.`;
  }
  return unsure ? `${step} ${aboutUnsure(why)}` : step;
}

/** For example "35.0.4 is out too." */
export const aboutHighest = (highest: string[]) =>
  `${joinNames(highest)} ${highest.length === 1 ? "is" : "are"} out too. Go through the major versions one by one.`;

/** An app that someone stopped on purpose is fine. */
export function needsAttention({ state }: App): boolean {
  return state === "unhealthy" || state === "partial";
}

/** The part of an image's address that says something to a person: its name and version. */
export function readImage(image: string): { name: string; version?: string } {
  const [address = ""] = image.split("@");
  const last = address.split("/").at(-1) ?? "";
  const [name = "", version] = last.split(":");
  return { name, version: version || undefined };
}

/** One row for each part, then one for each service that isn't a part. */
export function serviceRows(app: App): { service?: AppService; part?: Part }[] {
  const parts = partsOf(app);
  const named = new Set(parts.map(({ tile }) => tile.service));
  return [
    ...parts.map((part) => ({
      part,
      service: app.services.find(({ name }) => name === part.tile.service),
    })),
    ...app.services
      .filter(({ name }) => !named.has(name))
      .map((service) => ({ service })),
  ];
}
