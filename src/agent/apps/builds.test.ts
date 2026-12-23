import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, readdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { run, type Run } from "../run.ts";
import {
  type AppFiles,
  fakeValues,
  read,
  TestMachine,
} from "./test-machine.ts";
import { Project } from "./test-project.ts";

const repo = "https://git.example.com/sam/notes";
let home: TestMachine;
let project: Project;
/** What Git was asked over the network. */
let asked: { command: string; password?: string }[];

/** Finds the pretended server in a folder. */
const withProject: Run = async (command, options) => {
  if (command[0] !== "git") return await run(command, options);
  const isRemote = command.some((one) => /^(fetch|ls-remote)$/.test(one));
  if (isRemote && command.includes(repo)) {
    const helper = options?.environment?.GIT_CONFIG_VALUE_0 ?? "";
    const [, file] = /cat '([^']+)'/.exec(helper) ?? [];
    asked.push({
      command: command.find((one) => /^(fetch|ls-remote)$/.test(one))!,
      ...(file && { password: read(file) }),
    });
  }
  return await run(
    command.map((one) => (one === repo ? project.folder : one)),
    {
      ...options,
      environment: {
        ...options?.environment,
        GIT_ALLOW_PROTOCOL: "file:https",
      },
    },
  );
};

beforeEach(async () => {
  spyOn(console, "error").mockImplementation(() => {});
  asked = [];
  home = new TestMachine();
  home.start({ run: withProject });
  project = new Project(join(home.folder, "project"));
  project.save({ Dockerfile: "FROM scratch\n" }, "v1.0.0");
});
afterEach(() => home.remove());

const notes = (tag: string, build = "", more: AppFiles = {}): AppFiles => ({
  "compose.yaml": `services:
  notes: { image: "local/notes:${tag}", restart: unless-stopped }
`,
  "app.toml": `[[build]]
name = "Build Notes"
image = "local/notes"
repo = "${repo}"
ref = "newest tag"
${build}`,
  ...more,
});
const deploy = async (files: AppFiles) =>
  await home.engine.deploy("notes", home.repo.save("notes", files));
const reportOf = async () =>
  (await home.engine.list()).find(({ id }) => id === "notes")!;
const calls = (word: string) =>
  home.docker.calls.filter((one) => one.startsWith(word));
const logOf = async () =>
  (await home.engine.logs("notes", { of: { job: "build" } }))
    .map(({ text }) => text)
    .join("\n");

test("an app gets its image from the code that Git names", async () => {
  await deploy(notes("v1.0.0"));
  expect(calls("build")).toEqual(["build local/notes:v1.0.0"]);
  expect((await reportOf()).state).toBe("running");
  expect(await logOf()).toContain("building FROM scratch");
  // The code itself isn't needed anymore.
  const left = readdirSync(home.layout.builds);
  expect(left).toEqual(["notes.build.git"]);

  // It's there now, so nothing builds it again.
  await home.engine.restart("notes");
  expect(calls("build")).toHaveLength(1);
  // Somebody has tidied up Docker.
  home.docker.images.clear();
  await home.engine.restart("notes");
  expect(calls("build")).toHaveLength(2);
});

test("a new tag is built, and Git decides whether it's installed", async () => {
  await deploy(notes("v1.0.0"));
  // It runs the newest one.
  expect(await home.engine.findDue()).toEqual([]);
  project.save({ Dockerfile: "FROM scratch\nLABEL v=2\n" }, "v1.1.0");
  const due = [{ app: "notes", job: "build" }];
  expect(await home.engine.findDue()).toEqual(due);

  const result = await home.engine.runJob("notes", "build");
  expect(result.message).toBe("Built v1.1.0.");
  expect(await home.engine.findDue()).toEqual([]);
  const { built, services } = await reportOf();
  expect(built).toMatchObject([{ image: "local/notes", tag: "v1.1.0" }]);
  expect(services[0]!.image).toBe("local/notes:v1.0.0");

  await deploy(notes("v1.1.0"));
  expect(calls("build")).toHaveLength(2);
  // Going back takes the image from before.
  const [snapshot] = (await reportOf()).snapshots;
  await home.engine.undo("notes", snapshot!.id);
  expect((await reportOf()).services[0]!.image).toBe("local/notes:v1.0.0");
  expect(calls("build")).toHaveLength(2);
  // A second look finds nothing new.
  const again = await home.engine.runJob("notes", "build");
  expect(again.message).toContain("v1.1.0 is the newest version");
});

