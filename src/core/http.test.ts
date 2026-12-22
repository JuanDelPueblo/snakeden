import { expect, test } from "bun:test";
import { connect } from "node:net";
import { eventStream } from "./http.ts";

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
