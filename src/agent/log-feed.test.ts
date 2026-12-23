import { expect, test } from "bun:test";
import type { AppLogLine, AppReport } from "./apps/types.ts";
import { followApp, LogFeed, LogStreams } from "./log-feed.ts";
import type { AgentMessage } from "./protocol.ts";
import { AgentProblem } from "./system.ts";
import { until } from "./test-den.ts";

const line = (text: string, second = 0, service = "web"): AppLogLine => ({
  at: new Date(second * 1000).toISOString(),
  ...{ service, stream: "stdout", text },
});

test("a slow reader loses old lines and learns of it, and no memory is lost", () => {
  const feed = new LogFeed();
  const long = "x".repeat(20_000);
  for (let i = 0; i < 1000; i++) feed.add([line(`${i} ${long}`)]);
  const [first, second] = feed.take(20_000);
  expect(first!.text).toMatch(/^\(\d+ lines are missing here/);
  expect(second!.text).toHaveLength(8192);
  let taken = 0;
  for (;;) {
    const lines = feed.take(200_000);
    if (lines.length === 0) break;
    taken += lines.length;
    const size = JSON.stringify(JSON.stringify(lines)).length;
    expect(size).toBeLessThan(210_000);
  }
  expect(taken).toBeLessThan(300);
});

test("lines without text take memory too", () => {
  const feed = new LogFeed();
  for (let i = 0; i < 100; i++) feed.add(Array(1000).fill(line("")));
  let taken = 0;
  for (let size = -1; size !== 0; taken += size) size = feed.take(1e9).length;
  expect(taken).toBeLessThan(25_000);
});

test("follows an app across a restart, with each line once", async () => {
  const written = [line("one", 1), line("two", 2)];
  let follow: ((lines: AppLogLine[]) => void) | undefined;
  let end = () => {};
  const engine = {
    list: async () =>
      [
        { id: "wiki", services: [{ name: "web", role: "service" }] },
      ] as unknown as AppReport[],
    logs: async (_: string, { since }: { since?: string } = {}) =>
      written.filter(({ at }) => !since || at! >= since),
    followLogs: (_: string, __: object, tell: typeof follow) =>
      new Promise<void>((resolve) => {
        follow = tell;
        end = resolve;
      }),
  };
  const feed = new LogFeed();
  const texts: string[] = [];
  const stopping = new AbortController();
  const app = { app: "wiki", lines: 10 };
  const done = followApp(engine, app, feed, stopping.signal);
  await until(() => follow);
  written.push(line("three", 3));
  follow!([line("three", 3), line("four", 4)]);
  await until(() => {
    texts.push(...feed.take(1e6).map(({ text }) => text));
    return texts.length === 4;
  });
  // The container ends, and another one writes before anybody follows it.
  follow = undefined;
  written.push(line("four", 4), line("five", 5));
  end();
  await until(() => follow);
  await until(() => {
    texts.push(...feed.take(1e6).map(({ text }) => text));
    return texts.length === 5;
  });
  expect(texts).toEqual(["one", "two", "three", "four", "five"]);
  stopping.abort();
  end();
  await done;
  const wrong = followApp(engine, { ...app, app: "x" }, feed, stopping.signal);
  await expect(wrong).rejects.toThrow("doesn't have this app");
});

test("nothing is sent while the line is full, and every stream ends once", async () => {
  const sent: AgentMessage[] = [];
  let waiting = 1e6;
  const streams = new LogStreams({
    send: (message) => sent.push(message),
    waitingBytes: () => waiting,
    ...{ messageBytes: 1000, everyMs: 1 },
  });
  streams.start("a", async (feed, signal) => {
    feed.add([line("hello")]);
    await new Promise((resolve) => signal.addEventListener("abort", resolve));
  });
  await Bun.sleep(20);
  expect(sent).toEqual([]);
  waiting = 0;
  await until(() => sent.length === 1);
  expect(sent[0]).toMatchObject({ type: "log", id: "a" });
  streams.stop("a");

  streams.start("b", async () => {
    throw new AgentProblem("There is no such app.");
  });
  await until(() => sent.length === 2);
  expect(sent[1]).toEqual({
    ...{ type: "log-end", id: "b", problem: "There is no such app." },
  });
  await Bun.sleep(20);
  expect(sent).toHaveLength(2);
});
