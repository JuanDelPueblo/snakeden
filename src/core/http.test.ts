import { expect, test } from "bun:test";
import { connect } from "node:net";
import { Problem } from "./drivers.ts";
import {
  acceptSocket,
  type BrowserLine,
  closeLinesOf,
  eventStream,
  logins,
  sessionEnds,
} from "./http.ts";

type Send = (event: string, json: string) => void;

function setUp() {
  const opened = Promise.withResolvers<{ send: Send; close: () => void }>();
  const left = Promise.withResolvers<void>();
  const server = Bun.serve({
    port: 0,
    fetch: (request) =>
      eventStream(request, (send, close) => {
        opened.resolve({ send, close });
        return () => left.resolve();
      }),
  });
  return { server, opened: opened.promise, left: left.promise };
}

test("a stream cleans up when the browser leaves", async () => {
  const { server, opened, left } = setUp();
  const leaving = new AbortController();
  const request = fetch(server.url, { signal: leaving.signal });
  const { send } = await opened;
  send("state", "{}");
  await request;
  leaving.abort();
  await left;
  send("state", "{}");
  await server.stop(true);
});

test("a browser that stopped reading is let go before it fills the memory", async () => {
  const { server, opened, left } = setUp();
  const client = connect(server.port!, "localhost", () => {
    client.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
    client.pause();
  });
  const { send } = await opened;
  const large = JSON.stringify("x".repeat(256 * 1024));
  let gone = false;
  void left.then(() => (gone = true));
  let sent = 0;
  while (!gone && sent < 400) {
    send("state", large);
    sent += 1;
    await Bun.sleep(1);
  }
  expect(gone).toBe(true);
  client.destroy();
  await server.stop(true);
});

/** A den with one line that stays open, for a session that lasts so long. */
function lines(sessionMs: number | undefined) {
  const heard: (string | Buffer)[] = [];
  const closed = Promise.withResolvers<void>();
  const server = Bun.serve<BrowserLine>({
    port: 0,
    fetch(request, server) {
      if (sessionMs !== undefined) {
        sessionEnds.set(request, Date.now() + sessionMs);
        logins.set(request, 7);
      }
      try {
        return acceptSocket(
          request,
          server as unknown as Bun.Server<undefined>,
          "https://den.example.com",
          {
            open: (send) => send("hello"),
            message: (data) => void heard.push(data),
            closed: () => closed.resolve(),
          },
        );
      } catch (error) {
        if (!(error instanceof Problem)) throw error;
        return new Response(error.message, { status: error.status });
      }
    },
    websocket: {
      open: (socket) => socket.data.open(socket),
      message: (socket, data) => socket.data.message(data),
      close: (socket) => socket.data.closed(),
    },
  });
  const open = (headers: Record<string, string>) =>
    new WebSocket(server.url.href.replace("http", "ws"), {
      headers,
    } as unknown as string[]);
  return { server, heard, closed: closed.promise, open };
}

test("a line that stays open ends with the session", async () => {
  const { server, heard, closed, open } = lines(300);
  const line = open({ origin: "https://den.example.com" });
  const first = Promise.withResolvers<unknown>();
  line.onmessage = ({ data }) => first.resolve(data);
  expect(await first.promise).toBe("hello");
  line.send("x".repeat(100_000));
  line.send("short");
  await closed;
  // Nobody types that much at once.
  expect(heard).toEqual(["short"]);
  await server.stop(true);
});

test("a line opens only for a page of the den with a session", async () => {
  for (const [sessionMs, headers] of [
    [undefined, { origin: "https://den.example.com" }],
    [10_000, { origin: "https://other.example.com" }],
    // A program that leaves it out isn't a browser with a cookie.
    [10_000, {}],
  ] as [number | undefined, Record<string, string>][]) {
    const { server, open } = lines(sessionMs);
    const ended = Promise.withResolvers<string>();
    const line = open(headers);
    line.onopen = () => ended.resolve("open");
    line.onclose = () => ended.resolve("refused");
    expect(await ended.promise).toBe("refused");
    await server.stop(true);
  }
  const { server } = lines(10_000);
  expect((await fetch(server.url)).status).toBe(400);
  await server.stop(true);
});

test("logging out ends the lines of this login, and no others", async () => {
  const { server, closed, open } = lines(60_000);
  const line = open({ origin: "https://den.example.com" });
  const first = Promise.withResolvers<void>();
  line.onmessage = () => first.resolve();
  await first.promise;
  const ofLogin = (login: number) => {
    const request = new Request("https://den.example.com/api/logout");
    logins.set(request, login);
    return request;
  };
  closeLinesOf(ofLogin(8));
  await Bun.sleep(50);
  expect(line.readyState).toBe(WebSocket.OPEN);
  closeLinesOf(ofLogin(7));
  await closed;
  await server.stop(true);
});
