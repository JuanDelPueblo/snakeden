import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../core/database.ts";
import { Problem } from "../../core/drivers.ts";
import { Operations } from "../../core/operations.ts";
import { LiveState } from "../../core/state.ts";
import { notificationsApi } from "./api.ts";
import type { NewEntry } from "./inbox.ts";
import { Notifications } from "./notifications.ts";
import type { Notification, NotificationPage } from "./shared.ts";

type Routes = ReturnType<typeof notificationsApi>;

function openDen(folder: string) {
  const database = openDatabase(folder);
  const den = new Notifications({
    database,
    folder,
    url: new URL("https://den.example.com"),
  });
  return { database, den };
}

async function ask(
  den: Notifications,
  path: string,
  method: "GET" | "POST",
  body?: unknown,
): Promise<Response | Problem> {
  const url = new URL(path, "https://den.example.com");
  const routes: Routes = notificationsApi(den);
  const route = routes[url.pathname as keyof Routes];
  const handler = route?.[method];
  if (!handler) throw new Error(`No ${method} route for ${url.pathname}.`);
  const request = new Request(url, {
    method,
    ...(body !== undefined && {
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  });
  try {
    return await handler(request, undefined as never);
  } catch (error) {
    if (error instanceof Problem) return error;
    throw error;
  }
}

async function json<T>(den: Notifications, path: string): Promise<T> {
  const response = await ask(den, path, "GET");
  if (!(response instanceof Response)) throw response;
  if (response.status !== 200) {
    throw new Error(`GET ${path} answered ${response.status}.`);
  }
  return (await response.json()) as T;
}

function save(
  den: Notifications,
  key: string,
  at: number,
  more: Partial<NewEntry> = {},
) {
  den.inbox.save(
    {
      key,
      source: "alerts",
      level: "warning",
      title: key,
      at,
      ...more,
    },
    "none",
  );
}

async function allPages(
  den: Notifications,
  query: string,
): Promise<Notification[]> {
  const all: Notification[] = [];
  let before: string | undefined;
  do {
    const page = await json<NotificationPage>(
      den,
      `/api/notifications?${query}${before ? `&before=${before}` : ""}`,
    );
    all.push(...page.notifications);
    before = page.next;
  } while (before);
  return all;
}

function statusOf(answer: Response | Problem): number {
  return answer.status;
}

test("dismiss and clear validate their bodies and answer 204", async () => {
  const folder = mkdtempSync(join(tmpdir(), "snakeden-inbox-"));
  const { database, den } = openDen(folder);
  try {
    for (const body of [
      {},
      { id: 0 },
      { id: -1 },
      { id: 1.5 },
      { id: "1" },
      { id: null },
      { id: true },
      "{",
      [],
      null,
    ]) {
      const answer = await ask(den, "/api/notifications/dismiss", "POST", body);
      expect(statusOf(answer)).toBe(400);
    }
    for (const body of ["{", [], null, "text"]) {
      const answer = await ask(den, "/api/notifications/clear", "POST", body);
      expect(statusOf(answer)).toBe(400);
    }

    for (const [path, body] of [
      ["/api/notifications/dismiss", { id: 42 }],
      ["/api/notifications/clear", {}],
    ] as const) {
      const answer = await ask(den, path, "POST", body);
      expect(answer).toBeInstanceOf(Response);
      expect((answer as Response).status).toBe(204);
      expect(await (answer as Response).text()).toBe("");
    }
  } finally {
    database.close();
    rmSync(folder, { recursive: true });
  }
});

test("dismissing one entry hides it from the inbox but keeps history, single entries and open problems", async () => {
  const folder = mkdtempSync(join(tmpdir(), "snakeden-inbox-"));
  const { database, den } = openDen(folder);
  try {
    save(den, "first", 1000);
    save(den, "second", 2000);
    const initial = await json<NotificationPage>(den, "/api/notifications");
    const first = initial.notifications.find(({ title }) => title === "first")!;
    const second = initial.notifications.find(
      ({ title }) => title === "second",
    )!;

    const dismissed = await ask(den, "/api/notifications/dismiss", "POST", {
      id: first.id,
    });
    expect(statusOf(dismissed)).toBe(204);
    expect(den.inbox.unread()).toBe(1);

    expect(
      (await json<NotificationPage>(den, "/api/notifications?inbox=1"))
        .notifications,
    ).toEqual([second]);

    const single = await ask(
      den,
      `/api/notifications/one?id=${first.id}`,
      "GET",
    );
    expect(single).toBeInstanceOf(Response);
    const shown = await (single as Response).json();
    expect(shown).toMatchObject({ id: first.id, read: true });
    expect(shown).not.toHaveProperty("dismissed");
    expect(
      (await json<NotificationPage>(den, "/api/notifications?inbox=1"))
        .notifications,
    ).toEqual([second]);

    const read = await ask(den, "/api/notifications/read-all", "POST", {});
    expect(statusOf(read)).toBe(204);
    expect(
      (await json<NotificationPage>(den, "/api/notifications?inbox=1"))
        .notifications,
    ).toMatchObject([{ id: second.id, read: true }]);

    const history = await json<NotificationPage>(den, "/api/notifications");
    expect(history.notifications.map(({ id }) => id)).toEqual([
      second.id,
      first.id,
    ]);
    expect(den.inbox.openProblems().map(({ key }) => key)).toEqual([
      "first",
      "second",
    ]);
  } finally {
    database.close();
    rmSync(folder, { recursive: true });
  }
});

test("the inbox pages through read and undismissed entries and keeps every filter", async () => {
  const folder = mkdtempSync(join(tmpdir(), "snakeden-inbox-"));
  const { database, den } = openDen(folder);
  try {
    const dismissed = new Set<string>();
    for (let index = 0; index < 120; index++) {
      const key = `entry:${index}`;
      const source = index % 2 === 0 ? "alerts" : "critical";
      save(den, key, 1000 + index, { source });
    }
    const read = await ask(den, "/api/notifications/read-all", "POST", {});
    expect(statusOf(read)).toBe(204);
    for (let index = 0; index < 120; index += 12) {
      const key = `entry:${index}`;
      const id = den.inbox.find(key)!.id;
      const answer = await ask(den, "/api/notifications/dismiss", "POST", {
        id,
      });
      expect(statusOf(answer)).toBe(204);
      dismissed.add(key);
    }
    save(den, "late", 5000, { source: "alerts" });

    const expected = [
      "late",
      ...Array.from(
        { length: 120 },
        (_, index) => `entry:${119 - index}`,
      ).filter((key) => !dismissed.has(key)),
    ];
    const inbox = await allPages(den, "inbox=1");
    expect(inbox.map(({ title }) => title)).toEqual(expected);
    expect(inbox.every(({ title }) => !dismissed.has(title))).toBe(true);
    expect(inbox).toHaveLength(111);
    expect(inbox.find(({ title }) => title === "entry:1")?.read).toBe(true);
    expect(inbox[0]?.read).toBe(false);

    const alerts = await allPages(den, "inbox=1&source=alerts");
    expect(alerts).toHaveLength(51);
    expect(alerts.every(({ source }) => source === "alerts")).toBe(true);
    expect(alerts.map(({ title }) => title)).toEqual(
      expected.filter((title) => {
        if (title === "late") return true;
        const index = Number(title.split(":")[1]);
        return index % 2 === 0;
      }),
    );

    expect(
      (
        await json<NotificationPage>(den, "/api/notifications?inbox=1&unread")
      ).notifications.map(({ title }) => title),
    ).toEqual(["late"]);

    const history = await allPages(den, "");
    expect(history).toHaveLength(121);
    expect(history.map(({ title }) => title)).toContain("entry:0");
  } finally {
    database.close();
    rmSync(folder, { recursive: true });
  }
});

test("clearing dismisses unloaded pages, survives a restart and leaves open problems open", async () => {
  const folder = mkdtempSync(join(tmpdir(), "snakeden-inbox-"));
  let opened = openDen(folder);
  let database = opened.database;
  let den = opened.den;
  let isOpen = true;
  const firstStop = new AbortController();
  try {
    const state = new LiveState([], []);
    const operations = new Operations(database, state);
    den.start({ state, operations }, firstStop.signal, { isWatching: false });
    save(den, "open", 1000, { source: "alerts" });
    for (let index = 1; index < 120; index++) {
      save(den, `entry:${index}`, 1000 + index, { source: "topic:backups" });
    }
    const before = state.read().notifications;
    expect(before.unread).toBe(120);

    const cleared = await ask(den, "/api/notifications/clear", "POST", {});
    expect(statusOf(cleared)).toBe(204);
    expect(state.read().notifications.unread).toBe(0);
    expect(state.read().notifications.revision).toBeGreaterThan(
      before.revision,
    );
    expect(
      (await json<NotificationPage>(den, "/api/notifications?inbox=1"))
        .notifications,
    ).toEqual([]);
    expect(den.inbox.openProblems().map(({ key }) => key)).toEqual(["open"]);
    expect(await allPages(den, "")).toHaveLength(120);
    expect(
      (await ask(den, "/api/notifications/one?id=1", "GET")) instanceof
        Response,
    ).toBe(true);

    const revision = state.read().notifications.revision;
    const again = await ask(den, "/api/notifications/clear", "POST", {});
    expect(statusOf(again)).toBe(204);
    expect(state.read().notifications.revision).toBe(revision);
    firstStop.abort();
    database.close();
    isOpen = false;

    opened = openDen(folder);
    database = opened.database;
    den = opened.den;
    isOpen = true;
    const secondStop = new AbortController();
    const secondState = new LiveState([], []);
    const secondOperations = new Operations(database, secondState);
    den.start(
      { state: secondState, operations: secondOperations },
      secondStop.signal,
      { isWatching: false },
    );
    expect(secondState.read().notifications.unread).toBe(0);
    expect(
      (await json<NotificationPage>(den, "/api/notifications?inbox=1"))
        .notifications,
    ).toEqual([]);
    const history = await allPages(den, "");
    expect(history).toHaveLength(120);
    expect(history.every(({ read }) => read)).toBe(true);
    expect(
      ((await ask(den, "/api/notifications/one?id=1", "GET")) as Response)
        .status,
    ).toBe(200);
    expect(den.inbox.openProblems().map(({ key }) => key)).toEqual(["open"]);

    save(den, "fresh", 9000, { source: "alerts" });
    expect(
      (
        await json<NotificationPage>(den, "/api/notifications?inbox=1")
      ).notifications.map(({ title }) => title),
    ).toEqual(["fresh"]);
    secondStop.abort();
  } finally {
    firstStop.abort();
    if (isOpen) database.close();
    rmSync(folder, { recursive: true });
  }
});
