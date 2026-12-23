import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Operations } from "../../core/operations.ts";
import { LiveState } from "../../core/state.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import { isPushService } from "./endpoint.ts";
import { fakePushService } from "./fake-push-service.ts";
import type { NewEntry } from "./inbox.ts";
import { fakeTopics } from "./fake-topics.ts";
import { Notifications } from "./notifications.ts";
import { deviceId } from "./shared.ts";
import { vapidKeys } from "./vapid.ts";

const folder = mkdtempSync(join(tmpdir(), "snakeden-push-"));
const service = fakePushService();
let database: Database;
let den: Notifications;
let stopping: AbortController;
let state: LiveState;
/** What the den does every few seconds. */
let look: () => void;

beforeEach(() => {
  database = openTestDatabase();
  service.deliveries.length = 0;
  service.answers.clear();
  startDen();
});
afterEach(() => stopping.abort());
afterAll(async () => {
  await service.stop();
  rmSync(folder, { recursive: true });
});

function startDen() {
  stopping = new AbortController();
  den = new Notifications({
    database,
    folder,
    url: new URL("https://den.example.com"),
    isPushService: service.isPushService,
  });
  state = new LiveState([], []);
  const operations = new Operations(database, state);
  const interval = spyOn(globalThis, "setInterval");
  den.start({ state, operations }, stopping.signal, {
    messages: { driver: fakeTopics().driver, topics: ["backups"] },
  });
  look = interval.mock.calls[0]![0] as () => void;
  interval.mockRestore();
}

function entry(more: Partial<NewEntry> = {}): NewEntry {
  return {
    key: "alert:nas pool",
    source: "alerts",
    level: "warning",
    title: "A pool needs you",
    at: Date.now(),
    ...more,
  };
}

async function until(check: () => unknown) {
  for (let turn = 0; !check(); turn++) {
    if (turn > 300) throw new Error("It didn't happen.");
    await Bun.sleep(10);
  }
}

type Job = { attempts: number };
const waiting = () => database.query("SELECT * FROM push_queue").all();
const titles = () => service.deliveries.map(({ message }) => message.title);

test("a device can read what the den encrypts and signs", async () => {
  const device = await den.push.register(
    service.subscribe("phone"),
    "Chrome on Android",
  );
  den.inbox.save(
    entry({
      text: "Disk “3” failed 🔥",
      level: "critical",
      source: "critical",
      links: [{ label: "Open", url: "https://example.com" }],
    }),
    "loud",
  );
  await until(() => service.deliveries.length === 1);

  const { message, headers } = service.deliveries[0]!;
  expect(message).toMatchObject({
    title: "A pool needs you",
    body: "Disk “3” failed 🔥",
    level: "critical",
    tag: "alert:nas pool",
    open: "/notifications/1",
    links: [{ label: "Open", url: "https://example.com" }],
    quiet: false,
    unread: 1,
  });
  expect(headers.get("urgency")).toBe("high");
  expect(Number(headers.get("ttl"))).toBeWithin(259_190, 259_201);
  expect(headers.get("topic")).toMatch(/^[\w-]{32}$/);
  await until(() => waiting().length === 0);
  expect(den.push.devices()).toEqual([device]);

  den.inbox.resolve("alert:nas pool", Date.now(), "quiet");
  await until(() => service.deliveries.length === 2);
  const second = service.deliveries[1]!;
  expect(second.message).toMatchObject({
    title: "Resolved: A pool needs you",
    tag: message.tag,
    quiet: true,
    unread: 0,
  });
  expect(second.headers.get("topic")).toBe(headers.get("topic"));
});

