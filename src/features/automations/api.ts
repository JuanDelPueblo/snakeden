import type { Den } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { type Api, readBody, textField } from "../../core/http.ts";

// Backups are automations too, and a first one can take most of a day.
const timeoutMs = 24 * 60 * 60_000;

export function automationsApi({ state, operations }: Den): Api {
  return {
    "/api/automations/run": {
      async POST(request) {
        const body = await readBody(request);
        const found = state.find("automations", textField(body, "id"));
        if (!found) {
          throw new Problem(
            "This automation doesn't exist anymore. Go back to automations.",
            404,
          );
        }
        const { entry: automation, driver } = found;
        // Its schedule may have started it outside SnakeDen.
        if (automation.running) {
          throw new Problem(
            `${automation.name} is already running. Try again when it's done.`,
            409,
          );
        }
        const operation = operations.start(
          {
            title: `Run ${automation.name}`,
            action: "run",
            target: {
              kind: "automation",
              id: automation.id,
              name: automation.name,
            },
            timeoutMs,
          },
          (progress) => driver.runAutomation(automation.id, progress),
        );
        return Response.json(operation);
      },
    },
  };
}
