import { expect, test } from "bun:test";
import type { App, Connection } from "@/core/types.ts";
import { keepKnown } from "@/web/live.ts";

const app = { id: "home-server/jellyfin" } as App;
const connection = (
  state: Connection["state"],
  answeredAt?: string,
): Connection => ({ id: "komodo", name: "Apps", state, answeredAt });
const now = new Date().toISOString();

test("a den that has just started doesn't empty the screen", () => {
  const next = { connections: [connection("connecting")], apps: [] };
  expect(keepKnown(next, { apps: [app] }).apps).toEqual([app]);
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