test("a branch gives each commit a version of its own", async () => {
  const toml = notes("x")["app.toml"]!.replace("newest tag", "main");
  const first = project.head();
  await deploy({ ...notes(first.slice(0, 12)), "app.toml": toml });
  expect(await home.engine.findDue()).toEqual([]);
  project.save({ news: "1" });
  // What others offer in the same repo, such as a pull request, is no reason.
  project.git("update-ref", "refs/pull/7/head", "HEAD");
  project.git("branch", "other");
  expect(await home.engine.findDue()).toHaveLength(1);
  await home.engine.runJob("notes", "build");
  const [built] = (await reportOf()).built!;
  expect(built!.commit).toBe(project.head());
  expect(built!.tag).toMatch(/^\d{8}-[0-9a-f]{12}$/);
  expect(project.head()).toStartWith(built!.tag.slice(9));

  // A commit that isn't on the branch is none of its versions.
  project.git("checkout", "--quiet", "-b", "fork");
  project.save({ news: "bad" });
  const bad = project.head().slice(0, 12);
  await expect(deploy({ ...notes(bad), "app.toml": toml })).rejects.toThrow(
    "has no commit",
  );
});

test("only the last two builds stay, and what the app can go back to", async () => {
  await deploy(notes("v1.0.0"));
  for (const tag of ["v1.1.0", "v1.2.0", "v1.3.0"]) {
    project.save({ news: tag }, tag);
    await home.engine.runJob("notes", "build");
  }
  expect((await home.docker.versionsOf("local/notes")).sort()).toEqual([
    ...["v1.0.0", "v1.2.0", "v1.3.0"],
  ]);
  await home.engine.remove("notes", { keepData: false });
  expect(await home.docker.versionsOf("local/notes")).toEqual([]);
  expect(readdirSync(home.layout.builds)).toEqual([]);
});

test("a build that fails says why once, and changes nothing", async () => {
  await deploy(notes("v1.0.0"));
  project.save({ broken: "" }, "v2.0.0");
  await expect(home.engine.runJob("notes", "build")).rejects.toThrow(
    "failed to solve: exit code: 1",
  );
  expect(await reportOf()).toMatchObject({
    state: "running",
    built: [{ tag: "v1.0.0" }],
  });
  // Only a newer version is another reason.
  expect(await home.engine.findDue()).toEqual([]);
  project.save({ broken: undefined }, "v2.0.1");
  expect(await home.engine.findDue()).toHaveLength(1);
  // Git can ask for it all the same.
  await expect(deploy(notes("v2.0.0"))).rejects.toThrow("failed to solve");
  expect((await reportOf()).services[0]!.image).toBe("local/notes:v1.0.0");
});

test("a build can be stopped, also while it waits for another one", async () => {
  await deploy(notes("v1.0.0"));
  const other = notes("v1.0.0");
  for (const [path, text] of Object.entries(other)) {
    other[path] = text!.replaceAll("local/notes", "local/other");
  }
  await home.engine.deploy("other", home.repo.save("other", other));
  project.save({ endless: "" }, "v1.1.0");
  const steps: string[] = [];
  const first = home.engine.runJob("notes", "build").catch(String);
  await until(() => calls("build").length === 3);
  const second = home.engine
    .runJob("other", "build", (step) => steps.push(step))
    .catch(String);
  await until(() => steps.includes("Waiting until another build is done"));
  await home.engine.stopJob("other", "build");
  expect(await second).toContain("Somebody stopped it");
  await home.engine.stopJob("notes", "build");
  expect(await first).toContain("Somebody stopped it");
  const [last] = (await reportOf()).history;
  expect(last).toMatchObject({ succeeded: false, stopped: true });
  expect(existsSync(join(home.layout.builds, "notes.build.tmp"))).toBeFalse();
});

