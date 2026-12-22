import { expect, type Page, test } from "@playwright/test";

export { expect, test };

/** Opens a page with a session. The login itself has its own tests. */
export async function logIn(page: Page, path = "/") {
  const { origin } = new URL(path, test.info().project.use.baseURL);
  const answer = await page.request.post(`${origin}/api/login`, {
    headers: { origin },
    data: { password: "snakeden-sample" },
  });
  expect(answer.status()).toBe(200);
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
}

export const title = (page: Page, name: string) =>
  page.getByRole("heading", { level: 1, name, exact: true });

type Say = (path: string, type: string, data: unknown) => void;

/**
 * Lets a test speak for the den. After this, `say` hands an event to the page as if the open stream at
 * that address had sent it. An "error" is what the page sees when a connection breaks. From the first
 * time on, the page hears nothing more from the real stream at that address.
 */
export async function speakForDen(page: Page) {
  await page.addInitScript(() => {
    const open: {
      source: EventSource;
      type: string;
      hear: EventListener;
    }[] = [];
    const taken = new Set<string>();
    const listen = EventSource.prototype.addEventListener;
    // The app only ever passes a function, although an object would be allowed too.
    EventSource.prototype.addEventListener = function (
      this: EventSource,
      type: string,
      hear: EventListener,
    ) {
      open.push({ source: this, type, hear });
      listen.call(this, type, (event: Event) => {
        if (!taken.has(new URL(this.url).pathname)) hear(event);
      });
    } as typeof listen;
    const say: Say = (path, type, data) => {
      taken.add(path);
      for (const one of [...open]) {
        if (one.source.readyState === EventSource.CLOSED) continue;
        if (one.type !== type || !one.source.url.includes(path)) continue;
        one.hear(new MessageEvent(type, { data: JSON.stringify(data ?? {}) }));
      }
    };
    Object.assign(globalThis, { say });
  });
  return (path: string, type: string, data?: unknown) =>
    page.evaluate(
      ([one, two, three]) =>
        (globalThis as unknown as { say: Say }).say(one, two, three),
      [path, type, data] as const,
    );
}
