import { expect, test } from "bun:test";
import type { AppsState, ReportedApp } from "../../agent/protocol.ts";
import { alertsOf } from "./alerts.ts";
import { describeApps, type Place } from "./apps.ts";
import { reportOf } from "./fake-agent.ts";
import { describeSchedule } from "../../config/schedule-words.ts";

const place: Place = {
  machine: { id: "home", name: "Home" },
  repo: "Sam/config",
  hasDen: true,
};
const commit = "a".repeat(40);
const at = "2026-01-01T00:00:00.000Z";

const app = (change: Partial<ReportedApp> = {}): ReportedApp => ({
  id: "wiki",
  about: { name: "Wiki", links: [], updates: "ask", jobs: [] },
  state: "running",
  services: [
    {
      ...{ name: "web", role: "service", image: "wiki:1.0.0" },
      state: "running",
    },
  ],
  deployed: { commit, folder: "before", at },
  files: [{ path: "compose.yaml", id: "b".repeat(40) }],
  ...{ snapshots: [], history: [] },
  ...change,
});
const describe = (one: ReportedApp, state: Partial<AppsState> = {}) =>
  describeApps(place, { now: at, nextRuns: [], ...state, apps: [one] }, []);
const changes = (diff: string, more = {}): ReportedApp["changes"] => ({
  ...{ id: "difference", commit, folder: "after", problems: [] },
  images: [{ service: "web", from: "wiki:1.0.0", to: "wiki:1.1.0" }],
  files: [{ path: "compose.yaml", kind: "changed", diff }],
  ...more,
});

test("SnakeDen never offers to stop itself or what leads to it", () => {
  const withImage = (image: string) => {
    const [service] = app().services;
    return describe(app({ services: [{ ...service!, image }] })).apps![0]!;
  };
  for (const image of [
    "ghcr.io/juandelpueblo/snakeden:abc",
    "traefik:v3.7.1@sha256:0",
  ]) {
    expect(withImage(image).actions).toEqual(["restart", "update"]);
    expect(withImage(image).canRemove).toBeUndefined();
  }
  expect(withImage("wiki:1.0.0")).toMatchObject({
    actions: ["stop", "restart", "update"],
    canRemove: true,
  });
});

test("a new version in Git is told apart from other changes", () => {
  const version = "@@ -2 +2 @@\n-    image: wiki:1.0.0\n+    image: wiki:1.1.0";
  const [files] = describe(app({ changes: changes(version) })).appFiles!;
  const file = "sam/config@main:home/wiki/compose.yaml";
  expect(files).toEqual({
    ...{ appId: "home/wiki", files: [file], runs: commit },
    images: { web: "wiki:1.0.0" },
    undeployed: {
      id: "difference",
      files: [
        {
          path: "home/wiki/compose.yaml",
          url: "https://github.com/Sam/config/blob/main/home/wiki/compose.yaml",
          diff: version,
        },
      ],
      contents: { [file]: "b".repeat(40) },
      images: { web: "wiki:1.1.0" },
    },
  });
  const more = `${version}\n+    privileged: true`;
  const [others] = describe(app({ changes: changes(more) })).appFiles!;
  expect(others!.undeployed!.images).toBeUndefined();
});

test("an app that only Git has can be started, unless something speaks against it", () => {
  const missing = { state: "missing" as const, deployed: undefined };
  const good = describe(app({ ...missing, changes: changes("") }));
  expect(good.apps![0]).toMatchObject({
    ...{ state: "stopped", startInstalls: true, actions: ["start"] },
  });
  expect(good.configSources![0]!.changes).toMatchObject([
    { kind: "add", title: "Wiki on Home" },
  ]);
  const problems = ["compose.yaml, line 3: Mount a folder."];
  const bad = describe(app({ ...missing, changes: changes("", { problems }) }));
  expect(bad.apps![0]!.actions).toEqual([]);
  expect(bad.configSources![0]!.changes[0]!.problem).toBe(problems[0]!);

  const gone = describe(app({ goneFromGit: true, files: undefined }));
  expect(gone.appFiles).toEqual([]);
  expect(gone.configSources![0]!.changes).toMatchObject([{ kind: "remove" }]);
});

