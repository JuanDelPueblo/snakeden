import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { versionWatch } from "@/web/version-watch.ts";

beforeEach(() => void jest.useFakeTimers());
afterEach(() => void jest.useRealTimers());

/** A service worker that arrives after this many looks, if ever. */
function registration(after = Infinity) {
  const worker = {} as ServiceWorker;
  const kept = {
    looks: 0,
    waiting: null as ServiceWorker | null,
    installing: null,
    async update() {
      kept.looks += 1;
      if (kept.looks >= after) kept.waiting = worker;
      return undefined as never;
    },
  };
  return kept;
}

function watch(
  own: string | undefined,
  kept?: ReturnType<typeof registration>,
) {
  const said = { asked: 0, reloads: 0 };
  const hear = versionWatch(own, Promise.resolve(kept), {
    askWaiting: () => (said.asked += 1),
    offerReload: () => (said.reloads += 1),
  });
  return { hear, said };
}

/** Lets the time of all tries pass. */
async function pass(work: Promise<void>) {
  for (let second = 0; second < 60; second += 1) {
    for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
    jest.advanceTimersByTime(1000);
  }
  await work;
}

test("the same version, or none to compare with, starts nothing", async () => {
  const kept = registration();
  const same = watch("one", kept);
  await pass(same.hear("one"));
  const developing = watch(undefined, kept);
  await pass(developing.hear("two"));
  expect(kept.looks).toBe(0);
  expect([same.said, developing.said]).toEqual([
    { asked: 0, reloads: 0 },
    { asked: 0, reloads: 0 },
  ]);
});

test("another version is looked for until its service worker waits", async () => {
  const kept = registration(2);
  const { hear, said } = watch("one", kept);
  await pass(hear("two"));
  expect(kept.looks).toBe(2);
  expect(said).toEqual({ asked: 1, reloads: 0 });
  // The stream opens again.
  await pass(hear("two"));
  expect(kept.looks).toBe(2);
});

test("it gives up after a few looks, until the next stream", async () => {
  const kept = registration();
  const { hear, said } = watch("one", kept);
  await pass(hear("two"));
  expect(kept.looks).toBe(4);
  expect(said.asked).toBe(0);
  await pass(hear("two"));
  expect(kept.looks).toBe(8);
});

test("without a service worker, one reload is offered", async () => {
  const { hear, said } = watch("one");
  await pass(hear("two"));
  await pass(hear("two"));
  expect(said).toEqual({ asked: 0, reloads: 1 });
});
