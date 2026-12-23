/**
 * What a browser gives a page, for the demo. The app asks the den in this page in place of a server, and its
 * address stays inside the page, because the page that holds the demo has another one.
 */
import { Problem } from "@/core/drivers.ts";
import { readServed, type Served } from "./platform/bun.ts";

export const origin = "https://den.example.com";

/** The den sets its login as a cookie, and the browser keeps it from scripts. So both are done by hand. */
const cookies = new Map<string, string>();
const RealResponse = Response;
class DenResponse extends RealResponse {
  constructor(body?: BodyInit | null, options: ResponseInit = {}) {
    super(body, options);
    const headers = new Headers(options.headers);
    const type = super.headers.get("content-type");
    if (type && !headers.has("content-type")) headers.set("content-type", type);
    // The demo can start over in the same page, on top of this class.
    Object.defineProperty(this, "headers", {
      value: headers,
      configurable: true,
    });
  }
  static override json(data: unknown, options: ResponseInit = {}): Response {
    const headers = new Headers(options.headers);
    headers.set("content-type", "application/json");
    const text = withPictures(JSON.stringify(data));
    return new DenResponse(text, { ...options, headers });
  }
}

/** `scripts/build-demo.ts` has put them into the page, by their names. */
declare const demoPictures: Record<string, string>;
/** Apps have their pictures from another host, and a page of the demo may not ask it. */
const withPictures = (json: string) =>
  json.replace(
    /https:[\w./-]+\/dashboard-icons\/\w+\/([\w-]+)\.\w+/g,
    (_, name: string) => demoPictures[name] ?? "",
  );

type Line = Parameters<Served["lines"]["open"]>[0];

async function askDen(
  address: string | URL | Request,
  options: RequestInit = {},
  more: Record<string, string> = {},
  accept: (data: unknown) => void = () => {},
): Promise<Response> {
  const url = new URL(String(address), origin);
  const den = readServed();
  if (url.origin !== origin || !den) throw new TypeError("Failed to fetch");
  const request = new Request(url, options);
  const headers = new Headers(options.headers);
  headers.set("origin", origin);
  headers.set("cookie", [...cookies].map((one) => one.join("=")).join("; "));
  for (const [name, value] of Object.entries(more)) headers.set(name, value);
  Object.defineProperty(request, "headers", { value: headers });

  const gone = Promise.withResolvers<never>();
  const { signal } = options;
  const leave = () => gone.reject(signal!.reason);
  if (signal?.aborted) leave();
  signal?.addEventListener("abort", leave);
  const answer = Promise.resolve(
    den.answer(request, {
      requestIP: () => ({ address: "127.0.0.1" }),
      upgrade(_: Request, { data }: { data: unknown }) {
        accept(data);
        return true;
      },
    }),
  );
  // Whoever has left doesn't care how it ends.
  answer.catch(() => {});
  const response = await Promise.race([answer, gone.promise]);
  for (const cookie of response?.headers.getSetCookie() ?? []) {
    const [, name = "", value = ""] = /^([^=]+)=([^;]*)/.exec(cookie) ?? [];
    if (value === "") cookies.delete(name);
    else cookies.set(name, value);
  }
  return response;
}

/** The parts of an `EventSource` that the app uses. */
class DenEvents extends EventTarget {
  static readonly CLOSED = 2;
  readyState = 0;
  private readonly leaving = new AbortController();

  constructor(readonly url: string) {
    super();
    void this.read();
  }

  close(): void {
    this.readyState = 2;
    this.leaving.abort();
  }

  private async read(): Promise<void> {
    try {
      const { signal } = this.leaving;
      const response = await askDen(this.url, { signal });
      if (!response.ok) throw new Error("The den doesn't allow this.");
      this.say(new Event("open"));
      const reader = response
        .body!.pipeThrough(new TextDecoderStream())
        .getReader();
      let text = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done || signal.aborted) {
          void reader.cancel().catch(() => {});
          break;
        }
        text += value;
        const events = text.split("\n\n");
        text = events.pop()!;
        for (const event of events) {
          const [, type = "", data] = /^event: (.*)\ndata: (.*)$/.exec(event)!;
          this.say(new MessageEvent(type, { data: withPictures(data!) }));
        }
      }
    } catch {
      // The app asks why by itself.
    }
    this.say(new Event("error"));
  }

  private say(event: Event): void {
    if (this.readyState === 2) return;
    this.readyState = event.type === "error" ? 2 : 1;
    this.dispatchEvent(event);
  }
}

