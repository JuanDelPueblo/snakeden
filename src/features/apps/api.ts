import type { Den } from "../../core/den.ts";
import {
  alsoInstalled,
  moreChanges,
  type NewVersion,
  Problem,
  type Progress,
} from "../../core/drivers.ts";
import { type Api, eventStream, readBody, textField } from "../../core/http.ts";
import { logError } from "../../core/log.ts";
import type { App, AppAction } from "../../core/types.ts";
import type { Context } from "./install/context.ts";
import {
  refuseBlocked,
  refuseBlockedInGit,
  type Tracked,
  trackUpdate,
} from "./install/update.ts";
import { settingsWords } from "./settings-api.ts";

const minute = 60_000;

const actions: Record<AppAction, { verb: string; timeoutMs: number }> = {
  start: { verb: "Start", timeoutMs: 10 * minute },
  stop: { verb: "Stop", timeoutMs: 10 * minute },
  restart: { verb: "Restart", timeoutMs: 10 * minute },
  // A large image on a slow connection takes a while.
  update: { verb: "Update", timeoutMs: 60 * minute },
};

/** `installs` remembers what an update changes, so that it can be taken back. */
export function appsApi(den: Den, installs?: Context): Api {
  const { state, operations } = den;
  function findApp(id: string) {
    const found = state.find("apps", id);
    if (!found) {
      throw new Problem("This app doesn't exist anymore.", 404);
    }
    return found;
  }

  /**
   * The proposed version that the person agreed to. While an app has one that can be installed, a plain
   * update is refused: whoever asked for it can't have seen which version they would get.
   */
  function findVersion(app: App, seen: unknown) {
    const isReady = app.updates?.some(({ problem }) => problem === undefined);
    if (seen === undefined && !isReady) return undefined;
    const { id, commit } = (seen ?? {}) as { id?: unknown; commit?: unknown };
    const found =
      typeof id === "string" ? state.findUpdate(app, id) : undefined;
    if (!found || found.update.commit !== commit) {
      throw new Problem(
        `The new version of ${app.name} isn't the one you saw. Look at it and update again.`,
        409,
      );
    }
    const { problem, blocked } = found.update;
    if (blocked) refuseBlocked(state, app, found.update.images);
    if (problem) {
      throw new Problem(`${app.name} can't be updated yet. ${problem}`, 409);
    }
    return found;
  }

  return {
    "/api/apps/action": {
      async POST(request) {
        const body = await readBody(request);
        const { entry: app, driver } = findApp(textField(body, "id"));
        state.refuseHeld(app.id);
        // New settings may be just what brings an app back that can't be updated now.
        const waits = app.updates?.some(({ settings }) => settings);
        const action = [
          ...app.actions,
          ...(waits ? (["update"] as const) : []),
        ].find((one) => one === body.action);
        if (action === "stop" && state.isNeeded(app.id)) {
          throw new Problem(
            `${app.name} can't be stopped here, because SnakeDen or other apps need it.`,
            409,
          );
        }
        if (!action) {
          throw new Problem(
            `${app.name} can't do that right now. Check its state and try again.`,
            409,
          );
        }
        const version =
          action === "update" ? findVersion(app, body.update) : undefined;
        if (!app.actions.includes(action) && !version?.update.settings) {
          throw new Problem(`${app.name} can't be updated right now.`, 409);
        }
        const otherChanges = alsoInstalled(app, action);
        if (otherChanges && otherChanges.id !== body.otherChanges) {
          throw moreChanges(app.name);
        }
        // This start makes the app from what Git has, just like an update.
        const installsGit =
          action === "update" || (action === "start" && app.startInstalls);
        if (installsGit) {
          await refuseBlockedInGit(state, app, version?.update.images);
          // Going back or a removal can have begun while Git was asked.
          state.refuseHeld(app.id);
        }
        const tracked =
          installsGit && installs
            ? trackUpdate(installs, app, version?.update, action === "start")
            : undefined;
        const { verb, timeoutMs } = actions[action];
        const operation = operations.start(
          {
            ...(version?.update.settings
              ? settingsWords(app.name)
              : {
                  title: [
                    verb,
                    app.name,
                    version && newVersionOf(version.update),
                  ]
                    .filter(Boolean)
                    .join(" "),
                  action,
                }),
            target: { kind: "app", id: app.id, name: app.name },
            timeoutMs,
          },
          async (progress) => {
            if (!version) await tracked?.before(progress);
            await driver.changeApp(
              app.id,
              action,
              progress,
              version && toInstall(version, progress, tracked),
            );
            await tracked?.worked();
          },
        );
        return Response.json(operation);
      },
    },

    "/api/apps/notes": {
      GET(request) {
        const query = new URL(request.url).searchParams;
        const { entry: app } = findApp(query.get("id") ?? "");
        const update = query.get("update") ?? "";
        const notes = state.findUpdate(app, update)?.driver.updateNotes(update);
        if (notes === undefined) {
          throw new Problem("These release notes aren't there anymore.", 404);
        }
        return Response.json({ notes });
      },
    },

    "/api/apps/logs": {
      GET(request) {
        const query = new URL(request.url).searchParams;
        const { entry: app, driver } = findApp(query.get("id") ?? "");
        const lines = Number(query.get("lines") ?? 200);
        if (!Number.isInteger(lines) || lines < 1 || lines > 5000) {
          throw new Problem("Ask for 1 to 5000 lines.", 400);
        }

        return eventStream(request, (send, close) => {
          const leaving = new AbortController();
          void (async () => {
            try {
              for await (const batch of driver.appLogs(
                app.id,
                lines,
                leaving.signal,
              )) {
                send("lines", JSON.stringify(batch));
              }
              send("end", "{}");
            } catch (error) {
              if (leaving.signal.aborted) return;
              if (!(error instanceof Problem)) {
                logError(`The logs of ${app.name} failed`, error);
              }
              const problem =
                error instanceof Problem
                  ? error.message
                  : `Couldn't load the logs of ${app.name}. The server log has the details.`;
              send("problem", JSON.stringify({ problem }));
            } finally {
              close();
            }
          })();
          return () => leaving.abort();
        });
      },
    },
  };
}

type Found = NonNullable<ReturnType<Den["state"]["findUpdate"]>>;

function newVersionOf({ changes }: Found["update"]): string | undefined {
  const [change, ...others] = changes;
  return change && others.length === 0 ? `to ${change.to}` : undefined;
}

function toInstall(
  { update, driver, undeployed }: Found,
  progress: Progress,
  tracked?: Tracked,
): NewVersion {
  return {
    undeployed,
    files: update.files,
    images: update.images,
    accept: async () => {
      await tracked?.before(progress);
      await driver.acceptUpdate(update, progress);
      tracked?.accepted();
    },
    arrived: () => {
      tracked?.arrived();
      driver.updateArrived(update.id);
    },
    ...(update.settings && {
      settings: {
        contents: update.contents ?? {},
        findIn: (commit) => driver.findSettings(update.id, commit),
      },
    }),
  };
}
