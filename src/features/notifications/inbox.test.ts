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

test("history expires dismissed messages but preserves open problems and the Inbox", () => {
  const { inbox } = setUp();
  inbox.save(entry("alert", { source: "critical", at: 1 }), "none");
  inbox.save(entry("message", { at: 2 }), "none");
  inbox.clear();
  inbox.save(entry("still here", { at: 3 }), "loud");
  inbox.markAllRead();
  for (let index = 0; index < mostEntries; index++) {
    inbox.save(entry(`${index}`, { at: 10 + index }), "none");
  }
  expect(inbox.find("message")).toBeUndefined();
  expect(inbox.find("alert")).toBeDefined();
  inbox.resolve("alert", 5, "none");
  inbox.save(entry("last", { at: 1e6 }), "none");
  expect(inbox.find("alert")).toBeUndefined();
  expect(inbox.find("still here")).toMatchObject({
    read: true,
    dismissed: false,
  });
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

test("dismissing hides one entry from the inbox but keeps it in history and as a problem", () => {
  const { inbox, unread, counts } = setUp();
  inbox.save(entry("alert", { source: "alerts", at: 1000 }), "loud");
  inbox.save(entry("message", { at: 2000 }), "loud");
  expect(inbox.unread()).toBe(2);

  inbox.dismiss(1);
  expect(inbox.unread()).toBe(1);
  expect(unread()).toBe(1);
  expect(counts.at(-1)).toEqual({
    unread: 1,
    revision: expect.any(Number),
  });
  expect(inbox.show(1)).toMatchObject({ id: 1, read: true });
  expect(inbox.show(1)).not.toHaveProperty("dismissed");
  expect(inbox.page({ inbox: true }).notifications.map(({ id }) => id)).toEqual(
    [2],
  );
  expect(inbox.page({}).notifications.map(({ id }) => id)).toEqual([2, 1]);
  expect(inbox.openProblems().map(({ key }) => key)).toContain("alert");

  const before = counts.length;
  inbox.dismiss(1);
  expect(counts).toHaveLength(before);
});

test("reading, refreshing or resolving an entry doesn't resurface a dismissed one", () => {
  const { inbox } = setUp();
  inbox.save(entry("alert", { source: "alerts", at: 1000 }), "loud");
  inbox.dismiss(1);

  inbox.markRead([1]);
  inbox.markKeyRead("alert");
  inbox.markAllRead();
  inbox.save(
    entry("alert", { source: "alerts", title: "Still open", at: 2000 }),
    "none",
  );
  inbox.resolve("alert", 2500, "quiet");
  expect(inbox.show(1)).toMatchObject({ read: true });
  expect(inbox.page({ inbox: true }).notifications).toEqual([]);
  expect(inbox.page({}).notifications).toHaveLength(1);
});

test("news about the same key resurfaces a dismissed entry, and a new event starts visible", () => {
  const { inbox, unread } = setUp();
  inbox.save(entry("alert", { source: "alerts", at: 1000 }), "loud");
  inbox.dismiss(1);

  inbox.save(
    entry("alert", {
      source: "critical",
      level: "critical",
      title: "The pool failed",
      at: 2000,
    }),
    "loud",
  );
  expect(unread()).toBe(1);
  expect(inbox.page({ inbox: true }).notifications).toMatchObject([
    { id: 1, title: "The pool failed", read: false },
  ]);

  inbox.dismiss(1);
  inbox.resolve("alert", 3000, "loud");
  expect(inbox.page({ inbox: true }).notifications).toEqual([]);
  inbox.save(entry("alert", { source: "alerts", at: 4000 }), "loud");
  expect(inbox.page({ inbox: true }).notifications).toMatchObject([
    { id: 2, read: false },
  ]);
  expect(unread()).toBe(1);
});

test("clearing dismisses every entry, including pages that weren't loaded", () => {
  const { inbox, unread, counts } = setUp();
  for (let index = 0; index < 120; index++) {
    inbox.save(
      entry(`${index}`, {
        source: index === 0 ? "alerts" : "topic:backups",
        at: 10 + index,
      }),
      "none",
    );
  }
  inbox.dismiss(1);
  inbox.markRead([2, 3]);
  expect(inbox.page({ inbox: true }).notifications).toHaveLength(50);
  expect(inbox.openProblems().map(({ key }) => key)).toContain("0");

  const before = counts.length;
  inbox.clear();
  expect(counts).toHaveLength(before + 1);
  expect(unread()).toBe(0);
  expect(inbox.unread()).toBe(0);
  expect(inbox.page({ inbox: true })).toEqual({ notifications: [] });
  expect(inbox.openProblems().map(({ key }) => key)).toContain("0");
  expect(inbox.show(1)).toMatchObject({ read: true });
  expect(inbox.show(120)).toMatchObject({ read: true });

  const seen: number[] = [];
  let beforePage: string | undefined;
  do {
    const page = inbox.page({ before: beforePage });
    seen.push(...page.notifications.map(({ id }) => id));
    beforePage = page.next;
  } while (beforePage);
  expect(seen).toEqual(Array.from({ length: 120 }, (_, index) => 120 - index));

  const after = counts.length;
  inbox.clear();
  expect(counts).toHaveLength(after);
});
