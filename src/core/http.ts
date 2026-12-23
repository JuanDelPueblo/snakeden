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
): Response {
  const encoder = new TextEncoder();
  let finish = () => {};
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
          try {
            controller.close();
          } catch {
            // The browser closed it first.
          }
        };
        const send: Send = (event, json) => {
          if (finished) return;
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${json}\n\n`),
          );
          if ((controller.desiredSize ?? 0) < -mostWaitingBytes) finish();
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
    },
  });
}
