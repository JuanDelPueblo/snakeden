import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  allIn,
  type AppFiles,
  fakeValues,
  machine,
  read,
  TestMachine,
} from "./test-machine.ts";

let home: TestMachine;
beforeEach(() => {
  spyOn(console, "error").mockImplementation(() => {});
  home = new TestMachine();
});
afterEach(() => home.remove());

const compose = (tag: string) => `services:
  tool:
    image: local/tool:${tag} # Built here
    restart: unless-stopped
    volumes: ["\${APP_DATA}/db:/data"]
`;
const files = (tag = "0", build = "", more: AppFiles = {}): AppFiles => ({
  "compose.yaml": compose(tag),
  "app.toml": `[[build]]
name = "Build Tool"
image = "local/tool"
folder = "image"
${build}`,
  "image/Containerfile": "FROM debian\nCOPY start /\n",
  "image/start": "#!/bin/sh\n",
  ...more,
});
const save = (changed: AppFiles) => home.repo.save("tool", changed);
const deploy = async (changed: AppFiles = files()) =>
  await home.engine.deploy("tool", save(changed));
const report = async () =>
  (await home.engine.list()).find(({ id }) => id === "tool")!;
const imageNow = async () => (await report()).services[0]!.image;
const tagNow = async () => (await imageNow()).split(":")[1]!;
const build = async () => (await home.engine.runJob("tool", "build")).message;
const calls = (word: string) =>
  home.docker.calls.filter((one) => one.startsWith(word));
const logOf = async () =>
  (await home.engine.logs("tool", { of: { job: "build" } }))
    .map(({ text }) => text)
    .join("\n");
const due = [{ app: "tool", job: "build" }];
/** As SnakeDen does it, once it has heard of the image. */
const writeRenewed = async () => {
  const { renewed = [] } = await report();
  const text = renewed.reduce(
    (text, { before, image }) => text.replace(before, image),
    read(join(home.repo.folder, machine, "tool/compose.yaml"))!,
  );
  save({ "compose.yaml": text });
  await home.engine.check();
};

test("an app gets an image from a folder of its own, with a version that Git takes over", async () => {
  await deploy();
  const tag = await tagNow();
  expect(tag).toMatch(/^20\d{6}\.1$/);
  expect(calls("build")).toEqual([`build local/tool:${tag}`]);
  expect(await logOf()).toContain("building FROM debian");
  const before = await report();
  expect(before.state).toBe("running");
  // Git only has to hear of the version. Nothing else is different.
  expect(before.changes).toBeUndefined();
  expect(before.renewed).toEqual([
    { service: "tool", before: "local/tool:0", image: `local/tool:${tag}` },
  ]);
  expect(before.built).toMatchObject([{ image: "local/tool", tag }]);
  expect(before.about.jobs).toMatchObject([
    {
      schedule: "0 5 * * 0",
      builds: { image: "local/tool", folder: "image" },
    },
  ]);
  const deployed = read(join(home.layout.app("tool").folder, "compose.yaml"));
  expect(deployed).toBe(compose(tag));

  await writeRenewed();
  const after = await report();
  expect(after.renewed).toBeUndefined();
  expect(after.changes).toBeUndefined();
  expect(home.state("tool").standIns).toBeUndefined();
  expect(await home.engine.findDue()).toEqual([]);
  await home.engine.restart("tool");
  expect(calls("build")).toHaveLength(1);
});

test("a build in which nothing is new gives no version", async () => {
  await deploy();
  const tag = await tagNow();
  await writeRenewed();
  expect(await build()).toBe(`Nothing in the image is new, so ${tag} stays.`);
  expect(calls("build")).toHaveLength(2);
  expect(await home.docker.versionsOf("local/tool")).toEqual([tag]);
  expect((await report()).built).toMatchObject([{ tag }]);

  home.docker.downloads = () => "firefox 141";
  const message = await build();
  const [, next] = /^Built (\d{8}\.\d+)\.$/.exec(message!) ?? [];
  expect(next).not.toBe(tag);
  expect(await logOf()).toContain("/usr/bin/downloaded is different");
  const { built, services } = await report();
  expect(built).toMatchObject([{ tag: next }]);
  // Git decides when it's installed.
  expect(services[0]!.image).toBe(`local/tool:${tag}`);
  // The next one is compared with the newest, and not with the one that runs.
  expect(await build()).toContain(`so ${next} stays`);
  await deploy({ "compose.yaml": compose(next!) });
  expect(await tagNow()).toBe(next!);
  // The image from before is still here.
  const [snapshot] = (await report()).snapshots;
  await home.engine.undo("tool", snapshot!.id);
  expect(await tagNow()).toBe(tag);
  expect(calls("build")).toHaveLength(4);
});