test("a message survives a failure and a restart, and then tells the newest", async () => {
  await den.push.register(service.subscribe("phone"), "Phone");
  let calls = 0;
  service.answers.set("phone", () => {
    calls += 1;
    return new Response(null, { status: 503 });
  });
  den.inbox.save(entry(), "loud");
  den.inbox.save(entry({ key: "read-elsewhere", title: "Seen" }), "loud");
  await until(() => calls === 2);
  await until(() => waiting().every((job) => (job as Job).attempts === 1));
  stopping.abort();

  service.answers.clear();
  database.run("UPDATE push_queue SET due_at = 0");
  startDen();
  den.inbox.markKeyRead("read-elsewhere");
  den.inbox.save(entry({ title: "The pool has failed" }), "quiet");
  await until(() => waiting().length === 0);
  expect(titles()).toEqual(["The pool has failed"]);
  // The first message never made a sound, so this one does.
  expect(service.deliveries[0]!.message.quiet).toBe(false);
});

test("a full disk doesn't send a message again and again", async () => {
  await den.push.register(service.subscribe("phone"), "Phone");
  database.run(
    `CREATE TEMP TRIGGER full BEFORE DELETE ON push_queue
    BEGIN SELECT RAISE(ABORT, 'full'); END`,
  );
  const log = spyOn(console, "error").mockImplementation(() => {});
  const { sleep } = Bun;
  const pause = spyOn(Bun, "sleep").mockImplementation(() => sleep(1));
  den.inbox.save(entry(), "loud");
  await until(() => log.mock.calls.length >= 3);
  log.mockRestore();
  pause.mockRestore();
  expect(titles()).toEqual(["A pool needs you"]);

  database.run("DROP TRIGGER full");
  den.inbox.save(entry({ title: "The pool has failed" }), "loud");
  await until(() => waiting().length === 0);
  expect(titles()).toEqual(["A pool needs you", "The pool has failed"]);
});

test("devices and screens hear about a full disk, although nothing can be saved", async () => {
  await den.push.register(service.subscribe("phone"), "Phone");
  await den.push.register(service.subscribe("laptop"), "Laptop");
  service.answers.set("laptop", () => new Response(null, { status: 503 }));
  const log = spyOn(console, "error").mockImplementation(() => {});
  const full = () => {
    throw Object.assign(new Error("full"), { code: "SQLITE_FULL" });
  };
  const checkSaving = spyOn(den.inbox, "checkSaving").mockImplementation(full);
  const openProblems = spyOn(den.inbox, "openProblems").mockImplementation(
    full,
  );
  const shown = () => state.read().notifications.diskIsFull;
  look();
  expect(shown()).toBe(true);
  await until(() => titles().length === 1);
  await Bun.sleep(20);

  // One device had no internet. Nobody hears it twice, also when there is no other news anymore.
  service.answers.clear();
  openProblems.mockRestore();
  look();
  await until(() => titles().length === 2);
  await Bun.sleep(20);
  look();
  await Bun.sleep(20);
  expect(titles()).toEqual(Array(2).fill("SnakeDen's disk is full"));
  expect(shown()).toBe(true);

  checkSaving.mockRestore();
  look();
  // A disk that is almost full goes back and forth.
  expect(shown()).toBe(true);
  setSystemTime(Date.now() + 31_000);
  look();
  setSystemTime();
  expect(shown()).toBeUndefined();
  await until(() => titles().length === 4);
  expect(titles().slice(2)).toEqual(
    Array(2).fill("Resolved: SnakeDen's disk is full"),
  );
  log.mockRestore();
});

test("a database that another program holds for long doesn't end the queue", async () => {
  await den.push.register(service.subscribe("phone"), "Phone");
  const log = spyOn(console, "error").mockImplementation(() => {});
  const { setTimeout } = globalThis;
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
    run: () => void,
  ) => setTimeout(run, 1)) as typeof globalThis.setTimeout);
  den.inbox.save(entry(), "loud");
  const locked = spyOn(database, "query").mockImplementation(() => {
    throw new Error("database is locked");
  });
  const { sleep } = Bun;
  const pause = spyOn(Bun, "sleep").mockImplementation(() => sleep(1));
  await until(() => log.mock.calls.length >= 3);
  locked.mockRestore();
  pause.mockRestore();
  await until(() => titles().length === 1);
  timers.mockRestore();
  log.mockRestore();
});