test("a build that a kill has interrupted leaves nothing behind", async () => {
  await deploy(notes("v1.0.0"));
  project.save({ endless: "" }, "v1.1.0");
  void home.engine.runJob("notes", "build").catch(() => {});
  await until(() => calls("build").length === 2);
  const tmp = () =>
    readdirSync(home.layout.builds).filter((one) => one.endsWith(".tmp"));
  expect(tmp()).toEqual(["notes.build.tmp"]);
  home.start({ run: withProject });
  await home.engine.recover();
  expect(tmp()).toEqual([]);
  expect((await reportOf()).state).toBe("running");
});

test("a machine that starts without the image is there at once, and builds it then", async () => {
  await deploy(notes("v1.0.0"));
  // As after a repair of Docker.
  home.docker.images.clear();
  home.docker.running.clear();
  home.start({ run: withProject });
  const [result] = await home.engine.recover();
  expect(result!.message).toContain("builds it again in a few minutes");
  expect(calls("build")).toHaveLength(1);
  const stopping = new AbortController();
  const watching = home.engine.watch(() => {}, stopping.signal);
  await until(() => home.docker.running.get("notes")?.length === 1);
  expect(calls("build")).toHaveLength(2);
  stopping.abort();
  await watching;
});

test("a token opens a private repo and shows up nowhere", async () => {
  const secrets = {
    "secrets.env": fakeValues({ CODE: "token-1", NPM: "key-22" }),
  };
  const more = 'token = "CODE"\nsecrets = ["NPM"]\n';
  await deploy(notes("v1.0.0", more, secrets));
  await home.engine.findDue();
  expect(asked.length).toBeGreaterThan(1);
  for (const { password } of asked) expect(password).toBe("token-1");
  // The build gets only what it asks for, and its log is safe to read.
  expect(await logOf()).toContain("with •••");
  const log = read(join(home.layout.app("notes").logs, "job-build.jsonl"));
  expect(log).not.toContain("key-22");
  expect(readdirSync(home.layout.builds)).toEqual(["notes.build.git"]);
});

test("a link in the code can't bring a file of the machine into an image", async () => {
  symlinkSync("/etc", join(project.folder, "outside"));
  symlinkSync("/etc/passwd", join(project.folder, "Outside"));
  project.save({}, "v1.1.0");
  for (const more of ['context = "outside"', 'dockerfile = "Outside"']) {
    await expect(deploy(notes("v1.1.0", more))).rejects.toThrow(
      "is a link that leads out of it",
    );
  }
  await expect(
    deploy(notes("v1.1.0", 'dockerfile = "docker/None"')),
  ).rejects.toThrow("The project has no docker/None.");
  expect(calls("build")).toEqual([]);
});

test("an automation can wait for a new version of a project", async () => {
  const files = (more = "") => ({
    "compose.yaml": `services:
  web: { image: "web:1.0", restart: unless-stopped }
  sync: { image: "sync:1.0", profiles: [job] }
`,
    "app.toml": `[[job]]
name = "Sync"
service = "sync"
repo = "${repo}"
ref = "main"
${more}`,
  });
  await deploy(files());
  // What was there before is no news.
  expect(await home.engine.findDue()).toEqual([]);
  expect(await home.engine.findDue()).toEqual([]);
  project.save({ news: "1" });
  expect(await home.engine.findDue()).toEqual([{ app: "notes", job: "sync" }]);
  await home.engine.runJob("notes", "sync");
  expect(await home.engine.findDue()).toEqual([]);
  expect(asked.every(({ command }) => command === "ls-remote")).toBeTrue();
});

test("a repo that can't be asked is a problem that people see", async () => {
  await deploy(notes("v1.0.0"));
  const { folder } = project;
  project.folder = "/nowhere";
  await home.engine.findDue();
  const [problem] = (await reportOf()).jobProblems!;
  expect(problem!.job).toBe("build");
  expect(problem!.text).toContain(repo);
  project.folder = folder;
  await home.engine.findDue();
  expect((await reportOf()).jobProblems).toBeUndefined();
});

async function until(isTrue: () => boolean): Promise<void> {
  const end = Date.now() + 5_000;
  while (!isTrue()) {
    if (Date.now() > end) throw new Error("It never happened.");
    await Bun.sleep(5);
  }
}
