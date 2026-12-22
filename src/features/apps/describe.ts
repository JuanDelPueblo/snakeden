import type {
  App,
  AppAction,
  AppService,
  AppUndo,
  AppUpdate,
} from "@/core/types.ts";
import { joinNames, type Part, partsOf } from "@/web/apps.ts";
import { formatDay, formatTime } from "@/web/format.ts";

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

/** Whether an update could bring nothing but versions from which someone went back. */
export const hasOnlyBlocked = ({
  updateAvailable,
  updates = [],
  blocked = [],
  otherChanges,
}: App): boolean =>
  !updateAvailable &&
  !otherChanges &&
  updates.length + blocked.length > 0 &&
  updates.every((update) => update.blocked);

/** Next to the name of an app: whether an update is there, and whether it can be made. */
export function updateLabel(app: App): string {
  const next = nextUpdate(app);
  if (next?.settings) return "New settings not in use";
  if (next?.accepted) return "Update unfinished";
  return app.updateAvailable ? "Update ready" : "Update on hold";
}

/** What someone agrees to with an update, for the question before it. */
export function aboutUpdate(
  app: App,
  update: AppUpdate | undefined,
): string | undefined {
  const about = update ? describeUpdate(update) : describeHeld(app);
  const others = app.otherChanges && otherChangesText;
  return [about, others].filter(Boolean).join(" ") || undefined;
}

export const otherChangesText =
  "Git also has other changes for this app. They'll be installed too.";

function describeHeld(app: App): string | undefined {
  const held = app.updates?.flatMap(({ changes }) =>
    changes.map(({ to }) => to),
  );
  if (!held) return undefined;
  const names = [...new Set(held)];
  return `This installs the version that Git has now. ${joinNames(names)} ${names.length === 1 ? "stays" : "stay"} on hold.`;
}

function describeUpdate(update: AppUpdate): string | undefined {
  const { changes, major, settings } = update;
  // The title of the question says it all.
  if (settings) return undefined;
  const [change, ...others] = changes;
  const step =
    change &&
    others.every(({ from, to }) => change.from === from && change.to === to)
      ? `From ${change.from} to ${change.to}.`
      : `${changes.map(({ service, to }) => `${service} to ${to}`).join(", ")}.`;
  return major
    ? `${step} This is a major version, so it can change how the app works.`
    : step;
}

/** For example "14:05 today" or "14:05 on Sunday 20 December". */
export function formatMoment(at: string, now: number): string {
  const day = formatDay(Date.parse(at), now);
  return `${formatTime(at)} ${/^(Today|Yesterday)$/.test(day) ? day.toLowerCase() : `on ${day}`}`;
}

/** What going back to the version before does to the data. `subject` is "Its" or "The app's". */
export function aboutUndo(
  { restoresData, at, leaves = [] }: AppUndo,
  subject: string,
  now: number,
): string {
  if (!restoresData) return `${subject} data stays as it is.`;
  const others =
    leaves.length > 0 && `The files in ${joinNames(leaves)} stay as they are.`;
  return [
    `${subject} data also goes back to ${formatMoment(at, now)}. What was added since is lost.`,
    others,
  ]
    .filter(Boolean)
    .join(" ");
}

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
