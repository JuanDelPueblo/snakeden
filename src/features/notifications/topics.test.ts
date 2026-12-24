import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Operations } from "../../core/operations.ts";
import { LiveState } from "../../core/state.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import { fakeTopics } from "./fake-topics.ts";
import { Notifications } from "./notifications.ts";

let folder: string;
let database: Database;
let stopping: AbortController;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "topics-"));
  database = openTestDatabase();
  stopping = new AbortController();
});
afterEach(() => {
  stopping.abort();
  rmSync(folder, { recursive: true });
});

/** A den that starts with this in NTFY_TOPICS. */
function start(inSettings: string[], system = fakeTopics()) {
  const den = new Notifications({
    ...{ database, folder, url: new URL("https://den.example.com") },
  });
  const state = new LiveState([], [system.driver]);
  den.start(
    { state, operations: new Operations(database, state) },
    stopping.signal,
    { messages: { driver: system.driver, topics: inSettings } },
  );
  const names = () => den.topics.read().topics.map(({ name }) => name);
  return {
    ...den,
    topics: den.topics,
    receive: den.receive.bind(den),
    system,
    names,
  };
}

test("NTFY_TOPICS is only the start, and the list in the app counts from then on", async () => {
  const first = start(["alerts", "backups"]);
  expect(first.names()).toEqual(["alerts", "backups"]);
  await first.topics.add("radarr");
  first.topics.remove("backups");
  expect(first.system.followed()).toEqual(["alerts", "radarr"]);

  // Neither what it still says, nor a change of it, nor its end does anything.
  for (const later of [["alerts", "backups"], ["cameras"], []]) {
    const again = start(later);
    expect(again.names()).toEqual(["alerts", "radarr"]);
    expect(again.system.followed()).toEqual(["alerts", "radarr"]);
  }
});

test("an empty list is a list too, but a den that never had one still takes NTFY_TOPICS", () => {
  expect(start([]).names()).toEqual([]);
  const den = start(["alerts"]);
  expect(den.names()).toEqual(["alerts"]);
  den.topics.remove("alerts");
  expect(start(["alerts"]).names()).toEqual([]);
});

test("a topic that ntfy refuses isn't added, and one that is there already isn't added twice", async () => {
  const { topics, system, names } = start(["alerts"]);
  system.forbidden.add("private");
  await expect(topics.add("private")).rejects.toThrow("can't read private");
  await expect(topics.add("alerts")).rejects.toThrow("already");
  await expect(topics.add("")).rejects.toThrow("Type the name");
  expect(names()).toEqual(["alerts"]);
});

test("each topic is a source, says when it was last heard, and whether it's refused", async () => {
  const { topics, sources, system, receive } = start(["alerts"]);
  await topics.add("radarr");
  const at = "2026-01-05T10:00:00.000Z";
  receive({
    ...{ kind: "message", topic: "radarr", id: "one", old: true },
    message: {
      ...{ at, level: "info", silent: false, text: "Downloaded" },
      ...{ tags: [], links: [] },
    },
  });
  system.forbidden.add("alerts");
  expect(topics.read()).toEqual({
    ...{ isSetUp: true, address: "https://ntfy.example.com" },
    topics: [
      { name: "alerts", problem: "ntfy refuses it." },
      { name: "radarr", lastAt: at },
    ],
  });
  expect(sources.has("topic:radarr")).toBe(true);

  sources.setPush("topic:radarr", false);
  topics.remove("radarr");
  expect(sources.has("topic:radarr")).toBe(false);
  expect(sources.has("critical")).toBe(true);
  await topics.add("radarr");
  expect(sources.reachesDevices("topic:radarr")).toBe(true);
});

test("without ntfy, there is nothing to follow, and it says what to do", async () => {
  const den = new Notifications({
    ...{ database, folder, url: new URL("https://den.example.com") },
  });
  expect(den.topics.read()).toEqual({ isSetUp: false, topics: [] });
  await expect(den.topics.add("radarr")).rejects.toThrow("NTFY_URL");
});

test("a test message goes only to a topic that is followed", async () => {
  const { topics, system } = start(["alerts", "backups"]);
  expect(await topics.sendTest("alerts")).toBe(true);
  expect(await topics.sendTest("backups")).toBe(false);
  await expect(topics.sendTest("radarr")).rejects.toThrow(
    "isn't in SnakeDen anymore",
  );
  expect(system.sent).toEqual(["alerts", "backups"]);
});