test("a commit that changes the folder starts a build, and others don't", async () => {
  await deploy();
  await writeRenewed();
  save({ "notes.txt": "1" });
  await home.engine.check();
  expect(await home.engine.findDue()).toEqual([]);

  const start = "#!/bin/sh\necho 2\n";
  save({ "notes.txt": undefined, "image/start": start });
  await home.engine.check();
  // The app itself stays as it is until the image is there.
  expect((await report()).changes).toBeUndefined();
  expect(await home.engine.findDue()).toEqual(due);
  await home.engine.runJob("tool", "build", { byItself: true });
  expect(await logOf()).toContain("/start is different");
  expect(await home.engine.findDue()).toEqual([]);
  // A comment makes no other image.
  save({ "image/Containerfile": "FROM debian\nCOPY start /\n" });
  await home.engine.check();
  expect(await home.engine.findDue()).toEqual([]);
  const [newest] = (await report()).built!;
  save({ "compose.yaml": compose(newest!.tag) });
  await home.engine.check();
  const { changes } = await report();
  expect(changes!.files.map(({ path }) => path)).toEqual(["compose.yaml"]);

  // Off, or by hand, nothing starts by itself.
  for (const line of ["enabled = false\n", "watch = false\n"]) {
    await deploy(files(newest!.tag, line));
    save({ "image/start": `${start}# ${line}` });
    await home.engine.check();
    expect(await home.engine.findDue()).toEqual([]);
  }
});

test("files that the app mounts from the folder are changes of the app", async () => {
  await deploy();
  const mounted = compose(await tagNow()).replace(
    "volumes: [",
    'volumes: ["./image/start:/start:ro", ',
  );
  await deploy({ "compose.yaml": mounted });
  save({ "image/start": "other" });
  await home.engine.check();
  const { changes } = await report();
  expect(changes!.files.map(({ path }) => path)).toEqual(["image/start"]);
});

/** Everything that Docker had is gone. */
const loseImages = () => {
  home.docker.images.clear();
  home.docker.running.clear();
};

test("on a new machine, the data comes back with an image of today", async () => {
  const commit = save(files("20260102.3"));
  const data = join(home.folder, "from-backup");
  mkdirSync(join(data, "db"), { recursive: true });
  writeFileSync(join(data, "db/written-by"), "1\n");
  mkdirSync(dirname(home.layout.app("tool").data), { recursive: true });
  await home.engine.restoreData("tool", { data, commit });
  const tag = await tagNow();
  expect(tag > "20260102.3").toBeTrue();
  expect((await report()).state).toBe("running");
  expect((await report()).renewed).toMatchObject([
    { before: "local/tool:20260102.3", image: `local/tool:${tag}` },
  ]);

  // Git has moved on since the backup, and nobody can bring that image back either.
  save({ "compose.yaml": compose("20260109.1") });
  await home.engine.check();
  const { renewed, changes } = await report();
  expect(changes).toBeUndefined();
  expect(renewed).toMatchObject([{ before: "local/tool:20260109.1" }]);
  await writeRenewed();
  expect((await report()).renewed).toBeUndefined();
  expect(calls("build")).toHaveLength(1);
});

test("an app whose image is gone starts with a new one", async () => {
  await deploy();
  const tag = await tagNow();
  await writeRenewed();
  loseImages();
  home.start();
  const [result] = await home.engine.recover();
  expect(result!.message).toContain("builds it again in a few minutes");
  await home.engine.start("tool");
  const next = await tagNow();
  // It isn't the same one, so it doesn't get the same name.
  expect(next > tag).toBeTrue();
  expect(await report()).toMatchObject({
    state: "running",
    renewed: [{ before: `local/tool:${tag}`, image: `local/tool:${next}` }],
  });
  expect((await report()).changes).toBeUndefined();
  await writeRenewed();
  expect((await report()).renewed).toBeUndefined();
  // Neither can anybody go back to the old one.
  const { snapshots } = await report();
  expect(snapshots).toEqual([]);
});

test("a Compose file that nobody can change safely says what to write there", async () => {
  // Another way to write local/tool:0.
  const strange = compose("0").replace("local/tool:0", '"local\\/tool:0"');
  await expect(deploy(files("0", "", { "compose.yaml": strange })))
    .rejects //
    .toThrow(/Write local\/tool:\d{8}\.1 there yourself/);
  const { state, changes } = await report();
  expect(state).toBe("missing");
  expect(changes!.problems).toEqual([]);
  await deploy({ "compose.yaml": compose("0") });
  expect((await report()).state).toBe("running");
  await home.engine.remove("tool", { keepData: false });
  expect(home.state("tool").standIns).toBeUndefined();
  expect(await home.docker.versionsOf("local/tool")).toEqual([]);
});

