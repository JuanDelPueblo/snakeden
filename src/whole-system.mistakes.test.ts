import { afterAll, beforeAll, expect, test } from "bun:test";
import type { DenState } from "./core/types.ts";
import { machineId, wholeSystem, type WholeSystem } from "./whole-system.ts";

const compose = (more = "") => `services:
  web:
    image: wiki:1.0.0
    restart: unless-stopped
${more}`;
const composeFile = `${machineId}/wiki/compose.yaml`;
const machineFile = `${machineId}/machine.toml`;

let system: WholeSystem;
beforeAll(async () => {
  system = await wholeSystem({ [machineFile]: "", [composeFile]: compose() });
  await system.join();
  system.startAgent();
  await system.until(system.app("wiki"), "the app in Git");
  await system.change("/api/config/apply", await system.applyAll());
}, 30_000);
afterAll(() => system.stop());

/** Somebody changes the repo by hand, and nothing on GitHub looks at it. */
async function push(files: Record<string, string>) {
  await system.github.push("main", files);
  await system.post("/api/config/check", { id: `agent:${machineId}` });
}
const inGit = ({ alerts }: DenState) =>
  alerts.filter(({ id }) => /\/git(\/|$)/.test(id));

test("a mistake that was pushed by hand is told with its file and line, and nothing is installed", async () => {
  const before = system.app("wiki")(await system.read())!.installed;
  await push({
    [composeFile]: compose('    volumes: ["/etc:/config"]\n'),
    [machineFile]: '\npools = "tank"\n',
  });
  const state = await system.until(
    (all) => inGit(all).length === 2 && all,
    "both mistakes",
  );
  const [inMachine, inApp] = inGit(state).toSorted((a) => (a.appId ? 1 : -1));
  expect(inApp).toMatchObject({
    ...{ appId: `${machineId}/wiki`, machineId, level: "warning" },
    title: "compose.yaml of Wiki has a mistake in line 5",
  });
  expect(inMachine!.title).toMatch(
    /^machine\.toml of .* has a mistake in line 2$/,
  );
  const { apps, machines, configSources } = state;
  expect(apps[0]).toMatchObject({
    ...{ installed: before, updateAvailable: false },
    mistakesInGit: [
      {
        ...{ path: "wiki/compose.yaml", line: 5 },
        text: expect.stringContaining("/etc"),
        url: expect.stringMatching(/wiki\/compose\.yaml#L5$/),
      },
    ],
  });
  expect(machines[0]!.mistakesInGit).toMatchObject([
    { path: "machine.toml", line: 2 },
  ]);
  // The page of the changes says each of them once.
  const [source] = configSources;
  expect(source!.changes[0]!.problem).toContain("compose.yaml, line 5");
  expect(source!.open).toEqual([
    expect.stringMatching(/^machine\.toml, line 2: "pools" has to be a list/),
  ]);
}, 30_000);

test("the alerts end when the files are right again", async () => {
  await push({ [composeFile]: compose(), [machineFile]: "" });
  await system.until((all) => inGit(all).length === 0, "the end of them");
  const { apps, machines } = await system.read();
  expect(apps[0]!.mistakesInGit).toBeUndefined();
  expect(machines[0]!.mistakesInGit).toBeUndefined();
}, 30_000);

test("a clash is told at the new app, and the one that runs has nothing to correct", async () => {
  const withPort = compose('    ports: ["8080:80"]\n');
  const open = 'ports = ["80/tcp"]\n';
  await push({
    [composeFile]: withPort,
    [`${machineId}/wiki/app.toml`]: open,
  });
  await system.until(
    (all) => all.configSources[0]?.changes.length === 1,
    "the change",
  );
  await system.change("/api/config/apply", await system.applyAll());
  // By its name, it comes first.
  await push({
    [`${machineId}/aaa/compose.yaml`]: withPort,
    [`${machineId}/aaa/app.toml`]: open,
  });
  const state = await system.until(
    (all) => inGit(all).length > 0 && all,
    "the clash",
  );
  expect(inGit(state).map(({ appId }) => appId)).toEqual([`${machineId}/aaa`]);
}, 30_000);

test("what only needs a word calls nobody, and strange files don't cut the machine off", async () => {
  await push({
    [`${machineId}/aaa/compose.yaml`]: `services:
  "w\\uD800": { image: "wiki:1.0.0", restart: always, volumes: ["/etc:/x"] }
`,
    [`${machineId}/loop/compose.yaml`]: "x-a: &a\n  b: *a\nservices: {}\n",
    [`${machineId}/films/docker-compose.yml`]: compose(),
    [`${machineId}/docs/README.md`]: "Hello",
    [machineFile]: 'docker_socket = ["coming"]\n',
  });
  const state = await system.until(
    (all) =>
      system.app("loop")(all)?.mistakesInGit &&
      all.configSources[0]?.open?.length === 1 &&
      all,
    "what is wrong now",
  );
  expect(state.machines[0]!.online).toBe(true);
  expect(inGit(state).map(({ appId }) => appId)).toEqual([
    `${machineId}/aaa`,
    `${machineId}/loop`,
  ]);
  expect(system.app("wiki")(state)!.state).toBe("running");
  expect(state.configSources[0]!.open).toEqual([
    expect.stringContaining("films: Rename docker-compose.yml"),
  ]);
}, 30_000);
