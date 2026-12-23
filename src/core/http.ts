import { constants, createGzip } from "node:zlib";
import type { Server } from "bun";
import { Problem } from "./drivers.ts";

export type Handler = (
  request: Request,
  server: Server<undefined>,
) => Response | Promise<Response>;

/** The requests that one feature answers, by path. The den checks the login and the origin first. */
export type Api = Record<`/api/${string}`, { GET?: Handler; POST?: Handler }>;

export function problemResponse(
  message: string,
  status: number,
  headers?: Record<string, string>,
): Response {
  return Response.json({ problem: message }, { status, headers });
}

export function withCookies(response: Response, cookies: string[]): Response {
  for (const cookie of cookies) response.headers.append("Set-Cookie", cookie);
  return response;
}

export async function readBody(
  request: Request,
): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => undefined);
  // Whoever sends it can take a while, and may have lost the right to ask in the meantime.
  if (accessEnds.get(request)?.aborted) {
    throw new Problem(
      "This computer can't use SnakeDen anymore. Log in again.",
      401,
    );
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Problem("The request isn't valid. Reload the page.", 400);
  }
  return body as Record<string, unknown>;
}

export function textField(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== "string" || value === "" || value.length > 1000) {
    throw new Problem(
      `The request has no valid "${name}". Reload the page.`,
      400,
    );
  }
  return value;
}

/** When the session of a request ends. The den fills it in before a feature gets the request. */
export const sessionEnds = new WeakMap<Request, number>();

/** Which login a request belongs to. The den fills it in too. */
export const logins = new WeakMap<Request, number>();

/** Aborts when nobody may read on, for example because the key of the request was removed. */
export const accessEnds = new WeakMap<Request, AbortSignal>();

type Send = (event: string, json: string) => void;

const heartbeatMs = 20_000;
const longestStreamMs = 24 * 60 * 60 * 1000;
/** A browser that has this much waiting is asleep or gone. It reconnects by itself. */
const mostWaitingBytes = 4 * 1024 * 1024;

/**
 * Answers with server-sent events. `open` gets the function that sends one, and returns the function
 * that cleans up after the browser has left. A heartbeat event tells the browser that the line is
 * still alive. The stream closes when the session ends, and after a day at the latest. The browser
 * then reconnects, which checks the session again.
 */
export function eventStream(
  request: Request,
  open: (send: Send, close: () => void) => () => void,
  /** For what repeats a lot, where the browser can read it. */
  { zip = false }: { zip?: boolean } = {},
): Response {
  const encoder = new TextEncoder();
  let finish = () => {};
  const isZipped =
    zip && !!request.headers.get("accept-encoding")?.includes("gzip");
  // Without the flush, an event would wait for the next ones.
  const zipper = isZipped
    ? createGzip({ flush: constants.Z_SYNC_FLUSH })
    : undefined;
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        let finished = false;
        let cleanUp = () => {};
        const access = accessEnds.get(request);
        const heartbeat = setInterval(
          () => send("heartbeat", "{}"),
          heartbeatMs,
        );
        const leftMs = (sessionEnds.get(request) ?? Infinity) - Date.now();
        const end = setTimeout(
          () => finish(),
          Math.min(longestStreamMs, leftMs),
        );
        finish = () => {
          if (finished) return;
          finished = true;
          clearInterval(heartbeat);
          clearTimeout(end);
          request.signal.removeEventListener("abort", finish);
          access?.removeEventListener("abort", finish);
          cleanUp();
          if (zipper) zipper.end();
          else close();
        };
        const close = () => {
          try {
            controller.close();
          } catch {
            // The browser closed it first.
          }
        };
        const write = (bytes: Uint8Array) => {
          controller.enqueue(bytes);
          if ((controller.desiredSize ?? 0) < -mostWaitingBytes) finish();
        };
        zipper?.on("data", (bytes: Uint8Array) => {
          // The browser may be gone already.
          if (!finished) write(bytes);
        });
        zipper?.on("end", close);
        const send: Send = (event, json) => {
          if (finished) return;
          const bytes = encoder.encode(`event: ${event}\ndata: ${json}\n\n`);
          if (zipper) zipper.write(bytes);
          else write(bytes);
        };
        request.signal.addEventListener("abort", finish);
        access?.addEventListener("abort", finish);
        cleanUp = open(send, finish);
        // `open` or the browser may have closed the stream already.
        if (finished) cleanUp();
      },
      cancel: () => finish(),
    },
    new ByteLengthQueuingStrategy({ highWaterMark: 64 * 1024 }),
  );
  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream",
      // Stops nginx from holding events back.
      "X-Accel-Buffering": "no",
      ...(zip && { Vary: "Accept-Encoding" }),
      ...(isZipped && { "Content-Encoding": "gzip" }),
    },
  });
}

/** What a feature does with a browser that stays connected both ways. */
export type SocketListener = {
  open(send: (data: string | Uint8Array) => void, close: () => void): void;
  message(data: string | Buffer): void;
  /** Called once, whoever has ended it. */
  closed(): void;
};

const openLines = new Set<BrowserLine>();

/** Whoever logs out doesn't leave a console open in another tab. */
export function closeLinesOf(request: Request): void {
  const login = logins.get(request);
  if (login === undefined) return;
  for (const line of [...openLines]) if (line.login === login) line.close();
}

/** What the den knows about such a line. */
export class BrowserLine {
  private timer: Timer | undefined;
  close = () => {};

  constructor(
    private readonly listener: SocketListener,
    private readonly endsAt: number,
    readonly login?: number,
    /** Aborts when nobody of this session may read on. */
    private readonly access?: AbortSignal,
  ) {}

  open(socket: Bun.ServerWebSocket<unknown>): void {
    const close = () => socket.close();
    this.close = close;
    openLines.add(this);
    // It can have ended while the line was being opened.
    if (this.access?.aborted) return close();
    this.access?.addEventListener("abort", close, { once: true });
    const leftMs = Math.min(longestStreamMs, this.endsAt - Date.now());
    this.timer = setTimeout(close, leftMs);
    this.listener.open((data) => socket.send(data), close);
  }

  message(data: string | Buffer): void {
    // Nobody types that much, and a pasted text comes in pieces.
    if (data.length <= 64 * 1024) this.listener.message(data);
  }

  closed(): void {
    clearTimeout(this.timer);
    openLines.delete(this);
    this.access?.removeEventListener("abort", this.close);
    this.listener.closed();
  }
}

/**
 * Keeps a line to a browser open until the session ends. The browser sends the login cookie with it even
 * when a page of somebody else asks, so the origin decides, and one that is missing doesn't count.
 */
export function acceptSocket(
  request: Request,
  server: Server<undefined>,
  origin: string,
  listener: SocketListener,
): Response {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    throw new Problem("The request isn't valid. Reload the page.", 400);
  }
  const endsAt = sessionEnds.get(request);
  if (request.headers.get("origin") !== origin || endsAt === undefined) {
    throw new Problem(
      `This request came from another address. Open ${origin} and try again.`,
      403,
    );
  }
  const data = new BrowserLine(
    ...([listener, endsAt, logins.get(request)] as const),
    accessEnds.get(request),
  );
  const isOpen = (server as unknown as Server<BrowserLine>).upgrade(request, {
    data,
  });
  if (!isOpen) throw new Problem("The line couldn't be opened. Try again.");
  // Bun answers an upgrade itself.
  return undefined as unknown as Response;
}