/** The parts of a `WebSocket` that the console of a VM uses. */
class DenLine {
  static readonly OPEN = 1;
  readyState = 0;
  binaryType = "arraybuffer";
  onmessage: (event: { data: unknown }) => void = () => {};
  onclose: () => void = () => {};
  private line: Line | undefined;

  constructor(address: string) {
    // The app says what it wants to hear only after this.
    setTimeout(() => void this.open(address));
  }

  private async open(address: string): Promise<void> {
    let data: unknown;
    await askDen(address, {}, { upgrade: "websocket" }, (given) => {
      data = given;
    }).catch(() => {});
    if (this.readyState === 3) return;
    if (!data) return this.close();
    this.readyState = 1;
    const line = {
      data,
      send: (data: string | Uint8Array) => this.onmessage({ data }),
      close: () => this.close(),
    };
    this.line = line;
    readServed()?.lines.open(line);
  }

  send(data: string | Uint8Array): void {
    if (!this.line) return;
    const given = typeof data === "string" ? data : Buffer.from(data);
    readServed()?.lines.message(this.line, given);
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    if (this.line) readServed()?.lines.close(this.line, 1000, "");
    this.onclose();
  }
}

/** A step of the history remembers its address, so Back works as anywhere. */
type Step = { address?: string } | null;
const readAddress = () => (history.state as Step)?.address;
declare global {
  /** The address of the app. "Start over" leaves it and what follows it in place. */
  var demoPlace: { address: string } | undefined;
}
const place = (globalThis.demoPlace ??= keepAddress());

/** `scripts/build-demo.ts` lets the whole demo use this as `location`. */
const denLocation = {
  origin,
  host: new URL(origin).host,
  hostname: new URL(origin).hostname,
  protocol: "https:",
  get href() {
    return new URL(place.address, origin).href;
  },
  get pathname() {
    return new URL(place.address, origin).pathname;
  },
  get search() {
    return new URL(place.address, origin).search;
  },
  get hash() {
    return new URL(place.address, origin).hash;
  },
  reload: () => dispatchEvent(new Event(startOver)),
};
/** The page that holds the demo may not allow a real reload, so the demo does the same by itself. */
export const startOver = "start-over";

function keepAddress() {
  const place = { address: readAddress() ?? "/" };
  for (const name of ["pushState", "replaceState"] as const) {
    const change = history[name].bind(history);
    history[name] = (state, unused, url) => {
      if (url) {
        const next = new URL(url, denLocation.href);
        place.address = next.pathname + next.search + next.hash;
      }
      change({ ...(state as object), address: place.address }, unused);
    };
  }
  // The first to hear of it, because everybody else asks for the address then.
  addEventListener("popstate", () => {
    const next = readAddress();
    // A link to a place on the page itself makes a step without one.
    if (next === undefined) history.replaceState(null, "");
    else place.address = next;
  });
  history.replaceState(history.state, "");
  return place;
}

/**
 * `localStorage` for the whole demo, by the same way as the location. The app would keep what the den says for
 * its next visit and for its other tabs, and here each page has a den of its own.
 */
const ownKey = "den";
const denStorage = {
  getItem: (key: string) =>
    key === ownKey ? null : window.localStorage.getItem(key),
  setItem(key: string, value: string) {
    if (key !== ownKey) window.localStorage.setItem(key, value);
  },
  removeItem(key: string) {
    if (key !== ownKey) window.localStorage.removeItem(key);
  },
};

const canNotNotify = "The demo can't send notifications.";

/** What the browser has, but not for a page inside of another one. */
function replaceDevice() {
  const define = (target: object, name: string, value: unknown) =>
    Object.defineProperty(target, name, { value, configurable: true });
  // The app would keep a copy of itself for the time without a network.
  define(navigator, "serviceWorker", {
    register: () => new Promise(() => {}),
    getRegistration: async () => undefined,
  });
  define(globalThis, "PushManager", class {});
  define(globalThis, "Notification", {
    permission: "default",
    async requestPermission() {
      throw new Problem(canNotNotify, 0);
    },
  });
  // Without this, the app would explain how to install the page that the demo is in.
  const { matchMedia } = globalThis;
  define(globalThis, "matchMedia", (query: string) =>
    matchMedia(query.replace("(display-mode: standalone)", "all")),
  );
}

/** Says why something can't work here. Everything else does. */
export function whyNotInDemo(path: string): string | undefined {
  if (path.startsWith("/api/passkeys/")) {
    return "The demo can't keep passkeys.";
  }
  return path === "/api/notifications/devices/test" ? canNotNotify : undefined;
}

Object.assign(globalThis, {
  ...{ denLocation, denStorage, fetch: askDen, Response: DenResponse },
  ...{ EventSource: DenEvents, WebSocket: DenLine },
});
replaceDevice();
