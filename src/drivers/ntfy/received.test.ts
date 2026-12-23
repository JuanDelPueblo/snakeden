import { expect, test } from "bun:test";
import { openTestDatabase } from "../../core/test-database.ts";
import type { NtfyMessage } from "./messages.ts";
import { Received } from "./received.ts";

const topic = "alerts";
const message = (id: string, time: number, more = {}): NtfyMessage => ({
  id,
  time,
  expires: time + 43_200,
  event: "message",
  topic,
  ...more,
});

function received(...messages: NtfyMessage[]) {
  const store = new Received(openTestDatabase());
  for (const one of messages) store.accept(one);
  return store;
}

test("continues from a minute before the newest message", () => {
  expect(received().since()).toBe("all");
  expect(received(message("a", 1000), message("b", 1030)).since()).toBe("a");
  const all = [
    message("a", 1000),
    message("b", 1100),
    message("c", 1200),
    message("d", 1230),
  ];
  expect(received(...all).since()).toBe("b");
  // ntfy doesn't store this one, so it couldn't find its place again.
  const unstored = message("e", 5000, { expires: undefined });
  expect(received(...all, unstored).since()).toBe("b");
});

test("a message counts once, and an overtaken update not at all", () => {
  const store = received();
  expect(store.accept(message("a", 1000))).toBe(true);
  expect(store.accept(message("a", 1000))).toBe(false);
  // While the den catches up, a new update can arrive before an older one.
  const update = { sequence_id: "a" };
  expect(store.accept(message("c", 1020, update))).toBe(true);
  expect(store.accept(message("b", 1010, update))).toBe(false);
  expect(store.accept(message("d", 1010, { ...update, topic: "x" }))).toBe(
    true,
  );
});

test("a topic's past isn't news, and what ntfy forgot is forgotten here too", () => {
  const store = received();
  store.follow([topic], 1000);
  expect(store.isOld(message("a", 999))).toBe(true);
  expect(store.isOld(message("a", 1000))).toBe(false);
  // Reconnecting doesn't turn what happened in between into the past.
  store.follow([topic, "new"], 2000);
  expect(store.isOld(message("a", 1500))).toBe(false);
  expect(store.isOld(message("a", 1500, { topic: "new" }))).toBe(true);

  store.accept(message("a", 1500));
  store.follow([topic], 1500 + 43_200 + 86_300);
  expect(store.accept(message("a", 1500))).toBe(false);
  store.follow([topic], 1500 + 43_200 + 86_500);
  expect(store.accept(message("a", 1500))).toBe(true);
});

test("a topic that is new or was away gets older messages than the others need", () => {
  const store = received(
    message("a", 1000),
    message("b", 1100, { topic: "backups" }),
  );
  store.follow([topic, "backups"], 1100);
  // ntfy hasn't sent everything that it has for them yet.
  expect(store.sinceFor([topic, "backups"])).toBe("all");
  store.caughtUp([topic, "backups"]);
  expect(store.sinceFor([topic, "backups"])).toBe("a");

  store.leaveBehind("backups");
  store.accept(message("c", 2000));
  store.accept(message("d", 3000));
  // Following the rest doesn't forget the one that is away.
  store.follow([topic], 3000, [topic, "backups"]);
  store.leaveBehind("backups");
  expect(store.sinceFor([topic])).toBe("c");
  expect(store.sinceFor([topic, "backups"])).toBe("a");
  // It was followed before, so what it missed is news.
  expect(store.isOld(message("e", 2500, { topic: "backups" }))).toBe(false);

  store.follow([topic], 3000);
  expect(store.sinceFor([topic, "backups"])).toBe("all");
});
