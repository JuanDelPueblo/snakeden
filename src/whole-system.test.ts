import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AppSettings } from "./features/apps/settings-api.ts";
import {
  type Files,
  machineId,
  versionOf,
  wholeSystem,
  type WholeSystem,
} from "./whole-system.ts";

/** The fake Docker lets each version write its number into the data, and go no lower than that. */
const wiki = (version: string, more: Files = {}): Files => ({
  [`${machineId}/wiki/compose.yaml`]: `services:
  web:
    image: wiki:${version}
    restart: unless-stopped
    volumes: ["\${APP_DATA}/db:/data"]
    labels:
      homepage.name: Wiki
  clean:
    image: cleaner:1.0.0
    profiles: ["job"]
`,
  ...more,
});
const settings = (text = "") => ({
  [`${machineId}/wiki/app.toml`]: `${text}
[[job]]
name = "Clean up"
service = "clean"
schedule = "0 4 * * *"
`,
});
const wikiId = `${machineId}/wiki`;

let system: WholeSystem;
beforeAll(async () => {
  system = await wholeSystem({
    [`${machineId}/machine.toml`]: "",
    ...wiki("1.0.0", settings()),
  });
});
afterAll(() => system.stop());

const appNow = async () => system.app("wiki")(await system.read());
const dataOfWiki = () => {
  const path = join(system.agentFolder, "apps/wiki/db/written-by");
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
};

/** Accepts the version that the page of the app shows. */
async function update(image: string) {
  const app = await system.until((state) => {
    const one = system.app("wiki")(state);
    return one?.updates?.some(
      ({ changes, problem }) =>
        !problem && changes.some(({ to }) => to === image),
    )
      ? one
      : undefined;
  }, `the proposal of ${image}`);
  const [next] = app.updates!;
  return {
    id: app.id,
    action: "update",
    update: { id: next!.id, commit: next!.commit },
    otherChanges: app.otherChanges?.id,
  };
}

test("a machine joins, and the first app is installed from Git", async () => {
  await system.join();
  system.startAgent();
  const app = await system.until(system.app("wiki"), "the app in Git");
  expect(app).toMatchObject({
    name: "Wiki",
    state: "stopped",
    actions: ["start"],
    startInstalls: true,
  });
  const [source] = (await system.read()).configSources;
  expect(source).toMatchObject({
    name: "Git for Home server",
    commit: { message: "Start" },
    changes: [{ kind: "add", title: "Wiki on Home server" }],
  });

  const seen = source!.changes.map(({ id, kind }) => ({ id, kind }));
  const applied = await system.change("/api/config/apply", {
    ...{ id: source!.id, commit: source!.commit!.id, seen },
  });
  expect(applied).toMatchObject({ status: "succeeded" });
  const now = await appNow();
  expect(now).toMatchObject({
    state: "running",
    services: [{ name: "web", image: "wiki:1.0.0", state: "running" }],
    canRemove: true,
  });
  const { automations, configSources } = await system.read();
  expect(configSources[0]!.changes).toEqual([]);
  expect(automations).toMatchObject([
    { name: "Clean up in Wiki", schedule: "Every day at 04:00" },
  ]);
  expect(automations[0]!.nextRunAt).toBeString();
}, 30_000);

