import { expect, spyOn, test } from "bun:test";
import { fitApps } from "./app-reports.ts";
import type { AppReport, AppResult } from "./apps/types.ts";
import { largestMessage, parseAgentMessage } from "./protocol.ts";

const commit = "a".repeat(40);
const at = "2026-01-01T00:00:00.000Z";
const result = (action: AppResult["action"], id: string): AppResult => ({
  ...{ id, app: "wiki", action, startedAt: at, endedAt: at, succeeded: true },
  ...(action === "job" && { job: "clean" }),
});
const app = (id: string, diff: string): AppReport => ({
  id,
  about: { name: id, links: [], updates: "ask", jobs: [] },
  ...{ state: "running", services: [], files: [], snapshots: [] },
  deployed: { commit, folder: commit, at },
  changes: {
    ...{
      id: "c",
      commit,
      folder: commit,
      images: [],
      problems: [],
      mistakes: [],
    },
    files: [{ path: "compose.yaml", kind: "changed", diff }],
  },
  history: [
    ...Array.from({ length: 29 }, (_, i) => result("restart", `r${i}`)),
    result("job", "j"),
  ],
});
const now = { now: at, files: new Map(), nextRuns: [] };

test("many apps with long differences still fit into one message", () => {
  const diff = `@@ -1 +1 @@\n${'+"\t"\n'.repeat(15_000)}`;
  const names = Array.from({ length: 60 }, (_, i) => `app-${i}`);
  const apps = names.map((name) => app(name, diff));
  const state = fitApps({ ...now, apps });
  expect(state.apps.map(({ id }) => id)).toEqual(names);
  const message = parseAgentMessage({ type: "apps", apps: state });
  const size = JSON.stringify(JSON.stringify(message)).length;
  expect(size).toBeLessThan(largestMessage);

  const small = fitApps({ ...now, apps: [app("wiki", "@@ -1 +1 @@\n+\tx")] });
  expect(small.apps[0]!.changes!.files[0]!.diff).toBe("@@ -1 +1 @@\n+\tx");
  // The last run of an automation is the one that people ask about.
  expect(small.apps[0]!.history.at(-1)).toMatchObject({ job: "clean" });
  expect(small.apps[0]!.history).toHaveLength(11);
});

test("an app that says something strange doesn't cost the others", () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const strange = app("strange", "");
  strange.deployed!.at = "yesterday";
  const { deployed: _, ...rest } = strange;
  const state = fitApps({
    ...now,
    apps: [
      { ...rest, snapshots: [{ id: "../x" }] } as unknown as AppReport,
      app("wiki", ""),
    ],
  });
  expect(state.apps).toMatchObject([
    { id: "strange", problem: expect.any(String) },
    { id: "wiki" },
  ]);
  log.mockRestore();
});

test("whatever is in a file, its mistakes and automations never cost the report", () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const good = { file: "home/wiki/compose.yaml", text: "Wrong.", line: 3 };
  const state = fitApps({
    ...{ now: at, files: new Map(), apps: [app("wiki", "")] },
    mistakes: [good, { file: "a\uD800", text: "Odd" }, { ...good, line: 0.5 }],
    nextRuns: [
      { app: "wiki", job: "clean", at },
      { app: "wiki", job: "x".repeat(500), at },
    ],
  });
  expect(state.mistakes).toEqual([good]);
  expect(state.nextRuns).toHaveLength(1);
  expect(() => parseAgentMessage({ type: "apps", apps: state })).not.toThrow();
  log.mockRestore();
});
