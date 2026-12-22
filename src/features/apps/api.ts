import type { Den } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { type Api, eventStream, readBody, textField } from "../../core/http.ts";
import { logError } from "../../core/log.ts";
import type { AppAction } from "../../core/types.ts";

const minute = 60_000;

const actions: Record<AppAction, { verb: string; timeoutMs: number }> = {
  start: { verb: "Start", timeoutMs: 10 * minute },
  stop: { verb: "Stop", timeoutMs: 10 * minute },
  restart: { verb: "Restart", timeoutMs: 10 * minute },
  // A large image on a slow connection takes a while.
  update: { verb: "Update", timeoutMs: 60 * minute },
};

export function appsApi({ state, operations }: Den): Api {
  function findApp(id: string) {
    const found = state.find("apps", id);
    if (!found) {
      throw new Problem(
        "This app doesn't exist anymore. Go back to apps.",
        404,
      );
    }
    return found;
  }

  return {
    "/api/apps/action": {
      async POST(request) {
        const body = await readBody(request);
        const { entry: app, driver } = findApp(textField(body, "id"));
        const action = app.actions.find((one) => one === body.action);
        if (!action) {
          throw new Problem(
            `${app.name} can't do that right now. Check its state and try again.`,
            409,
          );
        }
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
                  : `Couldn't read the logs of ${app.name}. The server log has the details.`;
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