test("a new version in the registry is offered, written into Git and installed", async () => {
  system.publish("wiki:2.0.0");
  const check = async () => {
    const answer = await system.post("/api/apps/check-updates", {});
    return (await answer.json()) as { count?: number; problem?: string };
  };
  // An image that nobody can ask about isn't up to date.
  expect(await check()).toEqual({
    problem: "The registry doesn't have cleaner, or it's private.",
  });
  system.publish("cleaner:1.0.0");
  expect(await check()).toEqual({ count: 1 });
  const done = await system.change("/api/apps/action", await update("2.0.0"));
  expect(done).toMatchObject({ status: "succeeded" });
  expect(done.title).toBe("Update Wiki to 2.0.0");
  expect(done.steps.map(({ title }) => title)).toEqual([
    "Accepting the new version",
    "Waiting until the new version arrives",
    "Getting the new version from Git",
    "Checking the new version",
    "Downloading images",
    "Stopping the app",
    "Saving its data",
    "Installing the new version",
    "Starting the app",
    "Waiting until it works",
  ]);
  expect(versionOf(await appNow())).toBe("2.0.0");
  const file = `${machineId}/wiki/compose.yaml`;
  expect(await system.github.file(file)).toBe(wiki("2.0.0")[file]!);
  expect((await system.github.log())[0]).toBe("Update wiki to 2.0.0");
  expect(dataOfWiki()).toBe("1\n2\n");
  await system.until(
    (state) => !system.app("wiki")(state)?.updates,
    "the end of the update",
  );
}, 30_000);

test("the logs of an app reach the browser", async () => {
  expect(await system.logs(wikiId)).toMatchObject([
    { service: "web", text: "wiki:2.0.0 says hello" },
  ]);
});

test("a version that doesn't work is taken back, on the machine and in Git", async () => {
  system.publish("wiki:3.0.0", "crashes");
  const failed = await system.change("/api/apps/action", await update("3.0.0"));
  expect(failed.status).toBe("failed");
  expect(failed.appRecovered).toBe(true);
  expect(failed.problem).toContain("exited repeatedly");
  expect(failed.problem).toEndWith("Git has the version before again too.");
  expect(failed.steps.slice(-2)).toEqual([
    { title: "Waiting until it works", status: "failed" },
    { title: "Going back to the version before", status: "succeeded" },
  ]);
  expect(versionOf(await appNow())).toBe("2.0.0");
  expect((await appNow())?.state).toBe("running");
  expect(dataOfWiki()).toBe("1\n2\n");
  const file = `${machineId}/wiki/compose.yaml`;
  expect(await system.github.file(file)).toBe(wiki("2.0.0")[file]!);
  expect((await system.github.log())[0]).toBe(
    "Go back to the last version of Wiki that worked",
  );
  // The machine sees that too, so nothing is left to install.
  await system.post("/api/config/check", { id: `agent:${machineId}` });
  await system.until(
    ({ configSources }) => configSources[0]!.changes.length === 0,
    "the look at Git",
  );
}, 30_000);

test("a den that restarts in the middle of an update sees its end", async () => {
  system.publish("wiki:2.1.0");
  const request = await update("2.1.0");
  const goOn = system.holdDocker();
  const id = await system.begin("/api/apps/action", request);
  await system.until(
    ({ operations }) =>
      operations
        .find((one) => one.id === id)
        ?.steps.some(({ title }) => title === "Starting the app"),
    "the start of the app",
  );
  await system.stopDen();
  await system.startDen();
  await system.until(
    ({ operations }) =>
      operations.some((one) => one.id === id && one.status === "running"),
    "the change that goes on",
  );
  goOn();
  expect(await system.endOf(id)).toMatchObject({ status: "succeeded" });
  expect(versionOf(await appNow())).toBe("2.1.0");
}, 30_000);

test("a den that restarts in the middle of new settings sees their end too", async () => {
  const url = `/api/apps/settings?id=${wikiId}`;
  const { files } = await system.get<AppSettings>(url);
  const { file, version, text } = files.find(({ path }) =>
    path.endsWith("compose.yaml"),
  )!;
  const goOn = system.holdDocker();
  // As when the den changes its own settings, which ends it.
  const id = await system.begin("/api/apps/settings", {
    id: wikiId,
    files: [
      {
        ...{ file, seen: version },
        text: text.replace("homepage.name", "note: new\n      homepage.name"),
      },
    ],
  });
  await system.until(
    ({ operations }) =>
      operations
        .find((one) => one.id === id)
        ?.steps.some(({ title }) => title === "Starting the app"),
    "the start of the app",
  );
  await system.stopDen();
  await system.startDen();
  goOn();
  const end = await system.endOf(id);
  expect(end.problem).toBeUndefined();
  expect(end.status).toBe("succeeded");
  await system.until((state) => {
    const app = system.app("wiki")(state);
    return (
      app && !app.otherChanges && !app.updates?.some(({ settings }) => settings)
    );
  }, "an app without anything left to install");
}, 30_000);

