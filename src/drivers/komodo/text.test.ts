import { expect, test } from "bun:test";
import { translateAlerts } from "./alerts.ts";
import { describeSchedule } from "./automations.ts";
import { usefulPart } from "./changes.ts";
import { translateSync } from "./config.ts";
import { unifiedDiff } from "../../core/unified-diff.ts";

test.each([
  ["0 0 4 * * *", "Every day at 04:00"],
  ["0 30 8 * * MON-FRI", "On weekdays at 08:30"],
  ["0 0 9 ? * MON", "Every Monday at 09:00"],
  ["0 0 9 * * 6,7", "On weekends at 09:00"],
  ["0 15 6,18 * * ?", "Every day at 06:15 and 18:15"],
  ["0 */5 * * * ?", "Every 5 minutes"],
  ["0 0 */6 * * *", "Every 6 hours"],
  ["0 0 0 1,15 * ?", "Every month on day 1 and 15 at 00:00"],
  ["*/10 * * * * *", "On its own schedule (*/10 * * * * *)"],
  ["0 0 4 * 1 *", "On its own schedule (0 0 4 * 1 *)"],
])("the schedule %s reads as %s", (cron, words) => {
  expect(describeSchedule(cron, true)).toBe(words);
});

test("an English schedule stays as it was written", () => {
  expect(describeSchedule("every day at 3am", false)).toBe("Every day at 3am");
});

test("the useful part of a log is its last different errors, without markup", () => {
  expect(
    usefulPart(
      " Image a Pulling \n Image a Error manifest for a not found\nError response from daemon: manifest for a not found\n",
    ),
  ).toBe("Image a Error manifest for a not found");
  expect(
    usefulPart(
      '<span style="color: red">ERROR</span>: Port 80 is already in use',
    ),
  ).toBe("Port 80 is already in use");
  expect(usefulPart(`error: ${"x".repeat(5000)}`).length).toBeLessThan(500);
  expect(usefulPart("")).toBe("");
});

test("a diff has hunks with context and the right line numbers", () => {
  const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  const after = before.with(1, "second").toSpliced(18, 1);
  expect(unifiedDiff(before.join("\n"), after.join("\n"))).toBe(
    `@@ -1,5 +1,5 @@
 line 1
-line 2
+second
 line 3
 line 4
 line 5
@@ -16,5 +16,4 @@
 line 16
 line 17
 line 18
-line 19
 line 20`,
  );
  expect(unifiedDiff("", "new\n")).toBe("@@ -0,0 +1,1 @@\n+new");
});

test("an app that changes and starts again is one config change, under its own name", () => {
  const toml = (name: string) => `[[stack]]\nname = "${name}"\n`;
  const { changes } = translateSync(
    {
      name: "home",
      info: {
        resource_updates: [
          {
            target: { type: "Stack", id: "6b2a0083f3da5e93ae3734d2" },
            data: {
              type: "Update",
              data: { current: "", proposed: toml("paperless") },
            },
          },
        ],
        // Komodo gives names here, not ids.
        pending_deploys: [
          { target: { type: "Stack", id: "paperless" } },
          { target: { type: "Stack", id: "media-1" } },
        ],
      },
    } as never,
    {
      machines: new Map(),
      apps: new Map([["media-1", { name: "Films" }]]),
    },
  );
  expect(changes.map(({ title }) => title)).toEqual([
    "Paperless",
    "Films starts again with its newest config",
  ]);
});

test("a secret never gets into a config change", () => {
  const proposed = `[[variable]]\nname = "TOKEN"\nvalue = "hunter2"\nis_secret = true\n`;
  const source = translateSync(
    {
      name: "home",
      info: {
        variable_updates: [
          { type: "Create", data: { name: "TOKEN", proposed } },
        ],
      },
    } as never,
    { machines: new Map(), apps: new Map() },
  );
  expect(source.changes).toEqual([
    { id: "Variable/TOKEN", kind: "add", title: "Variable TOKEN" },
  ]);
});

test("an alert says which app it is about and whether its machine is off", () => {
  const alert = (type: string, target: object, data = {}) => ({
    ts: 0,
    level: "CRITICAL",
    target,
    data: { type, data: { name: "x", ...data } },
  });
  const found = translateAlerts(
    [
      alert("ServerUnreachable", { type: "Server", id: "s1" }),
      alert("ServerCpu", { type: "Server", id: "s1" }, { percentage: 99 }),
      alert("StackUnhealthy", { type: "Stack", id: "a1" }, { server_id: "s1" }),
    ] as never,
    {
      machines: new Map([["s1", { id: "home", name: "Home server" }]]),
      apps: new Map([["a1", { id: "home/jellyfin", name: "Jellyfin" }]]),
    },
  );
  expect(found.map(({ offline, appId }) => [offline, appId])).toEqual([
    [true, undefined],
    [undefined, undefined],
    [undefined, "home/jellyfin"],
  ]);
});

test("a disk has the same size in an alert as on the page of its machine", () => {
  const alert = (type: string, total_gb: number) => ({
    ts: 0,
    level: "WARNING",
    target: { type: "Server", id: "s1" },
    data: { type, data: { used_gb: total_gb / 2, total_gb } },
  });
  const found = translateAlerts(
    [
      alert("ServerDisk", 252),
      alert("ServerDisk", 3725),
      alert("ServerMem", 32),
    ] as never,
    {
      machines: new Map([["s1", { id: "home", name: "Home server" }]]),
      apps: new Map(),
    },
  );
  expect(found.map(({ text }) => text)).toEqual([
    "50% of 271 GB is used.",
    "50% of 4 TB is used.",
    "50% of 32 GB is used.",
  ]);
});

test("config that can't be read says why, not only that it failed", () => {
  const { problem } = translateSync(
    {
      name: "home",
      info: {
        pending_error:
          "ERROR: Remote resources have errors. Cannot compute diffs.",
        remote_errors: [
          {
            path: "Failed at: Clone Repo",
            contents:
              "Cloning into '/repo-cache/home'...\nfatal: unable to access 'http://git.example.com/home/': Could not connect to server\n",
          },
        ],
      },
    } as never,
    { machines: new Map(), apps: new Map() },
  );
  expect(problem).toContain("Could not connect to server");
  expect(problem).not.toContain("Cloning into");
});
