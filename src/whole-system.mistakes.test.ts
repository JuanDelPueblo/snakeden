import { afterAll, beforeAll, expect, test } from "bun:test";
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
const alertsInGit = () =>
  system.until(({ alerts }) => {
    const own = alerts.filter(({ id }) => /\/git(\/|$)/.test(id));
    return own.length > 0 && own;
  }, "the mistakes");

test("a mistake that was pushed by hand is told with its file and line, and nothing is installed", async () => {
  const before = system.app("wiki")(await system.read())!.installed;
  await push({
    [composeFile]: compose('    volumes: ["/etc:/config"]\n'),
    [machineFile]: '\npools = "tank"\n',
  });
  const app = { appId: `${machineId}/wiki` };
  const found = await system.until(({ alerts }) => {
    const own = alerts.filter(({ id }) => /\/git(\/|$)/.test(id));
    return own.length === 2 && own;
  }, "both mistakes");
  const [inApp, inMachine] = found.toSorted((a) => (a.appId ? -1 : 1));
  expect(inApp).toMatchObject({
    ...{ ...app, level: "warning", machineId },
    title: expect.stringMatching(
      /^compose\.yaml of Wiki has a mistake in line 5$/,
    ),
    text: expect.stringContaining("/etc"),
    link: { url: expect.stringMatching(/wiki\/compose\.yaml#L5$/) },
  });
  expect(inMachine).toMatchObject({
    title: expect.stringMatching(
      /^machine\.toml of .* has a mistake in line 2$/,
    ),
    text: expect.stringContaining('"pools" has to be a list'),
  });
  const { apps, configSources } = await system.read();
  expect(apps[0]).toMatchObject({ installed: before, updateAvailable: false });
  // The page of the changes says it next to each of them, and once.
  const [source] = configSources;
  expect(source!.changes[0]!.problem).toContain("compose.yaml, line 5");
  expect(source!.open).toEqual([
    expect.stringMatching(/^machine\.toml, line 2: "pools" has to be a list/),
  ]);
}, 30_000);

test("the alerts end when the files are right again", async () => {
  await alertsInGit();
  await push({ [composeFile]: compose(), [machineFile]: "" });
  await system.until(
    ({ alerts }) => !alerts.some(({ id }) => /\/git(\/|$)/.test(id)),
    "the end of the mistakes",
  );
}, 30_000);