test("a build that fails for a missing image leaves the app as it was", async () => {
  const commit = save(files("0", "", { "image/broken": "" }));
  await expect(home.engine.deploy("tool", commit)).rejects.toThrow("failed");
  expect((await report()).renewed).toBeUndefined();
  await deploy({ "image/broken": undefined });
  const tag = await tagNow();
  await writeRenewed();
  save({ "image/broken": "" });
  await home.engine.check();
  await expect(build()).rejects.toThrow("failed to solve");
  expect(await home.engine.findDue()).toEqual([]);
  expect(await tagNow()).toBe(tag);
  expect(await home.docker.versionsOf("local/tool")).toEqual([tag]);
});

test("nobody gets another version than the old one that they ask for", async () => {
  await deploy();
  const tag = await tagNow();
  await writeRenewed();
  await expect(
    deploy({ "compose.yaml": compose("20260101.1") }),
  ).rejects.toThrow(
    `The image local/tool:20260101.1 isn't on this machine anymore, and can't be made exactly the same again. Write local/tool:${tag} into compose.yaml.`,
  );
  expect(await tagNow()).toBe(tag);
});

test("an image is only made of the folder, without secrets and without links that lead out", async () => {
  await deploy();
  await writeRenewed();
  const place = join(home.repo.folder, machine, "tool/image/link");
  // Inside of the app, and yet outside of the folder.
  symlinkSync("../app.toml", place);
  home.repo.commit();
  await expect(build()).rejects.toThrow(
    "link is a link that leads out of the folder image",
  );
  save({ "image/link": undefined, "image/large": "x".repeat(21 * 1024 ** 2) });
  await expect(build()).rejects.toThrow("too large");
  save({
    "image/large": undefined,
    "image/sub/secrets.env": fakeValues({ KEY: "1" }),
  });
  await expect(build()).rejects.toThrow(
    "image/sub/secrets.env would end up in the image",
  );
  save({ image: undefined });
  await expect(build()).rejects.toThrow(
    "The config repo has no folder home/tool/image.",
  );
  await home.engine.check();
  await home.engine.findDue();
  expect((await report()).jobProblems).toMatchObject([{ job: "build" }]);
});

test("everybody can read the files in the image, whatever the agent does by default", async () => {
  const modes: Record<string, string> = {};
  const build = home.docker.build.bind(home.docker);
  home.docker.build = async (options) => {
    for (const path of ["", ...allIn(options.context)]) {
      const { mode } = statSync(join(options.context, path));
      modes[path] = (mode & 0o777).toString(8);
    }
    await build(options);
  };
  save(files("0", "", { "image/etc/deep/conf": "1" }));
  const start = `${machine}/tool/image/start`;
  home.repo.git("update-index", "--chmod=+x", start);
  home.repo.git("commit", "--quiet", "--message", "A program");
  const commit = home.repo.git("rev-parse", "HEAD");
  // As the service of the agent has it.
  const before = process.umask(0o077);
  try {
    await home.engine.deploy("tool", commit);
  } finally {
    process.umask(before);
  }
  expect(modes).toEqual({
    ...{ "": "755", etc: "755", "etc/deep": "755", start: "755" },
    ...{ Containerfile: "644", "etc/deep/conf": "644" },
  });
});

test("a build can be stopped, and leaves no version behind", async () => {
  await deploy();
  const tag = await tagNow();
  await writeRenewed();
  save({ "image/endless": "" });
  const running = home.engine.runJob("tool", "build").catch(String);
  while (calls("build").length < 2) await Bun.sleep(5);
  await home.engine.stopJob("tool", "build");
  expect(await running).toContain("Somebody stopped it");
  expect(await home.docker.versionsOf("local/tool")).toEqual([tag]);
});

test("a kill right after the new image is there needs no second one", async () => {
  await deploy();
  await writeRenewed();
  loseImages();
  const { state } = home.layout.app("tool");
  const before = read(state)!;
  await home.engine.start("tool");
  const tag = await tagNow();
  expect(calls("build")).toHaveLength(2);
  // The files have the new image already, and what the machine remembers doesn't.
  home.docker.running.clear();
  writeFileSync(state, before);
  home.start();
  await home.engine.start("tool");
  expect(await tagNow()).toBe(tag);
  expect(calls("build")).toHaveLength(2);
  await writeRenewed();
  expect((await report()).changes).toBeUndefined();
});

test("an image that doesn't work leaves Git alone, until one does", async () => {
  const commit = save(files("0", "", { "image/crashes": "" }));
  await expect(home.engine.deploy("tool", commit)).rejects.toThrow();
  const { deployed, renewed } = await report();
  expect(deployed).toBeUndefined();
  expect(renewed).toBeUndefined();
  await deploy({ "image/crashes": undefined });
  const tag = await tagNow();
  // The first one had this name for a moment.
  expect(tag).toEndWith(".2");
  await writeRenewed();
  expect(await report()).toMatchObject({ state: "running" });
  expect((await report()).changes).toBeUndefined();
});
