import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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

test("the files in an image can be read by the user of the app", async () => {
  project.save({ "bin/start": "#!/bin/sh\n", "src/app.js": "1\n" });
  chmodSync(join(project.folder, "bin/start"), 0o755);
  // Whatever a link leads to isn't in the image, and nobody may change it.
  const outside = join(home.folder, "outside");
  writeFileSync(outside, "secret", { mode: 0o600 });
  symlinkSync(outside, join(project.folder, "src/link"));
  project.save({}, "v1.1.0");
  const modes: Record<string, string> = {};
  const modeOf = (file: string) => (lstatSync(file).mode & 0o777).toString(8);
  let secrets: string[] = [];
  const build = home.docker.build.bind(home.docker);
  spyOn(home.docker, "build").mockImplementation(async (options) => {
    const { context } = options;
    for (const one of ["", "bin", "bin/start", "src/app.js"]) {
      modes[one] = modeOf(join(context, one));
    }
    expect(readlinkSync(join(context, "src/link"))).toBe(outside);
    // The secrets of the build are next to the code, where only root gets.
    for (const file of [join(context, ".."), ...Object.values(options.secrets)])
      expect(modeOf(file)).toEndWith("00");
    secrets = Object.keys(options.secrets);
    await build(options);
  });
  // As the service has it, so that nobody can read its own files.
  const before = process.umask(0o077);
  try {
    const files = notes("v1.1.0", 'secrets = ["KEY"]\n');
    await deploy({ ...files, "secrets.env": fakeValues({ KEY: "secret" }) });
  } finally {
    process.umask(before);
  }
  const expected = { "": "755", bin: "755", "bin/start": "755" };
  expect(modes).toEqual({ ...expected, "src/app.js": "644" });
  expect(secrets).toEqual(["KEY"]);
  expect(modeOf(outside)).toBe("600");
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
  // A second look finds nothing new, and the log is still that of the build.
  const again = await home.engine.runJob("notes", "build");
  expect(again.message).toContain("v1.1.0 is the newest version");
  expect(await logOf()).toContain("LABEL v=2");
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

const versions = async () =>
  (await home.docker.versionsOf("local/notes")).sort();

test("only the last two builds stay, and all that the app can go back to", async () => {
  await deploy(notes("v1.0.0"));
  for (const tag of ["v1.1.0", "v1.2.0", "v1.3.0"]) {
    project.save({ news: tag }, tag);
    await home.engine.runJob("notes", "build");
  }
  expect(await versions()).toEqual(["v1.0.0", "v1.2.0", "v1.3.0"]);

  for (const tag of ["v1.3.0", "v1.4.0", "v1.5.0"]) {
    project.save({ news: `${tag}!` });
    if (tag !== "v1.3.0") project.git("tag", tag);
    await home.engine.runJob("notes", "build");
    await deploy(notes(tag));
  }
  expect(await versions()).toEqual(["v1.0.0", "v1.3.0", "v1.4.0", "v1.5.0"]);
  // Even when nobody has the code anymore.
  project.folder = "/nowhere";
  const oldest = (await reportOf()).snapshots.at(-1)!;
  await home.engine.undo("notes", oldest.id);
  expect((await reportOf()).services[0]!.image).toBe("local/notes:v1.0.0");
  await home.engine.remove("notes", { keepData: false });
  expect(await versions()).toEqual([]);
  expect(readdirSync(home.layout.builds)).toEqual([]);
  // Nothing else needs the builder.
  await until(() => calls("remove builder").length === 1);
});

test("an old version that is built again isn't the newest one", async () => {
  await deploy(notes("v1.0.0"));
  project.save({ news: "1" }, "v1.1.0");
  await home.engine.runJob("notes", "build");
  await deploy(notes("v1.1.0"));
  // Somebody has tidied up Docker.
  home.docker.images.delete("local/notes:v1.0.0");
  const [before] = (await reportOf()).snapshots;
  await home.engine.undo("notes", before!.id);
  expect(calls("build").at(-1)).toBe("build local/notes:v1.0.0");
  const { built, changes } = await reportOf();
  expect(built).toMatchObject([{ tag: "v1.1.0" }]);
  expect(changes!.images).toMatchObject([{ to: "local/notes:v1.1.0" }]);
});

test("a tag that is gone brings no older version", async () => {
  await deploy(notes("v1.0.0"));
  project.save({ news: "1" }, "v1.1.0");
  project.save({ news: "2" }, "v1.2.0");
  await home.engine.runJob("notes", "build");
  await deploy(notes("v1.2.0"));
  project.git("tag", "--delete", "v1.2.0");
  expect(await home.engine.findDue()).toHaveLength(1);
  const count = calls("build").length;
  const { message } = await home.engine.runJob("notes", "build");
  expect(message).toBe(
    "Nothing to build. The app has v1.2.0, and the project only has v1.1.0 now.",
  );
  expect(calls("build")).toHaveLength(count);
  expect((await reportOf()).built).toEqual([]);
  expect(await home.engine.findDue()).toEqual([]);
});

test("a try of the next version isn't replaced by an older release", async () => {
  project.save({ news: "1" }, "v2.0.0-beta.1");
  await deploy(notes("v2.0.0-beta.1"));
  await home.engine.findDue();
  const { message } = await home.engine.runJob("notes", "build");
  expect(message).toContain("The app has v2.0.0-beta.1");
  project.save({ news: "2" }, "v2.0.0");
  await home.engine.runJob("notes", "build");
  expect((await reportOf()).built).toMatchObject([{ tag: "v2.0.0" }]);
  // Somebody writes a later one into Git by hand.
  project.save({ news: "3" }, "v2.1.0-beta.1");
  home.repo.save("notes", notes("v2.1.0-beta.1"));
  await home.engine.check();
  expect((await reportOf()).built).toMatchObject([
    { tag: "v2.0.0", isOld: true },
  ]);
});

test("a branch that goes back brings no older version, and one that was written anew does", async () => {
  const toml = notes("x")["app.toml"]!.replace("newest tag", "main");
  project.save({ news: "1" });
  const first = project.head();
  project.save({ news: "2" });
  const second = project.head().slice(0, 12);
  await deploy({ ...notes(second), "app.toml": toml });
  project.git("reset", "--quiet", "--hard", first);
  const back = await home.engine.runJob("notes", "build");
  expect(back.message).toContain(`The app has ${second}`);

  process.env.GIT_COMMITTER_DATE = "2099-01-01T00:00:00Z";
  try {
    project.save({ news: "another way" });
  } finally {
    delete process.env.GIT_COMMITTER_DATE;
  }
  const { message } = await home.engine.runJob("notes", "build");
  expect(message).toContain("Built 20990101-");
});

test("a build that fails says why once, and changes nothing", async () => {
  await deploy(notes("v1.0.0"));
  project.save({ broken: "" }, "v2.0.0");
  await expect(home.engine.runJob("notes", "build")).rejects.toThrow(
    "failed to solve: exit code: 1",
  );
  expect(await reportOf()).toMatchObject({ state: "running", built: [] });
  // Only a newer version is another reason.
  expect(await home.engine.findDue()).toEqual([]);
  project.save({ broken: undefined }, "v2.0.1");
  expect(await home.engine.findDue()).toHaveLength(1);
  // Git can ask for it all the same.
  await expect(deploy(notes("v2.0.0"))).rejects.toThrow("failed to solve");
  expect((await reportOf()).services[0]!.image).toBe("local/notes:v1.0.0");
});

test("what the clock starts doesn't build the same failure again and again", async () => {
  await deploy(notes("v1.0.0"));
  project.save({ broken: "" }, "v1.1.0");
  const attempt = async (byItself: boolean) => {
    const before = calls("build").length;
    await expect(
      home.engine.runJob("notes", "build", { byItself }),
    ).rejects.toThrow("failed to solve");
    return calls("build").length - before;
  };
  expect(await attempt(true)).toBe(1);
  expect(await attempt(true)).toBe(0);
  // Somebody can have repaired what the build downloads.
  expect(await attempt(false)).toBe(1);
  const later = spyOn(Date, "now").mockReturnValue(Date.now() + 25 * 3_600_000);
  expect(await attempt(true)).toBe(1);
  later.mockRestore();
  project.save({ broken: undefined }, "v1.1.1");
  await home.engine.runJob("notes", "build", { byItself: true });
  expect((await reportOf()).built).toMatchObject([{ tag: "v1.1.1" }]);
});

test("a missing image that can't be built anymore isn't tried every ten minutes", async () => {
  await deploy(notes("v1.0.0"));
  home.docker.images.clear();
  home.docker.running.clear();
  project.save({ broken: "" });
  project.git("tag", "--force", "v1.0.0");
  home.start({ run: withProject });
  await home.engine.recover();
  const start = Date.now();
  /** Lets the engine look after its apps once, so many minutes later. */
  const buildsAfter = async (minutes: number) => {
    const now = spyOn(Date, "now").mockReturnValue(start + minutes * 60_000);
    const before = asked.length;
    const stopping = new AbortController();
    try {
      await home.engine.watch(([app]) => {
        // The next retry would skip the app if Git were still busy.
        if (asked.length > before && app && !app.busy) stopping.abort();
      }, stopping.signal);
      return calls("build").length;
    } finally {
      now.mockRestore();
    }
  };
  expect(await buildsAfter(11)).toBe(2);
  expect(await buildsAfter(22)).toBe(2);
  expect(await buildsAfter(33)).toBe(2);
  expect(await buildsAfter(26 * 60)).toBe(3);
  // Somebody has repaired the project.
  project.save({ broken: undefined });
  project.git("tag", "--force", "v1.0.0");
  await home.engine.start("notes");
  expect((await reportOf()).state).toBe("running");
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
  // Nobody has to look at that again before it's over.
  expect(await home.engine.findDue()).toEqual([{ app: "other", job: "build" }]);
  const second = home.engine
    .runJob("other", "build", {}, (step) => steps.push(step))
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

test("a build that a kill has interrupted leaves nothing behind, and begins again", async () => {
  await deploy(notes("v1.0.0"));
  project.save({ news: "1" }, "v1.1.0");
  const { docker } = home;
  // It never hears that it's over.
  docker.build = async ({ image }) => {
    docker.calls.push(`build ${image}`);
    await new Promise(() => {});
  };
  void home.engine.runJob("notes", "build").catch(() => {});
  await until(() => calls("build").length === 2);
  const tmp = () =>
    readdirSync(home.layout.builds).filter((one) => one.endsWith(".tmp"));
  expect(tmp()).toEqual(["notes.build.tmp"]);
  Reflect.deleteProperty(docker, "build");
  home.start({ run: withProject });
  await home.engine.recover();
  expect(tmp()).toEqual([]);
  expect((await reportOf()).state).toBe("running");
  // The container of the builder can still run.
  await until(() => calls("stop builder").length === 1);
  expect(await home.engine.findDue()).toEqual([{ app: "notes", job: "build" }]);
  await home.engine.runJob("notes", "build");
  expect((await reportOf()).built).toMatchObject([{ tag: "v1.1.0" }]);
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

test("a build gets the sign-ins of the registries that it names, and no others", async () => {
  home.repo.write(
    "home/machine.toml",
    ["ghcr.io", "quay.io"]
      .map((host) => `[[registry]]\nhost = "${host}"\nuser = "sam"\n`)
      .join(""),
  );
  home.repo.write(
    "home/secrets.env",
    fakeValues({
      REGISTRY_PASSWORD_GHCR_IO: "pass-1",
      REGISTRY_PASSWORD_QUAY_IO: "pass-2",
    }),
  );
  await deploy(notes("v1.0.0"));
  expect(home.docker.auths).toEqual({});
  project.save({ news: "1" }, "v1.1.0");
  await deploy(notes("v1.1.0", 'registries = ["ghcr.io"]\n'));
  expect(home.docker.auths).toEqual({
    "ghcr.io": { auth: Buffer.from("sam:pass-1").toString("base64") },
  });
  await expect(
    deploy(notes("v1.1.0", 'registries = ["example.com"]\n')),
  ).rejects.toThrow("no [[registry]] for it");
});

test("a link in the code can't bring a file of the machine into an image", async () => {
  symlinkSync("/etc", join(project.folder, "outside"));
  symlinkSync("/etc/passwd", join(project.folder, "Outside"));
  project.save({}, "v1.1.0");
  for (const more of ['context = "outside"', 'dockerfile = "Outside"']) {
    await expect(deploy(notes("v1.1.0", more))).rejects.toThrow(
      "a link that leads out of it",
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
  // Some tests turn the clock.
  const end = performance.now() + 5_000;
  while (!isTrue()) {
    if (performance.now() > end) throw new Error("It never happened.");
    await Bun.sleep(5);
  }
}