test("news that couldn't be queued for the devices is still news later", async () => {
  await den.push.register(service.subscribe("phone"), "Phone");
  const fill = `CREATE TEMP TRIGGER full BEFORE INSERT ON push_queue
    BEGIN SELECT RAISE(ABORT, 'full'); END`;
  database.run(fill);
  expect(() => den.inbox.save(entry(), "loud")).toThrow("full");
  // The watcher tells about every problem that isn't in the inbox.
  expect(den.inbox.openProblems()).toEqual([]);

  database.run("DROP TRIGGER full");
  den.inbox.save(entry(), "loud");
  await until(() => waiting().length === 0);
  database.run(fill);
  expect(() => den.inbox.resolve(entry().key, 1, "loud")).toThrow("full");
  expect(den.inbox.openProblems()).toHaveLength(1);
});

test("a clock that was wrong for a while doesn't keep the den busy", async () => {
  await den.push.register(service.subscribe("phone"), "Phone");
  service.answers.set("phone", () => new Response(null, { status: 503 }));
  den.inbox.save(entry(), "loud");
  await until(() => waiting().some((job) => (job as Job).attempts === 1));
  stopping.abort();

  // The clock was two months ahead until the restart.
  const ahead = 60 * 24 * 60 * 60 * 1000;
  database.query("UPDATE push_queue SET due_at = due_at + ?").run(ahead);
  service.answers.clear();
  const timers = spyOn(globalThis, "setTimeout");
  startDen();
  await Bun.sleep(50);
  const count = timers.mock.calls.length;
  timers.mockRestore();
  expect(count).toBeLessThan(5);

  await until(() => waiting().length === 0);
  expect(titles()).toEqual(["A pool needs you"]);
});

test("a device whose subscription ended stays in the list and gets nothing more", async () => {
  const phone = await den.push.register(service.subscribe("phone"), "Phone");
  await den.push.register(service.subscribe("laptop"), "Laptop");
  let calls = 0;
  service.answers.set("phone", () => {
    calls += 1;
    return new Response(null, { status: 410 });
  });
  den.inbox.save(entry(), "loud");
  await until(() => waiting().length === 0);
  expect(den.push.devices()).toMatchObject([
    { name: "Phone", ended: true },
    { name: "Laptop" },
  ]);
  expect(den.push.devices()[1]!.ended).toBeUndefined();

  den.inbox.save(entry({ title: "The pool has failed" }), "loud");
  await until(() => service.deliveries.length === 2 && waiting().length === 0);
  await expect(den.push.test(phone.id)).rejects.toThrow("no longer accepts");
  expect(calls).toBe(1);
  expect(service.deliveries.map(({ device }) => device)).toEqual([
    "laptop",
    "laptop",
  ]);

  // Turned on again there, it goes on under its name.
  const next = service.subscribe("phone-2");
  await den.push.register(next, "Chrome on Android", phone.id);
  expect(den.push.devices().map(({ name }) => name)).toEqual([
    "Phone",
    "Laptop",
  ]);
  expect(den.push.devices()[0]!.ended).toBeUndefined();
  await den.push.test(await deviceId(next.endpoint));
  expect(service.deliveries.at(-1)!.device).toBe("phone-2");
});

test("a refused message is not sent again and shows on the device", async () => {
  const { id } = await den.push.register(service.subscribe("phone"), "Phone");
  let calls = 0;
  service.answers.set("phone", () => {
    calls += 1;
    return new Response("wrong key", { status: 403 });
  });
  den.inbox.save(entry(), "loud");
  await until(() => waiting().length === 0);
  expect(calls).toBe(1);
  expect(den.push.devices()[0]!.problem).toBeString();

  service.answers.clear();
  await den.push.test(id);
  expect(titles()).toEqual(["Test notification"]);
  expect(den.push.devices()[0]!.problem).toBeUndefined();
});

