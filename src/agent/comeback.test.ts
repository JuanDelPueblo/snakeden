import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Comeback, type ComebackOptions } from "./comeback.ts";

let folder: string;
let now: Date;
type Found = NonNullable<Awaited<ReturnType<ComebackOptions["read"]>>>;
type AppState = Found["apps"][number]["state"];
let apps: Found["apps"];
let vms: Found["vms"];

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "snakeden-comeback-"));
  now = new Date("2026-03-01T03:00:00Z");
  apps = [app("Photos"), app("Wiki")];
  vms = [{ name: "dev", autostart: true, state: "running" }];
});
afterEach(() => rmSync(folder, { recursive: true }));

function app(name: string, state: AppState = "running", more = {}) {
  const deployed = { commit: "", folder: "", at: "" };
  return { about: { name }, state, deployed, ...more } as Found["apps"][number];
}
const boot = (bootId: string, more: Partial<ComebackOptions> = {}) =>
  new Comeback({
    ...{ folder, bootId, now: () => now, everyMs: 1, patienceMs: 30 },
    read: async () => ({ apps, vms }),
    changed() {},
    ...more,
  });
const signal = new AbortController().signal;

test("the first start and a planned restart are no outage", async () => {
  const first = boot("one");
  await first.watch(signal);
  first.end(false);
  const second = boot("two");
  await second.watch(signal);
  expect(second.current()).toBeUndefined();
});

test("after a power cut, it says once that everything is back", async () => {
  boot("one");
  let looks = 0;
  const read = async () => {
    looks++;
    if (looks === 1) return undefined;
    apps[1] = app("Wiki", looks < 4 ? "starting" : "running");
    return { apps, vms };
  };
  const back = boot("two", { read, patienceMs: 5_000 });
  await back.watch(signal);
  expect(looks).toBe(4);
  const result = {
    ...{ at: now.toISOString(), cause: "cut", apps: 2, vms: 1 },
    ...{ missingApps: [], missingVms: [] },
  };
  expect(back.current()).toEqual(result as never);

  // A new version of the agent neither forgets it nor says it again.
  back.end(false);
  const updated = boot("two", { read: () => Promise.reject(new Error()) });
  await updated.watch(signal);
  expect(updated.current()).toEqual(result as never);
  now = new Date("2026-03-02T03:00:01Z");
  expect(updated.current()).toBeUndefined();
});

test("whatever doesn't run after a while is named, except what is off on purpose", async () => {
  boot("one").end(true);
  apps = [
    ...[app("Photos"), app("Wiki", "unhealthy")],
    ...[app("Old", "stopped", { stopped: true }), app("New", "missing")],
  ];
  delete apps[3]!.deployed;
  vms = [
    { name: "dev", autostart: true, state: "stopped" },
    { name: "spare", autostart: false, state: "stopped" },
  ];
  const back = boot("two");
  await back.watch(signal);
  expect(back.current()).toMatchObject({
    ...{ cause: "battery", apps: 1, vms: 0 },
    ...{ missingApps: ["Wiki"], missingVms: ["dev"] },
  });
});

test("an agent that ends while it waits goes on afterwards", async () => {
  boot("one");
  const stopping = new AbortController();
  apps = [app("Wiki", "starting")];
  const back = boot("two", { patienceMs: 5_000 });
  const watching = back.watch(stopping.signal);
  await Bun.sleep(5);
  stopping.abort();
  await watching;
  back.end(false);
  expect(back.current()).toBeUndefined();
  apps = [app("Wiki")];
  const next = boot("two");
  await next.watch(signal);
  expect(next.current()).toMatchObject({ apps: 1, missingApps: [] });
});
