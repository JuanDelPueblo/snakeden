import type { Den } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { type Api, readBody, textField } from "../../core/http.ts";

const timeoutMs = 60 * 60_000;

export function configApi({ state, operations }: Den): Api {
  function findSource(body: Record<string, unknown>) {
    const found = state.find("configSources", textField(body, "id"));
    if (!found) {
      throw new Problem("This config doesn't exist anymore.", 404);
    }
    return found;
  }

  return {
    "/api/config/check": {
      async POST(request) {
        const { entry: source, driver } = findSource(await readBody(request));
        await driver.checkConfig(source.id);
        return new Response(null, { status: 204 });
      },
    },

    "/api/config/keep": {
      async POST(request) {
        const { entry: source, driver } = findSource(await readBody(request));
        if (!source.trial || !driver.keepConfig) {
          throw new Problem(
            "No changes are waiting to be kept. Look at the changes again.",
            409,
          );
        }
        await driver.keepConfig(source.id);
        return new Response(null, { status: 204 });
      },
    },

    "/api/config/apply": {
      async POST(request) {
        const body = await readBody(request);
        const { entry: source, driver } = findSource(body);
        const commit = "commit" in body ? textField(body, "commit") : undefined;
        const changes = source.changes.filter((one) => !one.isOnlyShown);
        if (changes.length === 0) {
          throw new Problem(
            `${source.name} has no changes to apply. Check for new ones first.`,
            409,
          );
        }
        // Between the look and the click, a commit can add a change that removes something.
        const seen = new Set(
          (Array.isArray(body.seen) ? body.seen : []).map(
            (change) => `${change?.kind} ${change?.id}`,
          ),
        );
        if (!changes.every(({ id, kind }) => seen.has(`${kind} ${id}`))) {
          throw new Problem(
            "Git has other changes by now. Look at them and apply again.",
            409,
          );
        }
        const operation = operations.start(
          {
            title: `Apply changes from ${source.name}`,
            action: "apply",
            target: { kind: "config", id: source.id, name: source.name },
            timeoutMs,
          },
          (progress) => driver.applyConfig(source.id, commit, progress),
        );
        return Response.json(operation);
      },
    },
  };
}
