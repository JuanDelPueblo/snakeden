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
  ["0 */1 * * * *", "Every minute"],
  ["0 1 */1 * * *", "Every hour, 1 minute past"],
  ["0 5 * * * *", "Every hour, 5 minutes past"],
  ["0 0 0 1,15 * ?", "Every month on day 1 and 15 at 00:00"],
  ["*/10 * * * * *", "On its own schedule (*/10 * * * * *)"],
  ["0 0 4 * 1 *", "On its own schedule (0 0 4 * 1 *)"],
])("the schedule %s reads as %s", (cron, words) => {
  expect(describeSchedule(cron, true)).toBe(words);
});

test("an English schedule stays as it was written", () => {
  expect(describeSchedule("every day at 3am", false)).toBe("Every day at 3am");
});

test.each([
  [
    `/etc/komodo/stacks/notes/.env: line 2: unterminated quoted value 'hunter2`,
    "/etc/komodo/stacks/notes/.env: line 2: unterminated quoted value [hidden]",
  ],
  [
    `/etc/komodo/stacks/notes/.env: line 1: unexpected character "/" in variable name "x/hunter2'"`,
    `/etc/komodo/stacks/notes/.env: line 1: unexpected character "/" in variable name [hidden]`,
  ],
  [
    `/etc/komodo/stacks/notes/.env: Invalid template: "hunter2\${x"`,
    "/etc/komodo/stacks/notes/.env: Invalid template: [hidden]",
  ],
])("a mistake in an environment is told without its value: %s", (log, told) => {
  expect(usefulPart(`failed to read ${log}\n`)).toBe(`failed to read ${told}`);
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

test("a variable keeps the name that it has in Git", () => {
  const toml = (value: string) =>
    `[[variable]]\nname = "APP_VERSION"\nvalue = "${value}"\n`;
  const { changes } = translateSync(
    {
      name: "home",
      info: {
        variable_updates: [
          { type: "Update", data: { current: toml("1"), proposed: toml("2") } },
        ],
      },
    } as never,
    { machines: new Map(), apps: new Map() },
  );
  expect(changes.map(({ title }) => title)).toEqual(["Variable APP_VERSION"]);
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

test("a secret stays out of a config change that makes it an open value", () => {
  const current = `[[variable]]\nname = "TOKEN"\nvalue = "hunter2"\nis_secret = true\n`;
  const proposed = `[[variable]]\nname = "TOKEN"\nis_secret = false\n`;
  const source = translateSync(
    {
      name: "home",
      info: {
        variable_updates: [{ type: "Update", data: { current, proposed } }],
      },
    } as never,
    { machines: new Map(), apps: new Map() },
  );
  expect(source.changes).toEqual([
    { id: "Variable/TOKEN", kind: "change", title: "Variable TOKEN" },
  ]);
});

test("values that only Komodo has don't get into a config change", () => {
  const stack = `[[stack]]\nname = "notes"\n[stack.config]\n`;
  const current = `${stack}branch = "old"
webhook_secret = "hunter2"
file_contents = """
services:
  notes:
    image: example:1
    environment:
      API_KEY: hunter2
"""
environment = """
SAME=1
LEVEL=info
A="""
# OLD=hunter2
environment = """
  PASSWORD: 'hunter2'
CERT="-----BEGIN
hunter2==
"
"""
`;
  const proposed = `${stack}branch = "new"
file_contents = """
services:
  notes:
    image: example:2
"""
environment = """
SAME=1
LEVEL=debug
"""
`;
  const { changes } = translateSync(
    {
      name: "home",
      info: {
        resource_updates: [
          {
            target: { type: "Stack", id: "1" },
            data: { type: "Update", data: { current, proposed } },
          },
        ],
      },
    } as never,
    { machines: new Map(), apps: new Map() },
  );
  const lines = changes[0]?.diff?.split("\n");
  expect(changes[0]?.diff).not.toContain("hunter2");
  expect(lines).toContain('-branch = "old"');
  expect(lines).toContain("-webhook_secret = [hidden]");
  expect(lines).toContain("-    image: example:1");
  expect(lines).toContain("-      API_KEY: [hidden]");
  expect(lines).toContain(" SAME=1");
  expect(lines).toContain("-LEVEL=[hidden]");
  expect(lines).toContain("+LEVEL=debug");
  expect(lines).toContain("-  PASSWORD: [hidden]");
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
      apps: new Map([["a1", appWith("Jellyfin", ["server"])]]),
    },
  );
  expect(found.map(({ offline, appId }) => [offline, appId])).toEqual([
    [true, undefined],
    [undefined, undefined],
    [undefined, "home/jellyfin"],
  ]);
});

test("an alert names the part that isn't healthy, if the app has others", () => {
  const titleOf = (app: string, parts: string[], unhealthy: string[]) =>
    translateAlerts(
      [
        {
          ts: 0,
          level: "WARNING",
          target: { type: "Stack", id: "a1" },
          data: {
            type: "StackUnhealthy",
            data: { name: "x", services: unhealthy },
          },
        },
      ] as never,
      {
        machines: new Map(),
        apps: new Map([["a1", appWith(app, parts)]]),
      },
    )[0]?.title;
  expect(titleOf("Photos", ["web"], ["web"])).toBe("Photos isn't healthy");
  expect(titleOf("Photos", ["photos", "db"], ["photos"])).toBe(
    "Photos isn't healthy",
  );
  expect(titleOf("Photos", ["web", "db"], ["db"])).toBe(
    "Db in Photos isn't healthy",
  );
  expect(titleOf("Photos", ["web", "db"], ["web", "db"])).toBe(
    "Photos isn't healthy",
  );
});

function appWith(name: string, parts: string[]) {
  return {
    id: `home/${name.toLowerCase()}`,
    name,
    links: [],
    services: parts.map((part) => ({
      name: part,
      image: "example",
      state: "running" as const,
    })),
  };
}

test("an alert about a machine says in its title how full or busy it is", () => {
  const alert = (type: string, data: object) => ({
    ts: 0,
    level: "WARNING",
    target: { type: "Server", id: "s1" },
    data: { type, data },
  });
  const found = translateAlerts(
    [
      alert("ServerDisk", { used_gb: 900, total_gb: 1000 }),
      alert("ServerMem", { used_gb: 30, total_gb: 32 }),
      alert("ServerCpu", { percentage: 97.4 }),
    ] as never,
    {
      machines: new Map([["s1", { id: "home", name: "Home server" }]]),
      apps: new Map(),
    },
  );
  expect(found.map(({ title }) => title)).toEqual([
    "The disk in Home server is 90% full",
    "Home server is using 94% of its memory",
    "Home server is using 97% of its processor",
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

test("a password that was typed into Komodo is hidden on both sides of a change", () => {
  const stack = (level: string, pin: string, extra = "") => `[[stack]]
name = "notes"
[stack.config]
webhook_secret = "same-secret"
environment = """
LEVEL=${level}
PIN=${pin}
${extra}"""
`;
  const translate = (proposed: string, config: object) =>
    translateSync(
      {
        name: "home",
        config,
        info: {
          resource_updates: [
            {
              target: { type: "Stack", id: "1" },
              data: {
                type: "Update",
                data: { current: stack("info", "old-pin"), proposed },
              },
            },
          ],
          pending_error: "",
        },
      } as never,
      { machines: new Map(), apps: new Map() },
    ).changes[0]!;
  const next = stack("info", "new-pin", "TOKEN=new-token\n");
  for (const config of [
    { file_contents: "x" },
    { files_on_host: true, repo: "me/homelab" },
  ]) {
    const { diff, id } = translate(next, config);
    const lines = diff!.split("\n");
    expect(diff).not.toMatch(/old-pin|new-pin|new-token|same-secret|info/);
    expect(lines).toContain(" LEVEL=[hidden]");
    expect(lines).toContain("-PIN=[hidden]");
    expect(lines).toContain("+PIN=[new value hidden]");
    expect(lines).toContain("+TOKEN=[new value hidden]");
    // Nobody agrees to another value, although it looks the same.
    const other = stack("info", "other-pin", "TOKEN=new-token\n");
    expect(translate(other, config).diff).toBe(diff);
    expect(translate(other, config).id).not.toBe(id);
    expect(translate(next, config).id).toBe(id);
  }
  // What Git has can be read there too.
  for (const config of [{ repo: "me/homelab" }, { linked_repo: "config" }]) {
    expect(translate(next, config).diff).toContain("+PIN=new-pin");
  }

  // The reader of such a text quotes the line that it can't read.
  const { problem } = translateSync(
    {
      name: "home",
      config: { file_contents: "x" },
      info: { pending_error: 'TOML parse error: password = "new-pin' },
    } as never,
    { machines: new Map(), apps: new Map() },
  );
  expect(problem).toBe(
    "The config couldn't be read. Open Home in Komodo to see why.",
  );
});
