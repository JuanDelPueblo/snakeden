import { expect, test } from "bun:test";
import { openTestDatabase } from "../../core/test-database.ts";
import type { NotificationCount } from "../../core/types.ts";
import { Inbox, mostEntries, type NewEntry } from "./inbox.ts";

function setUp() {
  const counts: NotificationCount[] = [];
  const inbox = new Inbox(openTestDatabase(), {
    changed: (count) => counts.push(count),
    push: () => {},
  });
  return { inbox, unread: () => counts.at(-1)?.unread, counts };
}

const entry = (key: string, more: Partial<NewEntry> = {}): NewEntry => ({
  key,
  source: "topic:backups",
  level: "info",
  title: key,
  at: 1000,
  ...more,
});

test("news about the same event changes its entry and makes it unread", () => {
  const { inbox, unread, counts } = setUp();
  inbox.save(entry("a", { title: "Copying", text: "50%" }), "loud");
  inbox.save(entry("b"), "loud");
  inbox.markAllRead();
  expect(unread()).toBe(0);
  inbox.save(entry("a", { title: "Copied", at: 2000 }), "loud");

  const { notifications } = inbox.page({});
  expect(notifications.map(({ title }) => title)).toEqual(["Copied", "b"]);
  expect(notifications[0]).toEqual({
    id: 1,
    source: "topic:backups",
    level: "info",
    title: "Copied",
    at: new Date(2000).toISOString(),
    read: false,
    resolvedAt: undefined,
  });
  expect(unread()).toBe(1);
  const revisions = counts.map(({ revision }) => revision);
  expect(new Set(revisions).size).toBe(revisions.length);

  inbox.remove("a");
  expect(unread()).toBe(0);
  expect(inbox.page({}).notifications).toHaveLength(1);
});

test("pages hold every entry once, also when many share a moment", () => {
  const { inbox } = setUp();
  for (let index = 0; index < 120; index++) {
    inbox.save(
      entry(`${index}`, { at: Math.floor(index / 40), source: "alerts" }),
      "none",
    );
  }
  inbox.save(entry("elsewhere"), "none");
  const seen: number[] = [];
  let before: string | undefined;
  do {
    const page = inbox.page({ source: "alerts", before });
    seen.push(...page.notifications.map(({ id }) => id));
    before = page.next;
  } while (before);
  expect(seen).toEqual(Array.from({ length: 120 }, (_, index) => 120 - index));

  inbox.markRead([1, 2, 3]);
  inbox.markAllRead("topic:backups");
  expect(inbox.unread()).toBe(117);
  expect(inbox.page({ unread: true }).notifications).toHaveLength(50);
});

test("old entries make room, but not a problem that still exists", () => {
  const { inbox } = setUp();
  inbox.save(entry("alert", { source: "critical", at: 1 }), "none");
  inbox.save(entry("message", { at: 2 }), "none");
  for (let index = 0; index < mostEntries; index++) {
    inbox.save(entry(`${index}`, { at: 10 + index }), "none");
  }
  expect(inbox.find("message")).toBeUndefined();
  expect(inbox.find("alert")).toBeDefined();
  inbox.resolve("alert", 5, "none");
  inbox.save(entry("last", { at: 1e6 }), "none");
  expect(inbox.find("alert")).toBeUndefined();
});

test("an entry that is too old for a full inbox changes nothing", () => {
  const { inbox, counts } = setUp();
  for (let index = 0; index < mostEntries; index++) {
    inbox.save(entry(`${index}`, { at: 10 + index }), "none");
  }
  const before = counts.length;
  inbox.save(entry("old", { at: 1 }), "loud");
  expect(inbox.find("old")).toBeUndefined();
  expect(counts).toHaveLength(before);
});
