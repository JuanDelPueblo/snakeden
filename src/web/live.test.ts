import { expect, test } from "bun:test";
import type { Alert, App, Connection } from "@/core/types.ts";
import { keepKnown, keepSame } from "@/web/live.ts";

const app = { id: "home-server/jellyfin" } as App;
const connection = (
  state: Connection["state"],
  answeredAt?: string,
): Connection => ({ id: "apps", name: "Apps", state, answeredAt });
const now = new Date().toISOString();

test("a den that has just started doesn't empty the screen", () => {
  const next = { connections: [connection("connecting")], apps: [] };
  expect(keepKnown(next, { apps: [app] }).apps).toEqual([app]);
});

test("the last entry can go while another system hasn't answered yet", () => {
  const next = { connections: [connection("connecting")], apps: [] };
  const filled = new Set(["apps"]);
  expect(keepKnown(next, { apps: [app] }, filled).apps).toEqual([]);
});

test("a list is unknown, not empty, until its system has answered", () => {
  const next = { connections: [connection("connecting")], apps: [] };
  expect(keepKnown(next, {}).apps).toBeUndefined();
});

test("a list is empty once every system has answered", () => {
  const next = { connections: [connection("connected", now)], apps: [] };
  expect(keepKnown(next, { apps: [app] }).apps).toEqual([]);
});

test("a system that never answered doesn't leave the screen loading", () => {
  const next = { connections: [connection("failed")], apps: [] };
  expect(keepKnown(next, {}).apps).toEqual([]);
});

test("an alert goes away when its system says so, whatever the others do", () => {
  const alert = (source: string) => ({ id: source, source }) as Alert;
  const before = { alerts: [alert("apps"), alert("ntfy")] };
  const answered = connection("connected", now);
  for (const state of ["failed", "connecting"] as const) {
    const other = { ...connection(state), id: "ntfy" };
    const next = { connections: [answered, other], alerts: [] };
    expect(keepKnown(next, before).alerts).toEqual([alert("ntfy")]);
  }
});

test("only what changed in a list is a new object", () => {
  const entry = (name: string, state = "running") =>
    ({ id: `home-server/${name}`, state }) as App;
  const before = { apps: [entry("films"), entry("music")] };
  const same = keepSame({ apps: [entry("films"), entry("music")] }, before);
  expect(same.apps).toBe(before.apps);

  const next = [entry("books"), entry("films"), entry("music", "stopped")];
  const { apps } = keepSame({ apps: next }, before);
  expect(apps).toEqual(next);
  expect(apps?.[1]).toBe(before.apps[0]!);

  const fewer = keepSame({ apps: [entry("films")] }, before);
  expect(fewer.apps).toEqual([entry("films")]);
  expect(keepSame({ apps: next }, {}).apps).toEqual(next);
});
