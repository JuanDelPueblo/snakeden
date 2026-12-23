import type { Den } from "../../core/den.ts";
import { alsoInstalled, moreChanges, Problem } from "../../core/drivers.ts";
import { type Api, eventStream, readBody, textField } from "../../core/http.ts";
import { logError } from "../../core/log.ts";
import type { App, AppAction } from "../../core/types.ts";
import { readAppsBehind } from "./access.ts";
import { startRemoval } from "./remove-app.ts";
import { startUpdate, updateTimeoutMs } from "./update-app.ts";

const minute = 60_000;

const actions: Record<AppAction, { verb: string; timeoutMs: number }> = {
  start: { verb: "Start", timeoutMs: 10 * minute },
  stop: { verb: "Stop", timeoutMs: 10 * minute },
  restart: { verb: "Restart", timeoutMs: 10 * minute },
  update: { verb: "Update", timeoutMs: updateTimeoutMs },
};

export function appsApi(den: Den): Api {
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
    const { problem } = found.update;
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
        // New settings may be just what brings an app back that can't be updated now.
        const waits = app.updates?.some(({ settings }) => settings);
        const action = [
          ...app.actions,
          ...(waits ? (["update"] as const) : []),
        ].find((one) => one === body.action);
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
        if (version) return Response.json(startUpdate(den, app, version));
        const { verb, timeoutMs } = actions[action];
        const operation = operations.start(
          {
            title: `${verb} ${app.name}`,
            action,
            target: { kind: "app", id: app.id, name: app.name },
            timeoutMs,
          },
          (progress) => driver.changeApp(app.id, action, progress),
        );
        return Response.json(operation);
      },
    },

    "/api/apps/undo": {
      async POST(request) {
        const body = await readBody(request);
        const { entry: app, driver } = findApp(textField(body, "id"));
        const earlier = textField(body, "earlier");
        const installed = textField(body, "installed");
        if (!driver.undoApp || app.installed !== installed) {
          throw otherVersion(app.name);
        }
        if (!app.earlier?.some(({ id }) => id === earlier)) {
          throw new Problem(
            `${app.name} can't go back that far anymore. Choose another moment.`,
            409,
          );
        }
        const operation = operations.start(
          {
            title: `Take ${app.name} back to an earlier state`,
            action: "undo",
            target: { kind: "app", id: app.id, name: app.name },
            timeoutMs: updateTimeoutMs,
          },
          (progress) => driver.undoApp!(app.id, earlier, installed, progress),
        );
        return Response.json(operation);
      },
    },

    /** The apps that nobody could open anymore without this one. */
    "/api/apps/behind": {
      async GET(request) {
        const id = new URL(request.url).searchParams.get("id") ?? "";
        const { entry: app } = findApp(id);
        const git = state.updatesDriver();
        return Response.json({
          names: git ? await readAppsBehind(app, git) : [],
        });
      },
    },

    "/api/apps/remove": {
      async POST(request) {
        const body = await readBody(request);
        const { entry: app, driver } = findApp(textField(body, "id"));
        const { keepData, fromGit, installed } = body;
        if (typeof keepData !== "boolean" || typeof fromGit !== "boolean") {
          throw new Problem("The request isn't valid. Reload the page.", 400);
        }
        // Otherwise its machines would go on listening to whoever has its key.
        if (state.isHomeDen(app)) {
          throw new Problem(
            "This is the home den. Remove it on the page of its machine.",
            409,
          );
        }
        const isOnMachine = app.installed !== undefined;
        // One that isn't installed can only go out of Git.
        const canGo = isOnMachine
          ? driver.removeApp && app.canRemove
          : fromGit && !app.isBusy;
        const isInGit = state.findFiles(app) !== undefined;
        if (!canGo || (fromGit && !isInGit)) {
          throw new Problem(`${app.name} can't be removed here.`, 409);
        }
        if (app.installed !== installed) throw otherVersion(app.name);
        const git = fromGit ? state.updatesDriver() : undefined;
        return Response.json(startRemoval(den, app, driver, { keepData, git }));
      },
    },

    "/api/apps/check-updates": {
      async POST() {
        const all = await Promise.allSettled(
          state.appsDrivers().map((driver) => driver.findVersions?.()),
        );
        // One machine that doesn't answer doesn't keep the others from looking.
        const failed = all.find(({ status }) => status === "rejected");
        if (failed) throw (failed as PromiseRejectedResult).reason;
        const { apps } = state.read();
        return Response.json({
          count: apps.filter(
            ({ updateAvailable, updates }) =>
              updateAvailable || updates?.some(({ settings }) => !settings),
          ).length,
        });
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
        const service = query.get("service") ?? undefined;
        if (service && !app.services.some(({ name }) => name === service)) {
          throw new Problem(`${app.name} has no part called ${service}.`, 404);
        }

        return eventStream(request, (send, close) => {
          const leaving = new AbortController();
          void (async () => {
            try {
              for await (const batch of driver.appLogs(
                app.id,
                lines,
                leaving.signal,
                service,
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

const otherVersion = (name: string) =>
  new Problem(
    `Another version of ${name} is installed by now. Look at it and try again.`,
    409,
  );