test("alerts name what is wrong, and leave out what somebody wanted", () => {
  const find = alertsOf("agent:home", place.machine);
  const about = (...apps: ReportedApp[]) =>
    find(reportOf(), [], false, apps).map(({ title }) => title);
  expect(about(app())).toEqual([]);
  expect(about(app({ state: "stopped", stopped: true }))).toEqual([]);
  expect(about(app({ state: "stopped" }))).toEqual(["Wiki is down"]);
  expect(about(app({ state: "unhealthy" }))).toEqual(["Wiki isn't healthy"]);
  const busy = { action: "deploy" as const, step: "", startedAt: at };
  expect(about(app({ state: "stopped", busy }))).toEqual([]);
  const problem = "Nothing is mounted at /mnt/tank, and this app needs it.";
  expect(about(app({ state: "stopped", problem }))).toEqual([
    "Wiki can't start, because /mnt/tank isn't there",
  ]);
  expect(
    find(reportOf(), [], false, [app({ state: "stopped", problem })])[0]?.text,
  ).toBe(problem);
  // Why it's down or stuck is on its page.
  const why = "One of its programs has ended.";
  expect(about(app({ state: "stopped", problem: why }))).toEqual([
    "Wiki is down",
  ]);
  expect(find(reportOf(), [], false, [app({ problem: why })])).toMatchObject([
    {
      ...{ title: "The last change of Wiki didn't finish", text: why },
      appId: "home/wiki",
    },
  ]);
  const docker = "Docker doesn't answer on this machine.";
  const silent = app({ state: "unknown", problem: docker });
  expect(about(silent, { ...silent, id: "other" })).toEqual([
    "Docker isn't running on Home",
  ]);
});

test.each([
  ["0 4 * * *", "Every day at 04:00"],
  ["30 6,18 * * *", "Every day at 06:30 and 18:30"],
  ["*/15 * * * *", "Every 15 minutes"],
  ["0 */2 * * *", "Every 2 hours"],
  ["5 * * * *", "Every hour, 5 minutes past"],
  ["0 3 * * 1-5", "On weekdays at 03:00"],
  ["0 3 * * SUN", "Every Sunday at 03:00"],
  ["0 3 * * 6-0", "On weekends at 03:00"],
  ["0 4 * * 0-7", "Every day at 04:00"],
  ["0 4 * * 1-7", "Every day at 04:00"],
  ["0 4 * * 7,0", "Every Sunday at 04:00"],
  ["*/45 * * * *", "On its own schedule (*/45 * * * *)"],
  ["*/90 * * * *", "On its own schedule (*/90 * * * *)"],
  ["0 */5 * * *", "On its own schedule (0 */5 * * *)"],
  ["0 3 1 * *", "Every month on day 1 at 03:00"],
  ["0 3 1 1 *", "On its own schedule (0 3 1 1 *)"],
  ["0 3 * * nonsense", "On its own schedule (0 3 * * nonsense)"],
])("%s is %s", (schedule, words) => {
  expect(describeSchedule(schedule)).toBe(words);
});

