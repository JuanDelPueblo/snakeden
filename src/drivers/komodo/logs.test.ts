import { expect, test } from "bun:test";
import type { Types } from "komodo_client";
import type { Client } from "./api.ts";
import type { KnownApp } from "./apps.ts";
import { followLogs, TailReader } from "./logs.ts";

/** Pretends to be Docker: keeps all lines and gives the last ones. */
function fakeLog() {
  const written: string[] = [];
  const tails: number[] = [];
  return {
    tails,
    write: (...lines: string[]) => void written.push(...lines),
    source: {
      key: "app",
      service: "app",
      read: async (tail: number) => {
        tails.push(tail);
        const lines = written.slice(-tail);
        return {
          success: true,
          stdout: lines.filter((line) => !line.includes("bad")).join("\n"),
          stderr: lines.filter((line) => line.includes("bad")).join("\n"),
        } as Types.Log;
      },
    },
  };
}

const line = (nanoseconds: number, text: string) =>
  `2026-01-01T00:00:00.${String(nanoseconds).padStart(9, "0")}Z ${text}`;

test("lines with the same timestamp are neither lost nor repeated", async () => {
  const { write, source } = fakeLog();
  const reader = new TailReader();
  const read = async () =>
    (await reader.next(source, 100)).map(({ text }) => text);

  write(line(1, "one"), line(1, "two"));
  expect(await read()).toEqual(["one", "two"]);
  expect(await read()).toEqual([]);
  write(line(1, "three"), line(1, "bad four"), line(2, "five"));
  expect(await read()).toEqual(["three", "five", "bad four"]);
  expect(await read()).toEqual([]);
});

test("a burst is read completely, with more lines at a time", async () => {
  const { write, source, tails } = fakeLog();
  const reader = new TailReader();
  write(line(0, "first"));
  await reader.next(source, 100);
  write(...Array.from({ length: 1500 }, (_, i) => line(i + 1, `${i}`)));
  const burst = await reader.next(source, 100);
  expect(burst.map(({ text }) => Number(text))).toEqual(
    Array.from({ length: 1500 }, (_, i) => i),
  );
  expect(tails).toEqual([100, 200, 1000, 5000]);
});

test("a burst beyond what Komodo gives leaves a note about the gap", async () => {
  const { write, source } = fakeLog();
  const reader = new TailReader();
  write(line(0, "first"));
  await reader.next(source, 100);
  write(...Array.from({ length: 6000 }, (_, i) => line(i + 1, `${i}`)));
  const burst = await reader.next(source, 100);
  expect(burst).toHaveLength(5001);
  expect(burst[0]?.text).toStartWith("Some lines are missing here");
  expect(await reader.next(source, 100)).toEqual([]);
});

test("one container that can't be read for a moment doesn't cost the lines of another", async () => {
  const logs = { web: fakeLog(), worker: fakeLog() };
  let broken = false;
  const client = {
    read: async (_: string, { container, tail }: Types.GetContainerLog) => {
      if (container === "worker" && broken) throw { status: 503, result: {} };
      return logs[container as keyof typeof logs].source.read(tail!);
    },
  } as unknown as Client;
  const containers = ["web", "worker"].map((name) => ({ name, service: name }));
  const app = { name: "Example", containers } as KnownApp;
  const leaving = new AbortController();
  const batches = followLogs(client, () => app, 100, leaving.signal);

  logs.web.write(line(1, "one"));
  expect((await batches.next()).value).toMatchObject([{ text: "one" }]);
  broken = true;
  logs.web.write(line(2, "two"));
  setTimeout(() => {
    broken = false;
    logs.worker.write(line(3, "three"));
  }, 3000);
  expect((await batches.next()).value).toMatchObject([{ text: "two" }]);
  expect((await batches.next()).value).toMatchObject([{ text: "three" }]);
  leaving.abort();
}, 10_000);