test("the switches of sources and devices keep news in the inbox", async () => {
  const phone = await den.push.register(service.subscribe("phone"), "Phone");
  await den.push.register(service.subscribe("laptop"), "Laptop");
  den.push.change(phone.id, { push: false });
  den.sources.setPush("topic:backups", false);
  const event = {
    topic: "backups",
    id: "a",
    kind: "message" as const,
    message: {
      at: new Date().toISOString(),
      level: "info" as const,
      silent: false,
      text: "Done",
      tags: [],
      links: [],
    },
  };
  den.receive(event);
  den.sources.setPush("topic:backups", true);
  den.receive({ ...event, id: "b", old: true });
  den.receive({ ...event, id: "c" });
  await until(() => service.deliveries.length > 0 && waiting().length === 0);
  expect(service.deliveries).toHaveLength(1);
  expect(service.deliveries[0]).toMatchObject({
    device: "laptop",
    message: { title: "backups", body: "Done", tag: "topic:backups c" },
  });
  const { notifications } = den.inbox.page({ source: "topic:backups" });
  expect(notifications.map(({ read }) => read)).toEqual([false, true, false]);
});

test("a renewed subscription keeps the name and the switch of its device", async () => {
  const first = service.subscribe("phone");
  const { id } = await den.push.register(first, "Chrome on Android");
  den.push.change(id, { name: "My phone", push: false });
  await den.push.register(first, "Chrome on Android");
  const next = service.subscribe("phone-2");
  const device = await den.push.register(next, "Chrome on Android", id);
  expect(device).toMatchObject({
    id: await deviceId(next.endpoint),
    name: "My phone",
    push: false,
  });
  expect(den.push.devices()).toHaveLength(1);
});

test("a device that someone removed comes back only when a person wants it", async () => {
  const first = service.subscribe("phone");
  const { id } = await den.push.register(first, "Phone");
  den.push.remove(id);
  const next = service.subscribe("phone-2");
  // The browser changed the subscription by itself.
  await expect(den.push.register(next, "Phone", id, true)).rejects.toThrow(
    "isn't in the list anymore",
  );
  expect(den.push.devices()).toEqual([]);
  await den.push.register(next, "Phone", id);
  expect(den.push.devices()).toHaveLength(1);
  // The browser can say it twice.
  await den.push.register(next, "Phone", id, true);
  expect(den.push.devices()).toHaveLength(1);
});

test("a new key ends the old one, and what comes until a device has it waits", async () => {
  const phone = service.subscribe("phone");
  const { id } = await den.push.register(phone, "My phone");
  const before = { ...den.keys };
  den.renewKeys();
  expect(den.keys.publicKey).not.toBe(before.publicKey);
  expect(vapidKeys(folder)).toEqual(den.keys);
  // The browser takes this one only because the old key has signed it.
  await until(() => service.deliveries.length === 1);
  const [last] = service.deliveries;
  expect(last!.message).toMatchObject({
    ...{ title: "Open SnakeDen on this device", hasNewKey: true },
  });
  expect(last!.headers.get("authorization")).toContain(before.publicKey);
  expect(den.push.devices()).toMatchObject([
    { id, problem: "Open SnakeDen on this device to get notifications again." },
  ]);

  service.answers.set("phone", () => new Response("", { status: 403 }));
  den.inbox.save(entry(), "loud");
  const waiting = () =>
    database.query("SELECT attempts FROM push_queue").all() as {
      attempts: number;
    }[];
  await until(() => waiting()[0]?.attempts === 1);
  const next = service.subscribe("phone-2");
  await den.push.register(next, "My phone", id, true);
  expect(den.push.devices()).toMatchObject([{ name: "My phone" }]);
  expect(den.push.devices()[0]).not.toHaveProperty(
    "problem",
    expect.anything(),
  );
  await until(() => service.deliveries.length === 2);
  const [, first] = service.deliveries;
  expect(first!.message.title).toBe("A pool needs you");
  expect(first!.headers.get("authorization")).toContain(den.keys.publicKey);
});

