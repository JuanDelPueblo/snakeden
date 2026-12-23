import type { Den } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { type Api, readBody, textField } from "../../core/http.ts";
import type { LogLine } from "../../core/types.ts";

/** The run of now until here, or else the last one. */
export type AutomationLog = { lines: LogLine[] };

// Backups are automations too, and a first one can take most of a day.
const timeoutMs = 24 * 60 * 60_000;

export function automationsApi({ state, operations }: Den): Api {
  function find(id: string) {
    const found = state.find("automations", id);
    if (found) return { automation: found.entry, driver: found.driver };
    throw new Problem("This automation doesn't exist anymore.", 404);
  }

  return {
    "/api/automations/run": {
      async POST(request) {
        const id = textField(await readBody(request), "id");
        const { automation, driver } = find(id);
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

    "/api/automations/stop": {
      async POST(request) {
        const id = textField(await readBody(request), "id");
        const { automation, driver } = find(id);
        if (!automation.canStop || !driver.stopAutomation) {
          throw new Problem(`${automation.name} can't be stopped.`, 409);
        }
        const goesOn = operations.expectStop({ kind: "automation", id }, [
          "run",
        ]);
        try {
          await driver.stopAutomation(id);
        } catch (error) {
          goesOn();
          throw error;
        }
        return new Response(null, { status: 204 });
      },
    },

    "/api/automations/log": {
      async GET(request) {
        const id = new URL(request.url).searchParams.get("id") ?? "";
        const { automation, driver } = find(id);
        if (!automation.hasLog || !driver.automationLog) {
          throw new Problem(`${automation.name} has no log here.`, 404);
        }
        const lines = await driver.automationLog(id);
        return Response.json({ lines } satisfies AutomationLog);
      },
    },
  };
}
