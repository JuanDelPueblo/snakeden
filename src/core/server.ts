import type { Server } from "bun";
import { databaseProblem } from "./database.ts";
import type { Den } from "./den.ts";
import { Problem } from "./drivers.ts";
import {
  type Api,
  type Handler,
  eventStream,
  problemResponse,
  readBody,
  textField,
} from "./http.ts";
import { logError } from "./log.ts";
import { clientOf, LoginLimit } from "./login-limit.ts";
import { type Session, Sessions } from "./session.ts";
import type { Settings } from "./settings.ts";
import { type appFromSource, securityHeaders } from "./web-files.ts";

const publicPaths = new Set(["/api/health", "/api/session", "/api/login"]);
const day = 24 * 60 * 60 * 1000;

/** The routes of the web app itself. */
export type App = Awaited<ReturnType<typeof appFromSource>>;

/**
 * What machines reach without a login. They prove who they are by themselves, so nothing here may trust a
 * request only because it arrived.
 */
export type MachineDoor = {
  routes: Record<`/helper/${string}`, Handler>;
  websocket: Bun.WebSocketHandler<undefined>;
};

export function serveDen(
  den: Den,
  settings: Settings,
  features: Api[],
  app: App,
  door?: MachineDoor,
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
      POST: () =>
        Response.json(
          { loggedIn: false },
          { headers: { "Set-Cookie": sessions.clear() } },
        ),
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
    // The host in it comes from the client, and can make it unreadable.
    const pathname = URL.parse(request.url)?.pathname;
    if (pathname === undefined) {
      return problemResponse("The request isn't valid. Reload the page.", 400);
    }
    const method = request.method as "GET" | "POST";
    // Browsers send no origin with a plain GET, but they say where it came from. A page of another
    // app on the domain can't read the answer, yet each stream that it opens would cost work.
    const site = request.headers.get("sec-fetch-site") ?? "none";
    const isRead = request.method === "GET" || request.method === "HEAD";
    if (
      !["same-origin", "none"].includes(site) ||
      (!isRead && request.headers.get("origin") !== settings.url.origin)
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
    // Enough for a long Compose file.
    maxRequestBodySize: 1024 * 1024,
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
              databaseProblem(error) ??
                "Something unexpected went wrong. The server log has the details.",
              500,
            );
          }
        }
        response.headers.set("Cache-Control", "no-store");
        for (const [name, value] of Object.entries(securityHeaders)) {
          response.headers.set(name, value);
        }
        return response;
      },
      ...door?.routes,
      ...app,
    },
    websocket: door?.websocket ?? { message: (socket) => socket.close() },
  });
}
