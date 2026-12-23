import type { Den } from "../../core/den.ts";
import { type NewVersion, Problem, type Progress } from "../../core/drivers.ts";
import type { App, Operation } from "../../core/types.ts";
import { resumeInstall } from "./install/install.ts";
import { takeOutOfGit } from "./remove-app.ts";
import { settingsWords } from "./settings-api.ts";

const minute = 60_000;
/** A large image on a slow connection takes a while. */
export const updateTimeoutMs = 60 * minute;

export type FoundVersion = NonNullable<ReturnType<Den["state"]["findUpdate"]>>;

/** Accepts a version that was proposed in Git, or goes on with one, and installs it. */
export function startUpdate(
  { state, operations }: Den,
  app: App,
  version: FoundVersion,
  automatic?: true,
  /** Called when nothing can call the update back anymore. */
  onAccept?: () => void,
): Operation {
  const { driver } = state.find("apps", app.id)!;
  const { update } = version;
  return operations.start(
    {
      ...(update.settings
        ? settingsWords(app.name)
        : {
            title: ["Update", app.name, newVersionOf(update)]
              .filter(Boolean)
              .join(" "),
            action: "update",
          }),
      target: { kind: "app", id: app.id, name: app.name },
      timeoutMs: updateTimeoutMs,
      context: { update: update.id },
      automatic,
    },
    (progress) =>
      driver.changeApp(
        app.id,
        "update",
        progress,
        toInstall(app, version, progress, automatic, onAccept),
      ),
  );
}

function newVersionOf({ changes }: FoundVersion["update"]): string | undefined {
  const [change, ...others] = changes;
  return change && others.length === 0 ? `to ${change.to}` : undefined;
}

function toInstall(
  app: App,
  { update, driver, undeployed }: FoundVersion,
  progress: Progress,
  automatic?: true,
  onAccept?: () => void,
): NewVersion {
  return {
    undeployed,
    files: update.files,
    images: update.images,
    accept: () => {
      onAccept?.();
      return driver.acceptUpdate(update, progress);
    },
    ...endingOf(app.name, update.id, driver),
    automatic,
    ...(update.settings && {
      // Whoever has changed them wants to correct them.
      takeBack: undefined,
      settings: {
        contents: update.contents ?? {},
        findIn: (commit) => driver.findSettings(update.id, commit),
      },
    }),
  };
}

const endingOf = (
  name: string,
  id: string,
  driver: FoundVersion["driver"],
): Pick<NewVersion, "arrived" | "takeBack"> => ({
  arrived: () => driver.updateArrived(id),
  takeBack: () =>
    driver.takeBackUpdate(
      id,
      // A name can come from a label, and this has to stay one line.
      `Go back to the last version of ${name} that worked`.replace(/\s+/g, " "),
    ),
});

const isOfApp = ["app", "automation", "config"];
const isOfMachine = ["backup", "vm"];

/** Goes on with the changes that began on the machines under the den before this one. */
export function resumeChanges({ state, operations }: Den): void {
  for (const unfinished of [...operations.listUnfinished()]) {
    const { id, action, target, job, isPart, context } = unfinished;
    if (![...isOfApp, ...isOfMachine].includes(target.kind)) continue;
    const [machine, name = ""] = target.id.replace(/^agent:/, "").split("/");
    // A VM or a place for backups can be called the same as an app.
    const appId = `${machine}/${isOfApp.includes(target.kind) ? name : ""}`;
    const updates = state.updatesDriver();
    const { update } = context;
    const version =
      update && updates ? endingOf(target.name, update, updates) : undefined;
    const owner = state.appsDrivers().find((driver) => driver.isFor?.(appId));
    if (!owner?.resumeChange) continue;
    if (action === "install") {
      operations.resume(
        id,
        (progress) => resumeInstall(unfinished, owner, updates, progress),
        updateTimeoutMs,
      );
      continue;
    }
    const ending =
      // Whoever has changed them wants to correct them.
      action === "settings" || action.endsWith("-automation")
        ? { ...version, takeBack: undefined }
        : version;
    operations.resume(
      id,
      async (progress) => {
        await owner.resumeChange!(
          appId,
          job,
          target.kind === "vm" ? withoutName(target.name, progress) : progress,
          ending as Pick<NewVersion, "arrived" | "takeBack"> | undefined,
        );
        if (context.fromGit && updates) {
          await takeOutOfGit(target, owner, updates, progress);
        }
        if (!isPart) return;
        throw new Problem(
          "SnakeDen restarted in the middle of this. Look at the changes that are left, and apply them again.",
        );
      },
      updateTimeoutMs,
    );
  }
}

/** The page of a VM names it already. */
const withoutName = (name: string, progress: Progress): Progress => ({
  ...progress,
  step: (title, options) =>
    progress.step(title.replace(` ${name}`, ""), options),
});
