import { Problem } from "../../../core/drivers.ts";
import {
  type Api,
  type Handler,
  readBody,
  textField,
} from "../../../core/http.ts";
import type { App } from "../../../core/types.ts";
import type { Context } from "./context.ts";
import { continueInstall, startInstall } from "./install.ts";
import { catalogEntries, installForm, makePlan, WrongAnswers } from "./plan.ts";
import {
  continueRemoval,
  describeRemoval,
  forgetLeft,
  startRemoval,
} from "./removal.ts";
import type { InstallRequest } from "./shared.ts";
import { startUndo, stopUndo } from "./undo.ts";

const longestText = 200_000;

export function installApi(context: Context): Api {
  const { den, records } = context;

  /** What the person wants to allow: a proposed version, or exactly what `App.blocked` said. */
  function blockedImages(
    app: App,
    body: Record<string, unknown>,
  ): Record<string, string>[] {
    if (body.blocked === undefined) {
      const found = den.state.findUpdate(app, textField(body, "update"));
      return found?.update.blocked ? [found.update.images] : [];
    }
    return Bun.deepEquals(body.blocked, app.blocked)
      ? den.state
          .blockedInGit(app)
          .map(({ service, image }) => ({ [service]: image }))
      : [];
  }

  return {
    "/api/install/catalog": {
      GET: () => Response.json({ templates: catalogEntries() }),
    },

    "/api/install/site": {
      async GET(request) {
        const machine = queryOf(request).get("machine") ?? "";
        return Response.json(await installForm(den, records, machine));
      },
    },

    "/api/install/plan": {
      POST: withMistakes(async (request) => {
        const wanted = readRequest(await readBody(request));
        const { plan } = await makePlan(den, records, wanted);
        return Response.json(plan);
      }),
    },

    "/api/install/start": {
      POST: withMistakes(async (request) => {
        const body = await readBody(request);
        const seen = textField(body, "plan");
        return Response.json(
          await startInstall(context, readRequest(body), seen),
        );
      }),
    },

    "/api/install/continue": {
      POST: withMistakes(async (request) => {
        const body = await readBody(request);
        const id = textField(body, "id");
        const answers = body.answers === undefined ? {} : readAnswers(body);
        const isRemoval = records.get(id)?.stage === "removing";
        return Response.json(
          isRemoval
            ? await continueRemoval(context, id)
            : await continueInstall(context, id, answers),
        );
      }),
    },

    "/api/apps/removal": {
      async GET(request) {
        const id = queryOf(request).get("id") ?? "";
        return Response.json(await describeRemoval(context, id));
      },
    },

    "/api/apps/remove": {
      async POST(request) {
        const body = await readBody(request);
        if (typeof body.deleteData !== "boolean") throw invalid();
        return Response.json(
          await startRemoval(
            context,
            textField(body, "id"),
            textField(body, "seen"),
            body.deleteData,
          ),
        );
      },
    },

    "/api/apps/undo": {
      async POST(request) {
        const body = await readBody(request);
        return Response.json(
          startUndo(
            context,
            textField(body, "id"),
            textField(body, "undo"),
            optional(body, "otherChanges", "string"),
          ),
        );
      },
    },

    "/api/apps/undo/stop": {
      async POST(request) {
        const body = await readBody(request);
        const text = await stopUndo(
          context,
          textField(body, "id"),
          textField(body, "undo"),
        );
        return Response.json({ text });
      },
    },

    "/api/install/forget": {
      async POST(request) {
        const body = await readBody(request);
        const text = await forgetLeft(context, textField(body, "id"));
        return Response.json({ text });
      },
    },

    "/api/install/first-step-done": {
      async POST(request) {
        const record = records.get(textField(await readBody(request), "id"));
        if (!record) throw new Problem("This app doesn't exist anymore.", 404);
        records.save({ ...record, firstStepIsDone: true });
        return new Response(null, { status: 204 });
      },
    },

    "/api/apps/allow": {
      async POST(request) {
        const body = await readBody(request);
        const app = den.state.find("apps", textField(body, "id"))?.entry;
        if (!app) throw new Problem("This app doesn't exist anymore.", 404);
        const images = blockedImages(app, body);
        if (images.length === 0) {
          throw new Problem(
            `This version of ${app.name} isn't there anymore, or it's allowed already.`,
            409,
          );
        }
        for (const one of images) records.allow(app.id, one);
        return new Response(null, { status: 204 });
      },
    },
  };
}

const queryOf = (request: Request) => new URL(request.url).searchParams;

const withMistakes =
  (handler: (request: Request) => Promise<Response>): Handler =>
  async (request) => {
    try {
      return await handler(request);
    } catch (error) {
      if (!(error instanceof WrongAnswers)) throw error;
      return Response.json({ mistakes: error.mistakes }, { status: 422 });
    }
  };

const invalid = () =>
  new Problem("The request isn't valid. Reload the page.", 400);

type Types = { string: string; number: number };

function optional<T extends keyof Types>(
  body: Record<string, unknown>,
  name: string,
  type: T,
): Types[T] | undefined {
  const value = body[name];
  if (value === undefined) return undefined;
  if (typeof value !== type) throw invalid();
  return value as Types[T];
}

function readAnswers({ answers }: Record<string, unknown>) {
  if (typeof answers !== "object" || !answers || Array.isArray(answers)) {
    throw invalid();
  }
  const entries = Object.entries(answers);
  const isRight = entries.every(
    ([, value]) => typeof value === "string" && value.length <= 1000,
  );
  if (!isRight || entries.length > 100) throw invalid();
  return Object.fromEntries(entries) as Record<string, string>;
}

/** Checks the shape of the request. What the answers say is up to the plan. */
function readRequest(body: Record<string, unknown>): InstallRequest {
  const text = (name: string) => {
    const value = optional(body, name, "string") ?? "";
    if (value.length > 1000) throw invalid();
    return value;
  };
  const { opens } = body as { opens?: Record<string, unknown> | null };
  if (opens !== undefined && (typeof opens !== "object" || !opens)) {
    throw invalid();
  }
  const compose = optional(body, "compose", "string");
  const template = optional(body, "template", "string");
  if ((compose === undefined) === (template === undefined)) throw invalid();
  if (compose !== undefined && compose.length > longestText) {
    throw new Problem("This file is too large to install here.", 413);
  }
  const timeZone = optional(body, "timeZone", "string");
  return {
    machine: textField(body, "machine"),
    name: text("name"),
    template,
    compose,
    answers: readAnswers(body),
    address: text("address").trim(),
    number: optional(body, "number", "number"),
    ...(opens &&
      compose !== undefined && {
        opens: {
          service: textField(opens, "service"),
          port: optional(opens, "port", "number") ?? 0,
        },
      }),
    place: text("place").trim(),
    timeZone,
  };
}