test("what a registry has is offered as one version, and major ones as another", () => {
  const services = [
    ["web", "ghcr.io/team/wiki:1.0.0"],
    ["worker", "ghcr.io/team/wiki:1.0.0"],
    ["database", "postgres:18.1-alpine"],
  ].map(([name, image]) => ({
    ...app().services[0]!,
    ...{ name: name!, image: image! },
  }));
  const source = "https://github.com/team/wiki";
  const [files] = describe(
    app({
      services,
      newer: [
        { image: services[0]!.image, to: "ghcr.io/team/wiki:1.1.0", source },
        { image: services[2]!.image, to: "postgres:18.2-alpine" },
        {
          ...{ image: services[2]!.image, to: "postgres:19.0-alpine" },
          step: "major",
        },
      ],
    }),
  ).appFiles!;
  const file = "sam/config@main:home/wiki/compose.yaml";
  expect(files!.found).toEqual([
    {
      ...{ app: "wiki", file, url: source, major: false },
      images: [
        ...["web", "worker"].map((service) => ({
          ...{ service, source },
          before: "ghcr.io/team/wiki:1.0.0",
          image: "ghcr.io/team/wiki:1.1.0",
        })),
        {
          ...{ service: "database", before: "postgres:18.1-alpine" },
          image: "postgres:18.2-alpine",
        },
      ],
    },
    {
      ...{ app: "wiki", file, major: true },
      url: "https://hub.docker.com/_/postgres",
      images: [
        {
          ...{ service: "database", before: "postgres:18.1-alpine" },
          image: "postgres:19.0-alpine",
        },
      ],
    },
  ]);
});

test("a reason names its service when an update has several images", () => {
  const image = (name: string) => ({
    ...app().services[0]!,
    ...{ name, image: `${name}:1.0.0` },
  });
  const newer = (...names: string[]): ReportedApp["newer"] =>
    names.map((name) => ({
      ...{ image: `${name}:1.0.0`, to: `${name}:1.1.0` },
      ...{ step: "unsure", why: `About ${name}.` },
    }));
  const whyOf = (...names: string[]) =>
    describe(app({ services: names.map(image), newer: newer(...names) }))
      .appFiles![0]!.found![0]!.why;
  expect(whyOf("web")).toEqual(["About web."]);
  expect(whyOf("web", "worker")).toEqual([
    ...["web: About web.", "worker: About worker."],
  ]);
});

test("a version belongs to the image that Git has now, and is nothing but a version", () => {
  const offer = (to: string, image = "wiki:1.0.0", more = {}) =>
    describe(app({ newer: [{ image, to }], ...more })).appFiles![0]!.found;
  expect(offer("wiki:1.1.0")).toHaveLength(1);
  for (const to of [
    "evil/wiki:1.1.0",
    "wiki",
    "wiki:1.1.0\n    privileged: true",
    "wiki:1.1.0 # x",
    "wiki:1.1.0@sha256:short",
    `wiki:1.1.0@sha256:${"a".repeat(64)}@junk`,
  ]) {
    expect(offer(to)).toBeUndefined();
  }
  // Git has moved on, and this was found for the one before.
  const later = { changes: changes("") };
  expect(offer("wiki:1.2.0", "wiki:1.0.0", later)).toBeUndefined();
  expect(offer("wiki:1.2.0", "wiki:1.1.0", later)).toHaveLength(1);
});

test("a version that is unclear is offered next to the others, and none for an app that is gone from Git", () => {
  const newer: ReportedApp["newer"] = [
    { image: "wiki:1.0.0", to: "wiki:1.1.0" },
    { image: "wiki:1.0.0", to: "wiki:1.1.0.1", step: "unsure" },
    { image: "wiki:1.0.0", to: "wiki:2.0.0", step: "major", highest: "4.0.0" },
  ];
  const [files] = describe(app({ newer })).appFiles!;
  expect(files!.found).toMatchObject([
    { major: false, images: [{ image: "wiki:1.1.0" }] },
    { major: false, unsure: true, images: [{ image: "wiki:1.1.0.1" }] },
    { major: true, highest: ["4.0.0"], images: [{ image: "wiki:2.0.0" }] },
  ]);
  const [gone] = describe(app({ newer, goneFromGit: true })).appFiles!;
  expect(gone!.found).toBeUndefined();
});