test("an agent that is killed in the middle of an update takes it back and says so", async () => {
  system.publish("wiki:2.2.0");
  const request = await update("2.2.0");
  const goOn = system.holdDocker();
  const id = await system.begin("/api/apps/action", request);
  await system.until(
    ({ operations }) =>
      operations
        .find((one) => one.id === id)
        ?.steps.some(({ title }) => title === "Starting the app"),
    "the start of the app",
  );
  await system.killAgent();
  goOn();
  system.startAgent();
  const failed = await system.endOf(id);
  expect(failed.status).toBe("failed");
  expect(failed.problem).toContain("The change stopped before it was done.");
  expect(failed.problem).toContain("The version before runs again");
  expect(versionOf(await appNow())).toBe("2.1.0");
}, 30_000);

test("an automation runs", async () => {
  const [automation] = (await system.read()).automations;
  const done = await system.change("/api/automations/run", {
    id: automation!.id,
  });
  expect(done).toMatchObject({ status: "succeeded" });
  const [after] = (await system.read()).automations;
  expect(after).toMatchObject({ running: false, lastRun: { succeeded: true } });
}, 30_000);

test("somebody goes back to an earlier state, with its data", async () => {
  const app = await appNow();
  const earlier = app!.earlier!.find(({ images }) =>
    images.some(({ image }) => image === "wiki:1.0.0"),
  );
  const done = await system.change("/api/apps/undo", {
    ...{ id: app!.id, earlier: earlier!.id, installed: app!.installed },
  });
  expect(done).toMatchObject({ status: "succeeded" });
  expect(versionOf(await appNow())).toBe("1.0.0");
  expect(dataOfWiki()).toBe("1\n");
}, 30_000);

test("another computer uses the den from the command line, also while the den restarts", async () => {
  /** The program itself, as somebody runs it in a terminal. */
  function run(...args: string[]) {
    const program = join(import.meta.dir, "command/main.ts");
    const child = Bun.spawn([process.execPath, program, ...args], {
      ...{ stdin: "ignore", stdout: "pipe", stderr: "pipe" },
      env: { ...process.env, XDG_CONFIG_HOME: join(system.folder, "laptop") },
    });
    return {
      error: child.stderr,
      async answer() {
        const out = await new Response(child.stdout).text();
        return { code: await child.exited, out };
      },
    };
  }
  const json = async (...args: string[]) =>
    JSON.parse((await run(...args, "--json").answer()).out);

  const login = run("login", system.origin, "--name", "Laptop");
  let said = "";
  for await (const part of login.error.pipeThrough(new TextDecoderStream())) {
    said += part;
    if (/this code: \S+\n/.test(said)) break;
  }
  const code = /this code: (\S+)/.exec(said)![1];
  await system.post("/api/keys/allow", { code, rights: "change" });
  expect((await login.answer()).code).toBe(0);

  expect(await json("apps")).toMatchObject([
    { id: wikiId, state: "running", services: [{ image: "wiki:1.0.0" }] },
  ]);
  expect(await json("logs", "wiki")).toMatchObject({
    ...{ service: "web", text: "wiki:1.0.0 says hello" },
  });
  expect(await json("run", "wiki/clean")).toMatchObject({
    ...{ status: "succeeded", from: "Laptop" },
  });

  const goOn = system.holdDocker();
  const restart = run("restart", "wiki");
  await system.until(
    ({ operations: [last] }) =>
      last!.action === "restart" && last!.steps.length > 0,
    "the restart",
  );
  await system.stopDen();
  await system.startDen();
  goOn();
  expect(await restart.answer()).toEqual({ code: 0, out: "Wiki restarted.\n" });
  const [last] = await json("activity", "wiki", "-n", "1");
  expect(last).toMatchObject({ action: "restart", from: "Laptop" });
}, 30_000);

