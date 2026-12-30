import type { Server } from "bun";
import { asker } from "./asker.ts";
import { databaseProblem } from "./database.ts";
import type { Den } from "./den.ts";
import { Problem } from "./drivers.ts";
import {
  accessEnds,
  type Api,
  BrowserLine,
  closeLinesOf,
  logins,
  type Handler,
  eventStream,
  problemResponse,
  readBody,
  sessionEnds,
  textField,
  withCookies,
} from "./http.ts";
import { type CommandKey, isOpenTo, keyIn, type Keys } from "./keys.ts";
import { loginSecret } from "./login-secret.ts";
import { logError } from "./log.ts";
import { clientOf, LoginLimit } from "./login-limit.ts";
import type { Passkeys } from "./passkeys.ts";
import { type Attempt, passkeysApi } from "./passkeys-api.ts";
import { Sessions } from "./session.ts";
import type { Settings } from "./settings.ts";
import { securityHeaders } from "./security-headers.ts";
import type { appFromSource } from "./web-files.ts";

const publicPaths = new Set([
  ...["/api/health", "/api/session", "/api/login"],
  ...["/api/login/passkey/begin", "/api/login/passkey"],
]);
/** What a computer asks before it has a key. A session opens nothing here. */
const keyPaths = new Set([
  ...["/api/keys/ask", "/api/keys/own", "/api/keys/end"],
  // The home den proves by itself who it is.
  ...["/api/home-den/shared", "/api/home-den/alive"],
]);

/** The routes of the web app itself. */
export type App = Awaited<ReturnType<typeof appFromSource>>;

/**
 * What machines reach without a login. They prove who they are by themselves, so nothing here may trust a
 * request only because it arrived.
 */
export type MachineDoor = {
  routes: Record<`/agent/${string}`, Handler>;
  websocket: Bun.WebSocketHandler<undefined>;
};

export function serveDen(
  den: Den,
  settings: Settings,
  features: Api[],
  app: App,
  door?: MachineDoor,
  {
    keys,
    passkeys,
    sessions = new Sessions(settings.url, () => loginSecret(settings)),
    whyClosed = () => undefined,
    webVersion,
  }: {
    /** For the command line. Without them, only browsers get in. */
    keys?: Keys;
    passkeys?: Passkeys;
    sessions?: Sessions;
    /** Says why this den doesn't do something, for whoever is logged in. */
    whyClosed?: (method: string, path: string) => string | undefined;
    /** Of the web app that this den serves, which a page compares with its own. */
    webVersion?: string;
  } = {},
): Server<undefined> {
  const limit = new LoginLimit();

  const attempt: Attempt = (request, server, work) => {
    if (!sessions.isReady) {
      throw new Problem(
        "This home den hasn't heard from the main den yet. Try again when the main den answers.",
        503,
      );
    }
    const client = clientOf(
      server.requestIP(request)?.address,
      request.headers.get("x-forwarded-for"),
    );
    const wait = Math.ceil(limit.waitMs(client) / 1000);
    if (wait > 0) {
      return problemResponse(
        `Too many wrong tries. Try again in ${wait} ${wait === 1 ? "second" : "seconds"}.`,
        429,
        { "Retry-After": String(wait) },
      );
    }
    try {
      work();
    } catch (error) {
      if (error instanceof Problem) limit.failed(client);
      throw error;
    }
    limit.succeeded(client);
    return undefined;
  };

  const core: Api = {
    "/api/health": { GET: () => Response.json({ ok: true }) },
    "/api/session": {
      GET: (request) => Response.json({ loggedIn: sessionEnds.has(request) }),
    },
    "/api/login": {
      async POST(request, server) {
        const password = textField(await readBody(request), "password");
        const refused = attempt(request, server, () => {
          if (sessions.passwordIsRight(password)) return;
          throw new Problem("That password isn't right. Try again.", 401);
        });
        if (refused) return refused;
        return withCookies(
          Response.json({ loggedIn: true }),
          sessions.create(),
        );
      },
    },
    "/api/logout": {
      POST(request) {
        closeLinesOf(request);
        return withCookies(
          Response.json({ loggedIn: false }),
          sessions.clear(),
        );
      },
    },
    "/api/events": {
      GET: (request) =>
        eventStream(
          request,
          (send) => {
            // The state comes first, because scripts read only the first event.
            const leave = den.state.subscribe((json) => send("state", json));
            // A stream is new after each restart, which is when this can change.
            if (webVersion) {
              send("app", JSON.stringify({ version: webVersion }));
            }
            return leave;
          },
          { zip: true },
        ),
    },
  };
  const login = passkeys && passkeysApi(passkeys, sessions, attempt);
  const apis: Api = Object.assign({}, core, login, ...features);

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

    const isForKey = keyIn(request) !== undefined;
    // Only a program can send a key, so whatever cookie is next to it doesn't count.
    if (isForKey && !keyPaths.has(pathname)) {
      const key = keys?.read(request);
      if (!key) {
        return problemResponse(
          "This computer can't use SnakeDen anymore. Log in again.",
          401,
        );
      }
      if (!isOpenTo(key.rights, request.method, pathname)) {
        return problemResponse(notOpen(key, request.method, pathname), 403);
      }
      accessEnds.set(request, keys!.endOf(key.id));
      return await asker.run(key.name, () => reply());
    }

    const session = sessions.read(request);
    if (session) {
      sessionEnds.set(request, session.expiresAt);
      logins.set(request, session.loggedInAt);
      accessEnds.set(request, sessions.endOf(session));
    } else if (!publicPaths.has(pathname) && !keyPaths.has(pathname)) {
      return problemResponse("Log in to continue.", 401);
    }

    const response = await reply();
    // Every open page has this stream, and it answers at once. A slow answer could arrive after a
    // log-out and bring the cookie back.
    if (session?.renewal && pathname === "/api/events") {
      withCookies(response, session.renewal);
    }
    return response;

    async function reply(): Promise<Response> {
      const problem = whyClosed(method, pathname!);
      if (problem) return problemResponse(problem, 409);
      const handler = Object.hasOwn(apis, pathname!)
        ? apis[pathname as keyof Api]?.[method]
        : undefined;
      if (!handler) {
        return problemResponse("Nothing is at this address.", 404);
      }
      return await handler(request, server);
    }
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
        // Such as a line that stays open.
        if (!response) return response;
        response.headers.set("Cache-Control", "no-store");
        for (const [name, value] of Object.entries(securityHeaders)) {
          response.headers.set(name, value);
        }
        return response;
      },
      ...door?.routes,
      ...app,
    },
    websocket: forBoth(door?.websocket),
  });
}

/** The server has one handler for all lines: those of machines, and those of browsers. */
function forBoth(
  door: Partial<MachineDoor["websocket"]> = {},
): MachineDoor["websocket"] {
  const lineOf = ({ data }: { data: unknown }) =>
    data instanceof BrowserLine ? data : undefined;
  return {
    ...door,
    open(socket) {
      const line = lineOf(socket);
      if (line) line.open(socket);
      else door.open?.(socket);
    },
    message(socket, message) {
      const line = lineOf(socket);
      if (line) line.message(message);
      else if (door.message) door.message(socket, message);
      else socket.close();
    },
    close(socket, code, reason) {
      const line = lineOf(socket);
      if (line) line.closed();
      else door.close?.(socket, code, reason);
    },
  };
}

function notOpen({ rights }: CommandKey, method: string, path: string) {
  return rights === "look" && isOpenTo("change", method, path)
    ? "This computer can only look. To make changes, log in again and choose that in SnakeDen."
    : "The command line can't do this. Use SnakeDen in a browser.";
}
