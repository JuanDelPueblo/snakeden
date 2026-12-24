import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { contentId } from "./core/content-id.ts";
import type { AppSettings } from "./features/apps/settings-api.ts";
import type { AutomationForm } from "./config/change-automations.ts";
import type {
  AutomationOptions,
  AutomationPreview,
  SavedAutomation,
} from "./features/automations/edit-api.ts";
import type { AutomationLog } from "./features/automations/api.ts";
import { lastResult } from "./web/last-result.ts";
import { machineId, wholeSystem, type WholeSystem } from "./whole-system.ts";

const files = {
  "app.toml": `# The family's wiki
updates = "auto" # nobody reads what is new

# From the docs of the project
[[job]]
name = "Clean up"
service = "clean"
`,
  "compose.yaml": `services:
  web:
    image: wiki:1.0.0
    restart: unless-stopped # always
    volumes: ["\${APP_DATA}/db:/data"]

  clean:
    image: cleaner:1.0.0
    profiles: ["job"]
`,
};
const app = `${machineId}/wiki`;
const cleanUp = `${app}/clean`;

let system: WholeSystem;
beforeAll(async () => {
  system = await wholeSystem(
    {
      [`${machineId}/machine.toml`]: "",
      [`${app}/app.toml`]: files["app.toml"],
      [`${app}/compose.yaml`]: files["compose.yaml"],
    },
    {
      environment: { TZ: "Europe/Zurich" },
      describeImage: async (image) => ({
        ...{ image: `${image}@sha256:${"a".repeat(64)}` },
        ...{ volumes: [], ports: [] },
      }),
    },
  );
  await system.join();
  system.startAgent();
  await system.change("/api/config/apply", await system.applyAll());
}, 60_000);
afterAll(() => system.stop());

const git = (...command: string[]) =>
  Bun.spawnSync([
    "git",
    "-C",
    system.repoFolder(),
    ...command,
  ]).stdout.toString();
const inGit = (name: keyof typeof files) => git("show", `main:${app}/${name}`);
/** Its containers are other ones after each new start. */
const containers = () => {
  const text = readFileSync(join(system.agentFolder, "docker.json"), "utf8");
  return (JSON.parse(text) as { running: unknown }).running;
};
const find = (id: string) =>
  system
    .read()
    .then(({ automations }) => automations.find((one) => one.id === id));
const optionsOf = (id: string) =>
  system.get<AutomationOptions>(`/api/automations/options?automation=${id}`);

async function save(body: Record<string, unknown>) {
  const response = await system.post("/api/automations/save", body);
  const answer = (await response.json()) as SavedAutomation & {
    problem?: string;
  };
  if (!response.ok) throw new Error(answer.problem);
  const done = await system.endOf(answer.id);
  expect(done).toMatchObject({ status: "succeeded" });
  return { id: answer.automation, title: done.title };
}
/** The clock of the machine jumps ahead, to a moment after this one. */
function setClock(at: string) {
  const ahead = Date.parse(at) - Date.now() + 1000;
  writeFileSync(join(system.agentFolder, "clock"), String(ahead));
}

const scan = {
  ...{ app, name: "Scan it" },
  when: { by: "schedule", schedule: "0 4 * * *" },
  work: {
    ...{ kind: "command", part: "web", user: "www-data" },
    command: `echo "it's $((1 + 1))" | tr 2 3`,
  },
};

test("is added to the app, and runs at its time and by hand, while the app goes on", async () => {
  const before = containers();
  const { parts } = await system.get<AutomationOptions>(
    `/api/automations/options?app=${app}`,
  );
  expect(parts).toEqual([{ name: "web", image: "wiki:1.0.0" }]);
  const preview = (await (
    await system.post("/api/automations/save", { ...scan, preview: true })
  ).json()) as AutomationPreview;
  expect(preview.files.map(({ path }) => path)).toEqual([`${app}/app.toml`]);
  expect(inGit("app.toml")).toBe(files["app.toml"]);

  const { id, title } = await save(scan);
  expect(id).toBe(`${app}/run.scan-it`);
  expect(title).toBe("Add the automation Scan it to Wiki");
  expect(git("log", "-1", "--format=%s", "main").trim()).toBe(title);
  expect(inGit("app.toml")).toBe(preview.files[0]!.after);
  expect(await find(id)).toMatchObject({
    ...{ shortName: "Scan it", schedule: "Every day at 04:00" },
    nextRunAt: expect.stringMatching(/T0[23]:00:00.000Z$/),
  });
  await system.change("/api/automations/run", { id });
  const log = () => system.get<AutomationLog>(`/api/automations/log?id=${id}`);
  expect((await log()).lines.map(({ text }) => text)).toEqual(["it's 3"]);

  const { nextRunAt, lastRun } = (await find(id))!;
  setClock(nextRunAt!);
  await system.until(({ automations }) => {
    const one = automations.find((one) => one.id === id)!;
    return !one.running && one.lastRun!.at !== lastRun!.at;
  }, "the run at its time");
  expect(containers()).toEqual(before);
}, 60_000);