test("only a machine that knows how gets changes of automations", () => {
  const one = app({
    about: {
      ...app().about,
      jobs: [
        {
          ...{ name: "Scan", service: "run.scan", schedule: "0 4 * * *" },
          isOff: true,
        },
      ],
    },
    jobProblems: [{ job: "run.scan", text: "Nobody looks there now" }],
  });
  expect(describe(one).apps![0]!.automations).toBeUndefined();
  const automations = { timeZone: "Europe/Zurich" };
  const { apps, automations: found } = describe(one, { automations });
  expect(apps![0]!.automations).toEqual(automations);
  expect(found).toMatchObject([
    { id: "home/wiki/run.scan", isOff: true, schedule: "Every day at 04:00" },
  ]);
  expect(found![0]!.problem).toBeUndefined();
  const { deployed: _, ...notThere } = one;
  expect(describe(notThere, { automations }).apps![0]!.automations).toBe(
    undefined,
  );
});

const fromFolder = (more: Partial<ReportedApp>): ReportedApp => {
  const { services, about } = app();
  const image = "local/wiki:20261220.1";
  return app({
    about: {
      ...about,
      jobs: [
        {
          ...{ name: "Build Wiki", service: "build", schedule: "0 5 * * 0" },
          builds: { image: "local/wiki", folder: "image" },
        },
      ],
    },
    services: [{ ...services[0]!, image }],
    ...more,
  });
};

test("an image from a folder of the app is a version like any other", () => {
  const tag = "20261227.1";
  const built = [{ image: "local/wiki", tag, commit, at }];
  const told = describe(fromFolder({ built }));
  const [version] = told.appFiles![0]!.found!;
  // The same files bring a version each week, so their name says nothing about it.
  expect(version).toEqual({
    ...{ app: "wiki", file: "sam/config@main:home/wiki/compose.yaml" },
    ...{ url: "https://github.com/Sam/config/tree/main/home/wiki/image" },
    major: false,
    images: [
      {
        ...{ service: "web", before: "local/wiki:20261220.1" },
        image: `local/wiki:${tag}`,
      },
    ],
  });
  expect(told.automations).toMatchObject([
    {
      builds: { newest: tag, folder: "image" },
      schedule: describeSchedule("0 5 * * 0"),
    },
  ]);
  expect(told.automations![0]!.waitsFor).toBeUndefined();
});

test("a build runs while a change of its app waits for the image, also before the app is there", async () => {
  const now = (more: Partial<ReportedApp>) =>
    describe(fromFolder(more)).automations!.map(({ id, running, canStop }) => ({
      ...{ id, running, canStop },
    }));
  const build = { id: "home/wiki/build", canStop: true };
  const building = { service: "build", name: "Build Wiki" };
  expect(now({})).toMatchObject([{ ...build, running: false }]);
  expect(now({ building })).toMatchObject([{ ...build, running: true }]);
  const missing = { state: "missing" as const, deployed: undefined };
  expect(now(missing)).toEqual([]);
  expect(now({ ...missing, building })).toMatchObject([
    { ...build, running: true },
  ]);
  // The version before may come from a registry.
  const { about } = app();
  expect(now({ about })).toEqual([]);
  expect(now({ about, building })).toMatchObject([{ ...build, running: true }]);
});

test("only images that a machine can have built end up in Git", () => {
  const image = "local/wiki:20261227.1";
  const right = { service: "web", before: "local/wiki:0", image };
  const renewed = [
    right,
    { ...right, image: "example/wiki:20261227.1" },
    { ...right, image: "local/other:20261227.1" },
    { ...right, image: "local/wiki:latest" },
    { ...right, image: `${image}@sha256:0` },
    { ...right, before: "wiki:1.0.0" },
  ];
  const [files] = describe(fromFolder({ renewed })).appFiles!;
  expect(files!.renewed).toEqual({
    file: "sam/config@main:home/wiki/compose.yaml",
    images: [right],
  });
});