test("a push service that doesn't answer holds up nobody else", async () => {
  service.answers.set("old", () => new Promise(() => {}));
  await den.push.register(service.subscribe("old"), "Old laptop");
  await den.push.register(service.subscribe("phone"), "Phone");
  for (let count = 0; count < 20; count++) {
    den.inbox.save(entry({ key: `alert:nas ${count}` }), "loud");
  }
  await until(() => service.deliveries.length === 20);
  den.inbox.save(entry({ title: "The pool has failed" }), "loud");
  await until(() => titles().includes("The pool has failed"));
});

test("what waits for the devices is dropped when its source is switched off", async () => {
  await den.push.register(service.subscribe("phone"), "Phone");
  service.answers.set("phone", () => new Response(null, { status: 503 }));
  den.inbox.save(entry(), "loud");
  await until(() => waiting().some((job) => (job as Job).attempts === 1));
  den.sources.setPush("alerts", false);
  service.answers.clear();
  database.run("UPDATE push_queue SET due_at = 0");
  den.inbox.save(entry({ key: "machine:nas", source: "machines" }), "loud");
  await until(() => waiting().length === 0);
  expect(service.deliveries.map(({ message }) => message.tag)).toEqual([
    "machine:nas",
  ]);
});

test("only the push services of browsers are accepted", async () => {
  for (const endpoint of [
    "https://fcm.googleapis.com/fcm/send/abc:def",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://wns2-par02p.notify.windows.com/w/?token=abc",
    "https://web.push.apple.com/abc",
  ]) {
    expect([endpoint, isPushService(endpoint)]).toEqual([endpoint, true]);
  }
  for (const endpoint of [
    "http://fcm.googleapis.com/fcm/send/abc",
    "https://192.0.2.1/abc",
    "https://localhost/abc",
    "https://fcm.googleapis.com.example.com/abc",
    "https://fcm.googleapis.com@192.0.2.1/abc",
    "https://192.0.2.1#fcm.googleapis.com",
    "https://192.0.2.1\\.notify.windows.com/abc",
    "https://fcm.googleapis.com:8443/abc",
    "https://examplenotify.windows.com/abc",
    "https://fcm.googleapis.com./abc",
    "file:///etc/passwd",
    "",
  ]) {
    expect([endpoint, isPushService(endpoint)]).toEqual([endpoint, false]);
  }
  const elsewhere = {
    ...service.subscribe("x"),
    endpoint: "http://192.0.2.1/",
  };
  await expect(den.push.register(elsewhere, "x")).rejects.toThrow("Use Chrome");
  const broken = service.subscribe("x");
  broken.keys.p256dh = Buffer.alloc(65, 4).toString("base64url");
  await expect(den.push.register(broken, "x")).rejects.toThrow("can't be used");
  expect(den.push.devices()).toEqual([]);
});

test("a push service can't send the den to another address", async () => {
  let visits = 0;
  using elsewhere = Bun.serve({
    port: 0,
    fetch() {
      visits += 1;
      return new Response();
    },
  });
  const { id } = await den.push.register(service.subscribe("phone"), "Phone");
  service.answers.set("phone", () => Response.redirect(elsewhere.url.href));
  await expect(den.push.test(id)).rejects.toThrow("refused");
  expect(visits).toBe(0);
});

test("the key pair stays the same, is private, and is never replaced silently", async () => {
  const path = join(folder, "vapid.json");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(vapidKeys(folder)).toEqual(den.keys);
  const other = mkdtempSync(join(tmpdir(), "snakeden-keys-"));
  await Bun.write(
    join(other, "vapid.json"),
    JSON.stringify({ ...den.keys, publicKey: "x" }),
  );
  expect(() => vapidKeys(other)).toThrow("damaged");
  rmSync(other, { recursive: true });
});