test("is edited and turned off, and an error in it is seen", async () => {
  const before = containers();
  const old = `${app}/run.scan-it`;
  const { automation } = await optionsOf(old);
  const { seen, ...form } = automation!;
  expect(form).toEqual({
    ...{ name: scan.name, when: scan.when, work: scan.work, isOff: false },
  } as AutomationForm);
  const changed = {
    ...{ id: old, seen, name: "Scan", when: { by: "hand" } },
    work: { kind: "command", part: "web", command: "echo oops >&2; exit 7" },
  };
  // Somebody else changes the same one meanwhile.
  await expect(save({ ...changed, seen: "other" })).rejects.toThrow(
    "has changed since you opened it",
  );
  const { id } = await save(changed);
  expect(await find(old)).toBeUndefined();
  expect(await system.change("/api/automations/run", { id })).toMatchObject({
    ...{ status: "failed", problem: "Exit code 7. The log has the details." },
  });

  // One that was written by hand gets a time, and keeps the rest.
  const hand = (await optionsOf(cleanUp)).automation!;
  expect(hand.work).toBeUndefined();
  await save({
    ...{ id: cleanUp, seen: hand.seen, name: hand.name, when: scan.when },
  });
  expect((await find(cleanUp))?.nextRunAt).toBeDefined();
  const off = await system.change("/api/automations/switch", {
    ...{ id: cleanUp, on: false },
  });
  expect(off).toMatchObject({
    status: "succeeded",
    title: "Turn off the automation Clean up of Wiki",
  });
  const now = await find(cleanUp);
  expect(now).toMatchObject({ isOff: true, schedule: "Every day at 04:00" });
  expect(now?.nextRunAt).toBeUndefined();
  expect(inGit("app.toml")).toStartWith(
    `${files["app.toml"]}schedule = "0 4 * * *"\nenabled = false\n`,
  );
  // By hand, it still runs.
  expect(
    await system.change("/api/automations/run", { id: cleanUp }),
  ).toMatchObject({ status: "succeeded" });
  expect(containers()).toEqual(before);
}, 60_000);

test("one with another image has a container of its own", async () => {
  const before = containers();
  const { id } = await save({
    ...{ app, name: "Copy it", when: { by: "hand" } },
    work: {
      ...{ kind: "image", part: "web", image: "copier:2.1" },
      command: "cp -r /data /copy",
    },
  });
  expect(id).toBe(`${app}/wiki-copy-it`);
  expect(inGit("compose.yaml")).toContain(
    `  wiki-copy-it:\n    image: copier:2.1@sha256:${"a".repeat(64)}`,
  );
  expect(await system.change("/api/automations/run", { id })).toMatchObject({
    status: "succeeded",
  });
  await system.change("/api/automations/remove", { id });
  expect(inGit("compose.yaml")).toBe(files["compose.yaml"]);
  expect(await find(id)).toBeUndefined();
  expect(containers()).toEqual(before);
}, 60_000);

test("one that comes back with the same name begins anew, and another name changes nothing", async () => {
  const wrong = {
    ...{ app, name: "Try", when: { by: "hand" } },
    work: { kind: "command", part: "web", command: "echo no; exit 3" },
  };
  const { id } = await save(wrong);
  await system.change("/api/automations/run", { id });
  const { automation } = await optionsOf(id);
  const { id: other } = await save({
    ...{ ...wrong, app: undefined, id, seen: automation!.seen, name: "Again" },
  });
  const log = async (id: string) => {
    const path = `/api/automations/log?id=${id}`;
    const { lines } = await system.get<AutomationLog>(path);
    return lines.map(({ text }) => text);
  };
  expect((await find(other))?.lastRun).toMatchObject({ succeeded: false });
  expect(await log(other)).toEqual(["no"]);

  await system.change("/api/automations/remove", { id: other });
  await save({ ...wrong, name: "Again" });
  expect((await find(other))?.lastRun).toBeUndefined();
  expect(await log(other)).toEqual([]);
  const { automations, operations } = await system.read();
  const anew = automations.find((one) => one.id === other)!;
  expect(lastResult(anew, operations)).toBeUndefined();
  await system.change("/api/automations/remove", { id: other });
}, 60_000);

test("nothing changes while it runs, or while Git has something else", async () => {
  const id = `${app}/run.scan`;
  const goOn = system.holdJobs();
  const run = await system.begin("/api/automations/run", { id });
  await system.until(
    ({ automations }) => automations.find((one) => one.id === id)?.running,
    "the run",
  );
  const remove = () => system.change("/api/automations/remove", { id });
  await expect(remove()).rejects.toThrow("Scan in Wiki is running. Stop it");
  goOn();
  await system.endOf(run);

  // The app is stopped, and nobody wants to start it with this.
  await system.change("/api/apps/action", { id: app, action: "stop" });
  expect(await remove()).toMatchObject({ status: "succeeded" });
  expect(await find(id)).toBeUndefined();
  const stateNow = async () => system.app("wiki")(await system.read())?.state;
  expect(await stateNow()).toBe("stopped");
  // The same when somebody writes one into the file.
  const { files: inForm } = await system.get<AppSettings>(
    `/api/apps/settings?id=${app}`,
  );
  const { file, version, text } = inForm.find(({ path }) =>
    path.endsWith("/app.toml"),
  )!;
  const saveText = (seen: string, text: string) =>
    system.change("/api/apps/settings", {
      ...{ id: app, files: [{ file, seen, text }] },
    });
  const written = `${text}\n[[job]]\nname = "More"\nservice = "web"\ncommand = "true"\n`;
  expect(await saveText(version, written)).toMatchObject({
    status: "succeeded",
  });
  expect(await find(`${app}/run.more`)).toBeDefined();
  expect(await stateNow()).toBe("stopped");
  // Anything else still starts it.
  await saveText(contentId(written), `name = "Wiki"\n${written}`);
  expect(await stateNow()).toBe("running");

  await system.github.push("main", {
    [`${app}/compose.yaml`]: files["compose.yaml"].replace("always", "yes"),
  });
  await system.post("/api/config/check", { id: `agent:${machineId}` });
  await expect(save(scan)).rejects.toThrow("Git has other changes for Wiki");
  expect(existsSync(join(system.agentFolder, "removed"))).toBe(false);
}, 60_000);