test("an app that updates by itself gets a new version without anybody", async () => {
  await system.github.push("main", {
    ...wiki("1.0.0"),
    ...settings('updates = "auto"'),
  });
  await system.post("/api/config/check", { id: `agent:${machineId}` });
  const source = await system.until(
    ({ configSources: [one] }) =>
      one!.changes.some(({ diff }) => diff?.includes("auto")) && one,
    "the new setting",
  );
  const seen = source!.changes.map(({ id, kind }) => ({ id, kind }));
  await system.change("/api/config/apply", {
    ...{ id: source!.id, commit: source!.commit!.id, seen },
  });
  expect((await appNow())?.updatesItself).toBe(true);

  system.publish("wiki:1.1.0");
  const good = await system.until(
    ({ operations }) =>
      operations.find((one) => one.automatic && one.status === "succeeded"),
    "the update by itself",
  );
  expect(good.title).toBe("Update Wiki to 1.1.0");

  system.publish("wiki:1.2.0", "sick");
  const bad = await system.until(
    ({ operations }) =>
      operations.find((one) => one.automatic && one.status === "failed"),
    "the update that fails",
  );
  expect(bad.problem).toEndWith("Git has the version before again too.");
  // The registry still has it, and nobody installs it again.
  await system.until(
    (state) =>
      system
        .app("wiki")(state)
        ?.updates?.some((one) => one.failedBefore),
    "the version that is known already",
  );
  await Bun.sleep(300);
  const { operations } = await system.read();
  expect(operations.filter(({ automatic }) => automatic)).toHaveLength(2);
  expect(versionOf(await appNow())).toBe("1.1.0");
}, 60_000);

test("a version that was built again is installed too, where Git has its digest", async () => {
  const digest = system.publish("wiki:1.3.0");
  await system.github.push("main", wiki(`1.3.0@${digest}`));
  await system.change("/api/config/apply", await system.applyAll());
  const runs = async () => (await appNow())!.services[0]!.image;
  expect(await runs()).toBe(`wiki:1.3.0@${digest}`);
  // Nobody has to press anything for this app.
  const again = system.publish("wiki:1.3.0");
  await system.until(
    ({ operations }) =>
      operations.find(({ title, status }) =>
        title.includes(again.slice(7, 14)) ? status === "succeeded" : false,
      ),
    "the new build",
  );
  expect(await runs()).toBe(`wiki:1.3.0@${again}`);

  // This one isn't surely a small step, so it waits for somebody.
  system.publish("wiki:1.3.0.1");
  const { next } = await system.until((state) => {
    const app = system.app("wiki")(state);
    const next = app?.updates?.find(({ unsure }) => unsure);
    return next && { next };
  }, "the version that is unclear");
  expect(next.changes).toMatchObject([{ from: "1.3.0", to: "1.3.0.1" }]);
  await Bun.sleep(300);
  expect(await runs()).toBe(`wiki:1.3.0@${again}`);
}, 30_000);

test("an app is removed, and its data stays when somebody wants that", async () => {
  const app = await appNow();
  const wrong = await system.post("/api/apps/remove", {
    ...{ id: app!.id, installed: "another", keepData: true },
    fromGit: false,
  });
  expect(wrong.status).toBe(409);
  const done = await system.change("/api/apps/remove", {
    ...{ id: app!.id, installed: app!.installed, keepData: true },
    fromGit: false,
  });
  expect(done).toMatchObject({ status: "succeeded" });
  expect(await appNow()).toMatchObject({
    state: "stopped",
    startInstalls: true,
  });
  expect(dataOfWiki()).toBeUndefined();
}, 30_000);
