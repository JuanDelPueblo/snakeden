import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { DockerError } from "../docker/types.ts";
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

test("files that the app itself reads in the folder are changes of the app", async () => {
  await deploy();
  const plain = compose(await tagNow());
  let n = 0;
  for (const [lines, isUsed] of [
    ['volumes: ["./image/start:/start:ro"]', true],
    ['volumes: ["./image/:/files:ro"]', true],
    ["env_file: image/start", true],
    ["env_file: [{ path: ./image/start }]", true],
    ['volumes: ["./:/all:ro"]', true],
    ['volumes: ["./image/other:/other:ro"]', false],
    ["environment: { FOLDER: imagery, EMPTY: '' }", false],
  ] as const) {
    const text = plain.replace(/volumes: .*/, lines);
    await deploy({ "compose.yaml": text, "image/other": "1" });
    save({ "image/start": `other ${++n}` });
    await home.engine.check();
    const { changes } = await report();
    expect([lines, changes?.files.map(({ path }) => path)]).toEqual([
      lines,
      isUsed ? ["image/start"] : undefined,
    ]);
  }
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

test("a build never asks for an image of the machine, which could belong to anybody elsewhere", async () => {
  await deploy();
  await writeRenewed();
  // Only the new folder has it, which no check of the installed version has seen.
  save({
    "image/Containerfile":
      "ARG BASE=local/other:20261224.1\nFROM ${BASE}\nCOPY start /\n",
  });
  await expect(build()).rejects.toThrow(
    "The Dockerfile uses local/other:20261224.1, but a build can't use images that the machine has built.",
  );
  expect(calls("build")).toHaveLength(1);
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

test("a repaired folder gives another image, also for an app that had one of a registry before", async () => {
  const plain = compose("0").replace("local/tool:0 ", "tool:1.0 ");
  const old = { ...files(), "compose.yaml": plain, "app.toml": "" };
  await deploy(old);
  const broken = (n: number) => ({ "image/crashes": "", "image/try": `${n}` });
  for (const n of [1, 2]) {
    await expect(deploy({ ...files(), ...broken(n) })).rejects.toThrow(
      "The version before runs again",
    );
    expect(await imageNow()).toBe("tool:1.0");
    expect((await report()).renewed).toBeUndefined();
    // Nobody has to look at the same mistake as if it were new.
    expect((await report()).changes!.failedBefore).toBeDefined();
    expect(calls("build")).toHaveLength(n);
  }
  // The same files again, for example because of something that they download.
  await expect(deploy({})).rejects.toThrow("The version before runs again");
  expect(calls("build")).toHaveLength(3);
  await deploy({ "image/crashes": undefined });
  expect(calls("build")).toHaveLength(4);
  expect(await report()).toMatchObject({
    state: "running",
    renewed: [{ before: "local/tool:0" }],
  });
});

test("an image is used again only for the same folder and the same settings", async () => {
  // Something after the build goes wrong, and says nothing about the image.
  const { docker } = home;
  docker.pull = async () => {
    throw new DockerError("no connection");
  };
  await expect(deploy()).rejects.toThrow("no connection");
  Reflect.deleteProperty(docker, "pull");
  await deploy({ "notes.txt": "1" });
  expect(calls("build")).toHaveLength(1);
  await writeRenewed();

  docker.images.clear();
  docker.running.clear();
  await home.engine.start("tool");
  expect(calls("build")).toHaveLength(2);
  const tag = await tagNow();
  await writeRenewed();
  // Other settings make another image from the same files.
  const other = files(tag, 'dockerfile = "Other"\n', {
    "image/Other": "FROM alpine\n",
  });
  save(other);
  await home.engine.check();
  // It waits until somebody has installed the settings.
  expect(await home.engine.findDue()).toEqual([]);
  expect((await report()).changes).toBeDefined();
  await deploy({});
  expect(await home.engine.findDue()).toEqual(due);
  await build();
  expect(await logOf()).toContain("FROM alpine");
  expect(await home.engine.findDue()).toEqual([]);
});

test("a build that failed gets another chance with other settings, once they are installed", async () => {
  await deploy();
  const tag = await tagNow();
  await writeRenewed();
  save({ "image/broken": "" });
  await home.engine.check();
  expect(await home.engine.findDue()).toEqual(due);
  await expect(build()).rejects.toThrow("failed to solve");
  expect(await home.engine.findDue()).toEqual([]);
  save(files(tag, 'memory = "3GiB"\n'));
  await home.engine.check();
  expect(await home.engine.findDue()).toEqual([]);
  await deploy({});
  expect(await home.engine.findDue()).toEqual(due);
  // One that has worked stays. Its memory says nothing about the image.
  await deploy({ "image/broken": undefined });
  await home.engine.check();
  await build();
  await deploy(files(tag, 'memory = "4GiB"\n'));
  expect(await home.engine.findDue()).toEqual([]);
});

test("a deploy on a new machine can be tried again after something else went wrong", async () => {
  const commit = save(files("20260102.3"));
  const { docker } = home;
  docker.pull = async () => {
    throw new DockerError("no connection");
  };
  await expect(home.engine.deploy("tool", commit)).rejects.toThrow(
    "no connection",
  );
  Reflect.deleteProperty(docker, "pull");
  await home.engine.deploy("tool", commit);
  // The image of the first try does.
  expect(calls("build")).toHaveLength(1);
  expect((await report()).state).toBe("running");

  // The same for an app that has lost its images.
  await writeRenewed();
  loseImages();
  await deploy({ "notes.txt": "1" });
  expect(calls("build")).toHaveLength(2);
  expect((await report()).state).toBe("running");
});

test("while settings wait, nobody is offered an image of an older folder", async () => {
  await deploy();
  const tag = await tagNow();
  await writeRenewed();
  save({ "image/start": "2" });
  await home.engine.check();
  await build();
  const [newest] = (await report()).built!;
  // Nobody has accepted that version yet.
  save(files(tag, 'memory = "3GiB"\n', { "image/start": "3" }));
  await home.engine.check();
  expect(await home.engine.findDue()).toEqual([]);
  expect(await build()).toContain(`so ${newest!.tag} stays`);
  expect((await report()).built![0]!.tag).toBe(newest!.tag);
  await deploy({});
  expect(await home.engine.findDue()).toEqual(due);
});

test("an app that was stopped stays stopped when somebody ends the build of its start", async () => {
  await deploy();
  await writeRenewed();
  await deploy({ "image/endless": "" });
  await home.engine.stop("tool");
  loseImages();
  const starting = home.engine.start("tool").catch(String);
  await until(() => calls("build").length === 2);
  await home.engine.stopJob("tool", "build");
  expect(await starting).toContain("Somebody stopped the build.");
  const { stopped, problem, state } = await report();
  expect({ stopped, problem, state }).toEqual({
    ...{ stopped: true, problem: undefined, state: "stopped" },
  });
});

test("a stop counts until the end, also when the image is there already", async () => {
  const { docker } = home;
  const build = docker.build.bind(docker);
  docker.build = async (options) => {
    await build(options);
    // The builder tidies up, and hears nothing meanwhile.
    void home.engine.stopJob("tool", "build");
    await until(() => options.signal.aborted);
  };
  await expect(deploy()).rejects.toThrow("Somebody stopped the build.");
  expect((await report()).deployed).toBeUndefined();
});

test("a folder that needs new settings is built with them, and until then as it was", async () => {
  await deploy();
  const tag = await tagNow();
  await writeRenewed();
  save({
    ...files(tag, 'dockerfile = "New"\n'),
    ...{ "image/Containerfile": undefined, "image/New": "FROM new\n" },
  });
  await home.engine.check();
  expect(await home.engine.findDue()).toEqual([]);
  // On its schedule, the machine still builds what is installed.
  expect(await build()).toContain("Nothing in the image is new");
  await deploy({});
  expect(await home.engine.findDue()).toEqual(due);
  await build();
  expect(await logOf()).toContain("FROM new");
});

const until = async (isSo: () => boolean) => {
  for (let i = 0; !isSo(); i++) {
    if (i > 400) throw new Error("It never happened.");
    await Bun.sleep(5);
  }
};

test("whoever stops a build ends what waits for it, whatever that is", async () => {
  // A first install.
  const commit = save(files("0", "", { "image/endless": "" }));
  const first = home.engine.deploy("tool", commit).catch(String);
  await until(() => calls("build").length === 1);
  expect((await report()).building).toEqual({
    ...{ service: "build", name: "Build Tool" },
  });
  expect(await logOf()).toContain("building FROM debian");
  await home.engine.stopJob("tool", "build");
  expect(await first).toContain("Somebody stopped the build.");
  expect((await report()).deployed).toBeUndefined();
  expect((await report()).building).toBeUndefined();

  // A start by itself. It isn't tried again a few minutes later.
  await deploy({ "image/endless": undefined });
  await writeRenewed();
  save({ "image/endless": "" });
  await home.engine.check();
  await deploy({ "notes.txt": "1" });
  loseImages();
  home.start();
  await home.engine.recover();
  const again = home.engine.start("tool").catch(String);
  await until(() => calls("build").length === 3);
  await home.engine.stopJob("tool", "build");
  expect(await again).toContain("Somebody stopped the build.");
  expect((await report()).problem).toContain("Somebody stopped the build.");
  await home.engine.recover();
  expect(calls("build")).toHaveLength(3);
});

test("a comparison ends as fast as a build, and no app waits for the build of another one", async () => {
  await deploy();
  const other = Object.fromEntries(
    Object.entries(files()).map(([path, text]) => [
      path,
      text!.replaceAll("local/tool", "local/other"),
    ]),
  );
  await home.engine.deploy("other", home.repo.save("other", other));
  home.docker.isSlowToRead = true;
  const steps: string[] = [];
  const first = home.engine
    .runJob("tool", "build", {}, (step) => steps.push(step))
    .catch(String);
  await until(() => steps.some((one) => one.startsWith("Comparing")));
  expect(home.engine.mustWait("build")).toBeTrue();
  expect(home.engine.mustWait("run.sync")).toBeFalse();
  const second = home.engine
    .runJob("other", "build", {}, (step) => steps.push(step))
    .catch(String);
  await until(() => steps.includes("Waiting until another build is done"));
  expect(home.engine.isWaiting("other")).toBeTrue();
  // Meanwhile, somebody uses the app as always.
  await home.engine.restart("other");
  const all = await home.engine.list();
  expect(all.find(({ id }) => id === "other")!.busy).toBeUndefined();
  const at = performance.now();
  await home.engine.stopJob("tool", "build");
  expect(await first).toContain("Somebody stopped it");
  expect(performance.now() - at).toBeLessThan(2000);
  home.docker.isSlowToRead = false;
  // Now it's the turn of the other one.
  expect(await second).toMatchObject({ succeeded: true });
  expect(home.engine.isWaiting("other")).toBeFalse();
});

test("nobody is offered to go back to an image that is gone", async () => {
  await deploy();
  const tag = await tagNow();
  await writeRenewed();
  home.docker.downloads = () => "2";
  await build();
  const [next] = (await report()).built!;
  await deploy({ "compose.yaml": compose(next!.tag) });
  const [snapshot] = (await report()).snapshots;
  expect(snapshot!.images[0]!.image).toBe(`local/tool:${tag}`);
  home.docker.images.delete(`local/tool:${tag}`);
  expect((await report()).snapshots).toEqual([]);
  await expect(home.engine.undo("tool", snapshot!.id)).rejects.toThrow(
    "can't be made exactly the same again",
  );
});

test("a build needs room for twice its last image, and ends before the disk is full", async () => {
  const gigabyte = 1024 ** 3;
  let free = 100 * gigabyte;
  const start = () =>
    home.start({ leastFreeBytes: gigabyte, freeBytes: () => free });
  start();
  await deploy();
  const tag = await tagNow();
  await writeRenewed();
  home.docker.bytes = 5 * gigabyte;
  free = 9 * gigabyte;
  await expect(build()).rejects.toThrow("only 9.0 GB left");
  home.docker.bytes = 1;
  free = 3.9 * gigabyte;
  await expect(build()).rejects.toThrow("only 3.9 GB left");
  free = 4.1 * gigabyte;
  expect(await build()).toContain("Nothing in the image is new");

  save({ "image/endless": "" });
  await home.engine.check();
  const running = build().catch(String);
  await until(() => calls("build").length === 3);
  free = 0.4 * gigabyte;
  expect(await running).toContain(
    "The build ended, because the disk got full. Free up some space, and try again.",
  );
  // Nothing of it stays, and the app goes on.
  expect(calls("remove builder")).toHaveLength(1);
  expect(await home.docker.versionsOf("local/tool")).toEqual([tag]);
  expect((await report()).state).toBe("running");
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
