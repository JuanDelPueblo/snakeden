import { existsSync } from "node:fs";
import { join } from "node:path";
import { Glob, type HTMLBundle, type Server } from "bun";
import type { Den } from "./den.ts";
import { Problem } from "./drivers.ts";
import {
  type Api,
  eventStream,
  problemResponse,
  readBody,
  textField,
} from "./http.ts";
import { logError } from "./log.ts";
import { clientOf, LoginLimit } from "./login-limit.ts";
import { type Session, Sessions } from "./session.ts";
import type { Settings } from "./settings.ts";

const publicPaths = new Set(["/api/health", "/api/session", "/api/login"]);
const day = 24 * 60 * 60 * 1000;

export function serveDen(
  den: Den,
  settings: Settings,
  features: Api[],
  web: { page: HTMLBundle; publicFolder: string },
): Server<undefined> {
  const sessions = new Sessions(settings);
  const limit = new LoginLimit();
  const loggedIn = new WeakMap<Request, Session>();

  const core: Api = {
    "/api/health": { GET: () => Response.json({ ok: true }) },
    "/api/session": {
      GET: (request) => Response.json({ loggedIn: loggedIn.has(request) }),
    },
    "/api/login": {
      async POST(request, server) {
        const client = clientOf(
          server.requestIP(request)?.address,
          request.headers.get("x-forwarded-for"),
        );
        const password = textField(await readBody(request), "password");
        const wait = Math.ceil(limit.waitMs(client) / 1000);
        if (wait > 0) {
          return problemResponse(
            `Too many wrong passwords. Try again in ${wait} ${wait === 1 ? "second" : "seconds"}.`,
            429,
            { "Retry-After": String(wait) },
          );
        }
        if (!sessions.passwordIsRight(password)) {
          limit.failed(client);
          throw new Problem("That password isn't right. Try again.", 401);
        }
        limit.succeeded(client);
        return Response.json(
          { loggedIn: true },
          { headers: { "Set-Cookie": sessions.create() } },
        );
      },
    },
    "/api/logout": {
      POST() {
        const headers = new Headers();
        for (const cookie of sessions.clear()) {
          headers.append("Set-Cookie", cookie);
        }
        return Response.json({ loggedIn: false }, { headers });
      },
    },
    "/api/events": {
      GET: (request) =>
        eventStream(request, (send, close) => {
          const stop = den.state.subscribe((json) => send("state", json));
          // The browser reconnects at once, which checks the session again and renews it.
          const timer = setTimeout(
            close,
            Math.min(day, loggedIn.get(request)!.expiresAt - Date.now()),
          );
          return () => {
            clearTimeout(timer);
            stop();
          };
        }),
    },
  };
  const apis: Api = Object.assign({}, core, ...features);

  async function answer(
    request: Request,
    server: Server<undefined>,
  ): Promise<Response> {
    const { pathname } = new URL(request.url);
    const method = request.method as "GET" | "POST";
    if (
      request.method !== "GET" &&
      request.method !== "HEAD" &&
      request.headers.get("origin") !== settings.url.origin
    ) {
      return problemResponse(
        `This request came from another address. Open ${settings.url.origin} and try again.`,
        403,
      );
    }

    const session = sessions.read(request);
    if (session) loggedIn.set(request, session);
    else if (!publicPaths.has(pathname)) {
      return problemResponse("Log in to continue.", 401);
    }

    const handler = Object.hasOwn(apis, pathname)
      ? apis[pathname as keyof Api]?.[method]
      : undefined;
    if (!handler) {
      return problemResponse("There is nothing at this address.", 404);
    }
    const response = await handler(request, server);
    if (session?.renewal && !response.headers.has("set-cookie")) {
      response.headers.append("Set-Cookie", session.renewal);
    }
    return response;
  }

  return Bun.serve({
    port: settings.port,
    // The development server shows source code, so only this computer may read it.
    hostname: settings.development ? "localhost" : "0.0.0.0",
    development: settings.development && { hmr: true, console: true },
    idleTimeout: 120,
    maxRequestBodySize: 64 * 1024,
    routes: {
      "/api/*": async (request, server) => {
        let response: Response;
        try {
          response = await answer(request, server);
        } catch (error) {
          if (error instanceof Problem) {
            response = problemResponse(error.message, error.status);
          } else {
            logError(`${request.method} ${request.url} failed`, error);
            response = problemResponse(
              "Something unexpected went wrong. The server log has the details.",
              500,
            );
          }
        }
        response.headers.set("Cache-Control", "no-store");
        return response;
      },
      ...publicFiles(web.publicFolder),
      "/*": web.page,
    },
  });
}

/** Files that need a fixed address, such as the app's icons, by that address. */
function publicFiles(folder: string): Record<string, Response> {
  if (!existsSync(folder)) return {};
  const names = [...new Glob("**/*").scanSync(folder)];
  return Object.fromEntries(
    names.map((name) => [
      `/${name}`,
      new Response(Bun.file(join(folder, name))),
    ]),
  );
}
