import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { listenForPush } from "./push-worker.ts";
import { deviceId, type PushMessage } from "./shared.ts";

const origin = "https://den.example.com";

type Listener = (event: object) => void;
type Window = {
  url: string;
  focused: boolean;
  /** Set for a page that loaded before the worker was there. */
  uncontrolled?: boolean;
};

const listeners = new Map<string, Listener>();
let windows: Window[];
let shown: { title: string; options: Record<string, unknown> }[];
/** What the worker did, in order. */
let done: string[];
let denAnswers: boolean;
let kept: Map<string, Response>;
let tapUsed: boolean;
let current: ReturnType<typeof subscription> | null;

/** Only what the worker touches, with the browser's rules that matter here. */
const browser: Record<string, unknown> = {
  location: new URL(`${origin}/service-worker.js`),
  addEventListener: (type: string, listener: Listener) =>
    listeners.set(type, listener),
  registration: {
    async showNotification(title: string, options: Record<string, unknown>) {
      // Browsers refuse these pairs with a TypeError.
      if (options.renotify && !options.tag) throw new TypeError("No tag.");
      if (options.renotify && options.silent) throw new TypeError("Silent.");
      shown.push({ title, options });
    },
    pushManager: {
      getSubscription: async () => current,
      subscribe: async ({ applicationServerKey }: Record<string, unknown>) =>
        subscription(`new-${applicationServerKey}`),
    },
  },
  clients: {
    matchAll: async ({ includeUncontrolled = false }) =>
      windows
        .filter(({ uncontrolled }) => !uncontrolled || includeUncontrolled)
        .map((window) => ({
          ...window,
          async focus() {
            spendTap();
            done.push(`focus ${window.url}`);
          },
          async navigate(url: string) {
            if (window.uncontrolled) throw new TypeError("Not controlled.");
            done.push(`go to ${url}`);
          },
        })),
    async openWindow(url: string) {
      spendTap();
      done.push(`open ${url}`);
    },
  },
  caches: {
    open: async () => ({
      put: async (key: string, value: Response) => void kept.set(key, value),
    }),
    match: async (key: string) => kept.get(key)?.clone(),
  },
  fetch: async (path: string, init?: RequestInit) => {
    if (!denAnswers) throw new TypeError("Failed to fetch");
    if (init?.method === "POST") done.push(`post ${path} ${init.body}`);
    return Response.json({ key: "key" });
  },
};
const original = Object.keys(browser).map(
  (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
);

function subscription(name: string) {
  const endpoint = `https://push.example.com/${name}`;
  return {
    endpoint,
    options: { applicationServerKey: "old-key" },
    toJSON: () => ({ endpoint }),
    unsubscribe: async () => void done.push(`end ${name}`),
  };
}

const message: PushMessage = {
  title: "Pool needs you",
  body: "Disk 3 has errors",
  level: "critical",
  at: 1000,
  tag: "pool",
  quiet: false,
  open: "/notifications/7",
  links: [{ label: "Open report", url: "https://example.com/report" }],
  id: 7,
  unread: 2,
};

beforeAll(() => {
  Object.assign(globalThis, browser);
  listenForPush();
});
// The other test files run in the same process.
afterAll(() => {
  for (const [name, descriptor] of original) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});
beforeEach(() => {
  windows = [];
  shown = [];
  done = [];
  denAnswers = true;
  current = null;
  kept = new Map();
});

/** Runs a listener and waits for the work that it gave to the browser. */
async function send(type: string, event: object) {
  tapUsed = false;
  let work: Promise<unknown> | undefined;
  listeners.get(type)!({
    ...event,
    waitUntil: (promise: Promise<unknown>) => {
      work = promise;
    },
  });
  await work;
}

/** The browser allows one of these for each tap. */
function spendTap() {
  if (tapUsed) throw new Error("Not allowed.");
  tapUsed = true;
}

const tap = (data: unknown, action = "") =>
  send("notificationclick", {
    action,
    notification: { data, close: () => done.push("close") },
  });

test("every push shows something, also one that can't be read", async () => {
  await send("push", { data: { json: () => message } });
  await send("push", { data: { json: () => ({ ...message, quiet: true }) } });
  await send("push", {
    data: {
      json: () => {
        throw new SyntaxError("Not JSON");
      },
    },
  });
  await send("push", { data: null });
  expect(shown).toHaveLength(4);
  expect(shown[0]).toMatchObject({
    title: "Pool needs you",
    options: {
      body: "Disk 3 has errors",
      tag: "pool",
      renotify: true,
      requireInteraction: true,
      actions: [{ action: "0", title: "Open report" }],
    },
  });
  expect(shown[1]!.options).toMatchObject({ silent: true, renotify: false });
  expect(shown[2]!.title).toBe("New notification");
});

test("a tap uses an open window, and opens one if there is none", async () => {
  const read = 'post /api/notifications/read {"ids":[7]}';
  await tap(message);
  expect(done).toEqual(["close", `open ${origin}/notifications/7`, read]);

  done = [];
  windows = [
    { url: `${origin}/apps`, focused: false },
    { url: `${origin}/storage`, focused: true },
  ];
  await tap(message);
  expect(done).toEqual([
    "close",
    `focus ${origin}/storage`,
    `go to ${origin}/notifications/7`,
    read,
  ]);

  done = [];
  windows.push({ url: `${origin}/notifications/7`, focused: false });
  await tap(message);
  expect(done).toEqual(["close", `focus ${origin}/notifications/7`, read]);
});

test("a page that loaded before the worker gets company", async () => {
  windows = [{ url: `${origin}/`, focused: true, uncontrolled: true }];
  await tap(message);
  expect(done[1]).toBe(`open ${origin}/notifications/7`);
});

test("a button opens its address, and other sites get their own window", async () => {
  windows = [{ url: `${origin}/`, focused: true }];
  await tap(message, "0");
  expect(done[1]).toBe("open https://example.com/report");
});

test("a tap works while the den doesn't answer", async () => {
  denAnswers = false;
  await tap(message);
  expect(done).toEqual(["close", `open ${origin}/notifications/7`]);
});

test("the den learns the new address of a device that the browser moved", async () => {
  // A browser that says nothing about the old one, and has never said who it is.
  await send("pushsubscriptionchange", {});
  await send("pushsubscriptionchange", {
    oldSubscription: subscription("new-key"),
    newSubscription: null,
  });
  // Now the worker knows what the old one was.
  await send("pushsubscriptionchange", {});
  const bodies = done.map((entry) => JSON.parse(entry.split(" ")[2]!));
  const isRenewal = true;
  expect(bodies).toEqual([
    {
      subscription: { endpoint: "https://push.example.com/new-key" },
      isRenewal,
    },
    {
      subscription: { endpoint: "https://push.example.com/new-old-key" },
      replaces: await deviceId("https://push.example.com/new-key"),
      isRenewal,
    },
    {
      subscription: { endpoint: "https://push.example.com/new-key" },
      replaces: await deviceId("https://push.example.com/new-old-key"),
      isRenewal,
    },
  ]);
});

test("a device that moves while the den doesn't answer can still be found later", async () => {
  const move = (from: string, to: string) =>
    send("pushsubscriptionchange", {
      oldSubscription: subscription(from),
      newSubscription: subscription(to),
    });
  await move("first", "second");
  denAnswers = false;
  await move("second", "third").catch(() => {});
  denAnswers = true;
  await move("third", "fourth");
  const known = await Promise.all(
    ["first", "second"].map((name) => deviceId(subscription(name).endpoint)),
  );
  const replaced = done.map((entry) => JSON.parse(entry.split(" ")[2]!));
  expect(replaced.map(({ replaces }) => replaces)).toEqual(known);
});

test("a message about a new key subscribes again, or says what to do", async () => {
  const data = {
    json: () => ({ ...message, title: "Open SnakeDen", hasNewKey: true }),
  };
  current = subscription("old");
  denAnswers = false;
  await send("push", { data });
  // It keeps the one that it has, so that the app can continue it.
  expect(done).toEqual([]);
  expect(shown[0]!.title).toBe("Open SnakeDen");

  denAnswers = true;
  await send("push", { data });
  expect(done).toEqual([
    "end old",
    `post /api/notifications/devices ${JSON.stringify({
      subscription: { endpoint: "https://push.example.com/new-key" },
      replaces: await deviceId("https://push.example.com/old"),
      isRenewal: true,
    })}`,
  ]);
  expect(shown[1]!.title).toBe("Notifications have a new key");
});
