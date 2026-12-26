import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { FakeRegistry } from "../../core/fake-registry.ts";
import { DockerError } from "../docker/types.ts";
import { run, type Run } from "../run.ts";
import {
  allIn,
  type AppFiles,
  copyAll,
  fakeValues,
  imageOf,
  read,
  settings,
  TestMachine,
  testTraefik,
  wiki,
} from "./test-machine.ts";
import type { AppReport } from "./types.ts";

let home: TestMachine;
beforeEach(() => {
  home = new TestMachine();
});
afterEach(() => home.remove());

/** Puts a version of the wiki into Git and on the machine. */
async function deploy(tag: string, more?: AppFiles) {
  const commit = home.repo.save("wiki", wiki(tag, more));
  return await home.engine.deploy("wiki", commit);
}
const report = async (): Promise<AppReport> => (await home.engine.list())[0]!;
const downs = () => home.docker.calls.filter((one) => one.startsWith("down"));

/** Another app, which shares nothing with the wiki. */
const films = (more: AppFiles = {}): AppFiles => ({
  "compose.yaml": `services:
  films:
    image: films:1.0
    restart: unless-stopped
`,
  ...more,
});

/** Everything of the wiki must be from the same version. */
function expectVersion(tag: string) {
  const paths = home.layout.app("wiki");
  expect(home.docker.running.get("wiki")).toMatchObject([
    { image: imageOf(tag), state: "running" },
  ]);
  expect(read(join(paths.folder, "wiki.conf"))).toBe(`version = ${tag}\n`);
  expect(read(join(paths.secrets, ".env"))).toBe(
    `PASSWORD="password of ${tag}"\n`,
  );
  expect(read(join(paths.secrets, "key.pem"))).toBe(`key of ${tag}`);
  expect(read(paths.traefik)).toEndWith(`# ${tag}\n`);
  expect(home.openPorts.get("wiki")).toBe("5353/udp");
  expect(home.state("wiki")).not.toHaveProperty("change");
  expect(
    allIn(join(home.root, "deployed")).filter((one) => !one.includes("/")),
  ).toEqual(["wiki"]);
}

test("installs an app and then a new version of it", async () => {
  const steps: string[] = [];
  const first = home.repo.save("wiki", wiki("1"));
  expect(await home.engine.check()).toMatchObject([
    {
      ...{ id: "wiki", state: "missing", changes: { commit: first } },
      files: [
        ...["app.toml", "compose.yaml", "secrets.env", "secrets/key.pem"],
        ...["traefik.yaml", "wiki.conf"],
      ],
    },
  ]);
  const step = (title: string) => steps.push(title);
  const result = await home.engine.deploy("wiki", first, {}, step);
  expect(result).toMatchObject({ succeeded: true, commit: first });
  expect(steps).toEqual([
    "Getting the new version from Git",
    "Checking the new version",
    "Downloading images",
    "Installing the new version",
    "Starting the app",
    "Waiting until it works",
  ]);
  expectVersion("1");
  // The one of the den is only for a machine that has Traefik or the den.
  expect([...home.docker.networks]).toEqual(["proxy"]);
  expect(await report()).toMatchObject({
    about: { name: "Wiki" },
    state: "running",
    deployed: { commit: first },
    services: [
      { name: "web", role: "service", version: "1.0", state: "running" },
      { name: "clean", role: "job", state: "stopped" },
    ],
    snapshots: [],
  });

  await deploy("2");
  expectVersion("2");
  expect(home.data("wiki")).toBe("1\n2\n");
  const now = await report();
  expect(now).not.toHaveProperty("changes");
  expect(now.snapshots).toMatchObject([{ before: "deploy", commit: first }]);
  expect(now.history.map(({ succeeded }) => succeeded)).toEqual([true, true]);
});

test("keeps secrets for root, and gives files to those who read them", async () => {
  const { uid, gid } = statSync(home.root);
  await deploy("1", {
    "app.toml": `${settings()}[secret_files]\n"key.pem" = "${uid}:${gid}"\n`,
  });
  const { secrets, state } = home.layout.app("wiki");
  const modeOf = (path: string) => statSync(path).mode & 0o777;
  expect(modeOf(secrets)).toBe(0o700);
  expect(modeOf(join(secrets, ".env"))).toBe(0o600);
  expect(modeOf(join(secrets, "key.pem"))).toBe(0o400);
  expect(modeOf(state)).toBe(0o600);
  expect(modeOf(join(home.layout.app("wiki").folder, "wiki.conf"))).toBe(0o644);
});

test("Traefik can read its folder as another user, also when nobody may by default", () => {
  const before = process.umask(0o077);
  const other = new TestMachine();
  process.umask(before);
  try {
    expect(statSync(other.layout.traefik).mode & 0o777).toBe(0o755);
  } finally {
    other.remove();
  }
});

test("a version that doesn't work is taken back, with the data", async () => {
  const { commit: first } = await deploy("1");
  const commit = home.repo.save("wiki", wiki("2-crashes"));
  const reports: unknown[] = [];
  const change = home.engine.deploy("wiki", commit, {}, (title, recovery) => {
    if (recovery) reports.push({ title, ...recovery });
  });
  await expect(change).rejects.toThrow(
    "web exited repeatedly, most recently with exit code 1. The version before runs again, with its data from before.",
  );
  const failedAt = "Waiting until it works";
  const title = "Going back to the version before";
  expect(reports).toEqual([
    { title, failedAt, status: "running" },
    { title, failedAt, status: "succeeded" },
  ]);
  expectVersion("1");
  expect(home.data("wiki")).toBe("1\n");
  const now = await report();
  expect(now).toMatchObject({
    state: "running",
    deployed: { commit: first! },
    changes: { commit, failedBefore: { message: expect.any(String) } },
    history: [
      {
        succeeded: false,
        step: "Waiting until it works",
        commit,
        recovery: { title, failedAt, status: "succeeded" },
      },
      { succeeded: true },
    ],
  });
  // Nothing has changed, so there is nothing to undo.
  expect(now.snapshots).toEqual([]);
  expect(home.docker.images).not.toContain(imageOf("2-crashes"));
  expect(await home.engine.logs("wiki", { of: "failed" })).toMatchObject([
    { text: "wiki:2.0-crashes says hello" },
  ]);

  const byItself = { byItself: true };
  const again = home.engine.deploy("wiki", commit, byItself);
  await expect(again).rejects.toThrow("went wrong here before");
  expect(downs()).toHaveLength(3);
});

test.each([
  ["2-sick", "web runs, but its health check fails."],
  ["2-refuses", "Docker says: driver failed programming"],
  ["2-done", 'web ended by itself. If it is meant to, give it restart: "no"'],
])("goes back from %s", async (tag, why) => {
  await deploy("1");
  await expect(deploy(tag)).rejects.toThrow(why);
  expectVersion("1");
  expect(home.data("wiki")).toBe("1\n");
});

test("a new app that doesn't work is taken away again", async () => {
  await expect(deploy("1-crashes")).rejects.toThrow(
    "The app isn't on this machine anymore.",
  );
  const paths = home.layout.app("wiki");
  for (const path of [paths.folder, paths.secrets, paths.data, paths.cache]) {
    expect(existsSync(path)).toBe(false);
  }
  expect(existsSync(paths.traefik)).toBe(false);
  expect(home.openPorts.size).toBe(0);
  expect(home.docker.running.size).toBe(0);
  expect(await report()).toMatchObject({
    state: "missing",
    changes: { failedBefore: {} },
    history: [{ succeeded: false }],
  });
});

test("data from before a new app stays when the app doesn't work", async () => {
  const { data } = home.layout.app("wiki");
  mkdirSync(join(data, "db"), { recursive: true });
  writeFileSync(join(data, "db", "written-by"), "1\n");
  await expect(deploy("2-crashes")).rejects.toThrow();
  expect(home.data("wiki")).toBe("1\n");
});

test.each<[string, AppFiles, string]>([
  [
    "an image that isn't there",
    wiki("2-missing"),
    "Docker can't find something: manifest for wiki:2.0-missing not found",
  ],
  [
    "secrets that nobody has encrypted",
    wiki("2", { "secrets.env": "PASSWORD=hello" }),
    "This file isn't encrypted.",
  ],
  [
    "a value that would change Compose",
    wiki("2", {
      "secrets.env": fakeValues({ PASSWORD: "a", COMPOSE_FILE: "/etc/shadow" }),
    }),
    "Docker uses that name itself",
  ],
  [
    "something that the checks don't allow",
    wiki("2", { "wiki.conf": undefined }),
    "compose.yaml, line 6: The folder of the app has no wiki.conf.",
  ],
])("refuses %s while the app still runs", async (_, files, why) => {
  // To take a file away, it must have been there.
  await deploy("1");
  const commit = home.repo.save("wiki", files);
  const before = downs().length;
  await expect(home.engine.deploy("wiki", commit)).rejects.toThrow(why);
  expect(downs()).toHaveLength(before);
  expectVersion("1");
  expect((await report()).history[0]).toMatchObject({ succeeded: false });
});

test("a new folder begins with what the image has there, as a volume does", async () => {
  const { docker, layout, repo } = home;
  const place = join(layout.app("wiki").data, "db/welcome");
  const contents = (text: string) =>
    docker.contents.set(`${imageOf("1")} /data`, { welcome: text });
  contents("hello");
  await home.engine.deploy("wiki", repo.save("wiki", wiki("1")));
  expect(read(place)).toBe("hello");

  // What is there by now belongs to the app.
  contents("another");
  docker.contents.set(`${imageOf("2")} /data`, { welcome: "new" });
  await home.engine.deploy("wiki", repo.save("wiki", wiki("2")));
  expect(read(place)).toBe("hello");
  writeFileSync(place, "mine");
  await home.engine.restart("wiki");
  expect(read(place)).toBe("mine");
});

test("half of a new folder is never taken for all of it", async () => {
  const { docker, layout, repo } = home;
  await home.engine.deploy("wiki", repo.save("wiki", wiki("1")));
  await home.engine.stop("wiki");
  const folder = join(layout.app("wiki").data, "db");
  rmSync(folder, { recursive: true });
  docker.contents.set(`${imageOf("1")} /data`, { welcome: "hello" });
  // Only a part arrives, and then nothing more.
  const copy = docker.copyFromImage.bind(docker);
  docker.copyFromImage = async (_, __, at) => {
    writeFileSync(join(at, "wel"), "");
    throw new DockerError("no space left on device");
  };
  await expect(home.engine.start("wiki")).rejects.toThrow("full");
  expect(existsSync(folder)).toBeFalse();
  docker.copyFromImage = copy;
  await home.engine.start("wiki");
  expect(allIn(folder)).toEqual(["welcome", "written-by"]);
  expect(allIn(layout.app("wiki").data)).not.toContain(".db.new");
});

test("refuses an image that would keep data where nobody looks", async () => {
  const image = { volumes: ["/data", "/config/"], user: "" };
  home.docker.facts.set("wiki:1.0", image);
  await expect(deploy("1")).rejects.toThrow("web keeps data in /config/");
});

test("refuses names and ports that others have", async () => {
  const port = { port: 5353, protocol: "udp" };
  home.docker.others.push({ name: "x", project: "films", ports: [port] });
  await expect(deploy("1")).rejects.toThrow("films already uses port 5353");
  home.docker.others.splice(0, 1, { name: "wiki-web-1", ports: [] });
  await expect(deploy("1")).rejects.toThrow("already has the name wiki-web-1");
});

test("only installs what is on the main branch now", async () => {
  await deploy("1");
  const { repo, engine } = home;
  repo.git("checkout", "--quiet", "-b", "other");
  const other = repo.save("wiki", wiki("2"));
  repo.git("checkout", "--quiet", "main");
  const why = "isn't on the main branch";
  await expect(engine.deploy("wiki", other)).rejects.toThrow(why);
  await expect(engine.deploy("wiki", "main")).rejects.toThrow(
    "isn't a version",
  );

  const second = repo.save("wiki", wiki("2"));
  await engine.check();
  repo.git("reset", "--quiet", "--hard", "HEAD~1");
  const third = repo.save("wiki", wiki("3"));
  await expect(engine.deploy("wiki", second)).rejects.toThrow(why);
  await engine.deploy("wiki", third);
  expectVersion("3");
  // An older one is on it too. Here it only fails because of the data.
  const older = engine.deploy("wiki", repo.git("rev-parse", "HEAD~1"));
  await expect(older).rejects.toThrow("web exited repeatedly");
});

test("nobody can agree to something else than what they saw", async () => {
  await deploy("1");
  const second = home.repo.save("wiki", wiki("2"));
  const [seen] = await home.engine.check();
  const third = home.repo.save("wiki", wiki("3"));
  const options = { seen: seen!.changes!.id };
  await expect(home.engine.deploy("wiki", third, options)).rejects.toThrow(
    "Git has something else by now.",
  );
  await home.engine.deploy("wiki", second, options);
  expectVersion("2");
});

test("says what Git has that isn't deployed", async () => {
  await deploy("1", { "a.txt": "a\n" });
  const commit = home.repo.save(
    "wiki",
    wiki("2", { "a.txt": undefined, "logo.png": "\0\u0001" }),
  );
  const [app] = await home.engine.check();
  expect(app!.changes).toMatchObject({
    commit,
    images: [{ service: "web", from: "wiki:1.0", to: "wiki:2.0" }],
    problems: [],
  });
  const { files, id } = app!.changes!;
  expect(files.map(({ path, kind, diff }) => [path, kind, !!diff])).toEqual([
    ["a.txt", "removed", true],
    ["compose.yaml", "changed", true],
    ["logo.png", "added", false],
    ["secrets.env", "changed", false],
    ["secrets/key.pem", "changed", false],
    ["traefik.yaml", "changed", true],
    ["wiki.conf", "changed", true],
  ]);
  expect(files.at(-1)!.diff).toBe("@@ -1 +1 @@\n-version = 1\n+version = 2");

  // Something else in the repo makes a new commit, but not another change.
  home.repo.write("home/films/compose.yaml", "services: {}");
  const later = home.repo.commit();
  const [films, wikiNow] = await home.engine.check();
  expect(films).toMatchObject({ id: "films", state: "missing" });
  expect(wikiNow!.changes).toMatchObject({ id, commit: later });

  home.repo.git("rm", "-r", "--quiet", "home/wiki");
  home.repo.commit();
  expect((await home.engine.check())[1]).toMatchObject({
    id: "wiki",
    state: "running",
    goneFromGit: true,
    files: expect.arrayContaining(["compose.yaml", "app.toml"]),
  });
});

test("an app that somebody has stopped stays stopped", async () => {
  await deploy("1");
  await home.engine.stop("wiki");
  expect(home.docker.running.has("wiki")).toBe(false);
  expect(await report()).toMatchObject({ state: "stopped", stopped: true });
  // Its last words are still there.
  expect(await home.engine.logs("wiki")).toHaveLength(1);

  await deploy("2");
  expect(home.docker.running.has("wiki")).toBe(false);
  await home.start().recover();
  expect(home.docker.running.has("wiki")).toBe(false);
  await home.engine.start("wiki");
  expectVersion("2");
  expect(await report()).not.toHaveProperty("stopped");

  // With "docker stop", without a word to the agent.
  home.docker.change("wiki", { state: "exited" });
  await deploy("3");
  expect(await report()).toMatchObject({ state: "stopped", stopped: true });
  expect(home.data("wiki")).toBe("1\n2\n");
  await expect(deploy("4-missing")).rejects.toThrow("can't find");
});

test("an undo brings back data and version, and can be undone", async () => {
  const { commit: first } = await deploy("1");
  await deploy("2");
  const { folder } = (await report()).deployed!;
  const [before] = (await report()).snapshots;
  const undone = await home.engine.undo("wiki", before!.id);
  expect(undone).toMatchObject({ action: "undo", commit: first! });
  expectVersion("1");
  expect(home.data("wiki")).toBe("1\n");
  const now = await report();
  expect(now.changes).toMatchObject({ folder, failedBefore: {} });
  expect(now.snapshots).toMatchObject([
    { id: undone.snapshot!, before: "undo" },
    { id: before!.id },
  ]);

  await home.engine.undo("wiki", undone.snapshot!);
  expectVersion("2");
  expect(home.data("wiki")).toBe("1\n2\n");
  const missing = home.engine.undo("wiki", "../../../etc");
  await expect(missing).rejects.toThrow("isn't a snapshot");
});

test("snapshots have no decrypted secret, and going back decrypts those of its version", async () => {
  // Only root can give a file to somebody else.
  const [user, group] =
    process.getuid!() === 0
      ? [1234, 1235]
      : [process.getuid!(), process.getgid!()];
  const owned = {
    "app.toml": settings(`[secret_files]\n"key.pem" = "${user}:${group}"\n`),
  };
  await deploy("1", owned);
  await deploy("2", owned);
  const { snapshots, secrets, folder } = home.layout.app("wiki");
  const text = allIn(snapshots)
    .map((path) => join(snapshots, path))
    .filter((path) => statSync(path).isFile())
    .map((path) => read(path))
    .join("\n");
  expect(text).toContain("ENC[");
  expect(text).not.toContain("password of 1");
  expect(text).not.toContain("key of 1");

  // Without GitHub. The one that this needs is on the machine.
  rmSync(home.repo.folder, { recursive: true });
  const { snapshots: all } = await report();
  await home.engine.undo("wiki", all[0]!.id);
  expectVersion("1");
  const key = statSync(join(secrets, "key.pem"));
  expect([key.mode & 0o777, key.uid, key.gid]).toEqual([0o400, user!, group!]);
  expect(statSync(secrets).mode & 0o777).toBe(0o700);
  expect(read(join(folder, "secrets/key.pem"))).toContain("ENC[");
});

test("an undo whose secrets can't be opened leaves the app as it is", async () => {
  await deploy("1");
  await deploy("2");
  home.isKeyGone = true;
  const [before] = (await report()).snapshots;
  const undo = () => home.engine.undo("wiki", before!.id);
  const stops = downs().length;
  await expect(undo()).rejects.toThrow("can't decrypt secrets.env");
  expect(downs()).toHaveLength(stops);
  expectVersion("2");
});

test("an update that fails goes back without the key", async () => {
  await deploy("1");
  const commit = home.repo.save("wiki", wiki("2-crashes"));
  home.docker.whileStopping = async () => void (home.isKeyGone = true);
  await expect(home.engine.deploy("wiki", commit)).rejects.toThrow(
    "The version before runs again",
  );
  expectVersion("1");
  expect(allIn(join(home.root, "secrets")).sort()).toEqual([
    ...["wiki", "wiki/.env", "wiki/key.pem"],
  ]);
});

test("snapshots of an agent from before lose their secrets once", async () => {
  await deploy("1");
  await deploy("2");
  const { snapshots, secrets } = home.layout.app("wiki");
  const [id] = allIn(snapshots);
  copyAll(secrets, join(snapshots, id!, "secrets"));
  home.start();
  await home.engine.recover();
  expect(existsSync(join(snapshots, id!, "secrets"))).toBe(false);
  await home.engine.undo("wiki", id!);
  expectVersion("1");
});

test("a disk that gets full loses the oldest snapshots first, and never what the last undo needs", async () => {
  let free = 50;
  home.start({
    readSpace: async () => ({
      usedBytes: 100e9 - free * 1e9,
      totalBytes: 100e9,
    }),
  });
  for (const tag of ["1", "2", "3", "4"]) await deploy(tag);
  const all = (await report()).snapshots.map(({ id }) => id);
  expect(all).toHaveLength(3);
  // Something has kept this image from going away with its version.
  home.docker.images.add("wiki:2.0");
  const state = home.state("wiki");
  writeFileSync(
    home.layout.app("wiki").state,
    JSON.stringify({ ...state, images: [...state.images, "wiki:2.0"] }),
  );
  expect(await home.engine.canMakeSpace()).toBe(false);

  free = 8;
  expect(await home.engine.canMakeSpace()).toBe(true);
  // Each snapshot that goes gives back 7 GB.
  const { snapshots } = home.layout.app("wiki");
  home.start({
    readSpace: async () => {
      const count = allIn(snapshots).filter((one) => !one.includes("/")).length;
      const now = free + (3 - count) * 7;
      return { usedBytes: 100e9 - now * 1e9, totalBytes: 100e9 };
    },
  });
  const steps: string[] = [];
  expect(await home.engine.makeSpace((step) => steps.push(step))).toEqual({
    ...{ snapshots: 1, images: 1 },
  });
  expect(steps).toEqual(["Removing old images", "Removing old snapshots"]);
  expect((await report()).snapshots.map(({ id }) => id)).toEqual(
    all.slice(0, 2),
  );

  // However full it is, the way back stays.
  home.start({
    readSpace: async () => ({ usedBytes: 99e9, totalBytes: 100e9 }),
  });
  expect(await home.engine.makeSpace(() => {})).toEqual({
    ...{ snapshots: 1, images: 0 },
  });
  expect(await home.engine.canMakeSpace()).toBe(false);
  expect(home.docker.images.has("wiki:3.0")).toBe(true);
  await home.engine.undo("wiki", all[0]!);
  expectVersion("3");
});

test("keeps a few snapshots and the image from before", async () => {
  home.start({ keepSnapshots: { count: 2, days: 14 } });
  for (const tag of ["1", "2", "3", "4"]) await deploy(tag);
  const images = (await report()).snapshots.map(({ images }) => images[0]);
  expect(images).toMatchObject([{ image: "wiki:3.0" }, { image: "wiki:2.0" }]);
  expect([...home.docker.images].sort()).toEqual([
    ...["cleaner:1.0", "wiki:3.0", "wiki:4.0"],
  ]);

  // The last one stays, however old it is.
  home.start({ keepSnapshots: { count: 2, days: -1 } });
  await deploy("5");
  expect((await report()).snapshots).toHaveLength(1);
  // An image from before is downloaded again when it is needed.
  await home.engine.undo("wiki", (await report()).snapshots[0]!.id);
  expectVersion("4");
});

test("a removed app leaves its data, unless somebody wants it gone", async () => {
  await deploy("1");
  await deploy("2");
  const { message } = await home.engine.remove("wiki", { keepData: true });
  const [folder] = allIn(home.layout.removed);
  expect(message).toBe(
    `Its data is in ${join(home.layout.removed, folder!)} now.`,
  );
  const kept = join(home.layout.removed, folder!, "db", "written-by");
  expect(read(kept)).toBe("1\n2\n");
  expect(await report()).toMatchObject({ state: "missing", snapshots: [] });
  expect(home.docker.images.size).toBe(0);

  await deploy("3");
  expect(home.data("wiki")).toBe("3\n");
  await home.engine.remove("wiki", { keepData: false });
  expect(
    allIn(home.layout.removed).filter((path) => !path.includes("/")),
  ).toEqual([folder!]);
  for (const place of ["apps", "cache", "deployed", "secrets", "traefik"]) {
    expect(allIn(join(home.root, place))).toEqual([]);
  }
  await expect(home.engine.start("wiki")).rejects.toThrow("isn't on this");
  await expect(home.engine.start("other")).rejects.toThrow("isn't on this");
  expect(allIn(home.layout.states)).toEqual(["wiki.json"]);
});

test("one change at a time for each app, and none while the system changes", async () => {
  const commit = home.repo.save("wiki", wiki("1"));
  home.repo.save("films", films());
  const { engine } = home;
  const first = engine.deploy("wiki", commit);
  await expect(engine.deploy("wiki", commit)).rejects.toThrow("still busy");
  const other = engine.deploy("films", home.repo.git("rev-parse", "HEAD"));
  let isHeld = false;
  const held = engine.hold().then((release) => {
    isHeld = true;
    return release;
  });
  await expect(engine.start("wiki")).rejects.toThrow(
    "busy with its own system",
  );
  expect(isHeld).toBe(false);
  await Promise.all([first, other]);
  (await held)();
  await engine.stop("wiki");
});

/** The agent stopped between passing the checks and recording the new version. */
async function interruptAfterChecks() {
  await deploy("1");
  const checked = Promise.withResolvers<void>();
  home.start({
    atPoint: async (name) => {
      if (name !== "proven") return;
      checked.resolve();
      await new Promise(() => {});
    },
  });
  await Promise.race([
    checked.promise,
    deploy("2").then(() => {
      throw new Error("The update finished before the interruption.");
    }),
  ]);
}

test("rechecks a proven version without restarting running containers", async () => {
  await interruptAfterChecks();
  home.docker.change("wiki", { health: "unhealthy" });
  home.docker.calls.length = 0;
  const [result] = await home.start().recover();
  expect(home.docker.calls).not.toContain("up wiki");
  expect(downs()).toEqual([]);
  expectVersion("2");
  expect((await report()).problem).toContain("health check");
  expect(result?.message).toContain("health check");
});

test("rechecks a proven version after recreating missing containers", async () => {
  await interruptAfterChecks();
  home.docker.running.clear();
  home.docker.behaviours.set(imageOf("2"), "-sick");
  const [result] = await home.start().recover();
  expectVersion("2");
  expect((await report()).problem).toContain("health check");
  expect(result?.message).toContain("health check");
});

test("waits for Traefik to reach a proven version again", async () => {
  await interruptAfterChecks();
  let requests = 0;
  using traefik = await testTraefik((_, response) => {
    response.writeHead(++requests === 1 ? 502 : 200);
    response.end();
  });
  await home
    .start({ traefik, timing: { limitMs: 2000, everyMs: 5 } })
    .recover();
  expect(requests).toBe(2);
  expectVersion("2");
  expect(home.data("wiki")).toBe("1\n2\n");
  expect(await report()).not.toHaveProperty("problem");
});

test("reports an unreachable proven version without restoring old data", async () => {
  await interruptAfterChecks();
  let status = 502;
  using traefik = await testTraefik((_, response) => {
    response.writeHead(status);
    response.end();
  });
  await home.start({ traefik }).recover();
  expectVersion("2");
  expect(home.data("wiki")).toBe("1\n2\n");
  expect((await report()).problem).toContain("Traefik can't reach this app");
  await tenMinutesLater();
  expect((await report()).problem).toContain("Traefik can't reach this app");
  status = 200;
  await tenMinutesLater();
  expect(await report()).not.toHaveProperty("problem");
  expect(home.data("wiki")).toBe("1\n2\n");
});

test("doesn't start without the disk it needs", async () => {
  home.mounts.add("/mnt/films");
  const needs = { "app.toml": settings('needs = ["/mnt/films"]') };
  await deploy("1", needs);
  home.mounts.clear();
  const why = "Nothing is mounted at /mnt/films";
  await expect(home.engine.restart("wiki")).rejects.toThrow(why);
  await expect(deploy("2", needs)).rejects.toThrow(why);
  expect(await report()).toMatchObject({
    state: "running",
    problem: `${why}, and this app needs it.`,
  });

  // After a restart of the machine, Docker has started it already.
  await home.start().recover();
  expect(await report()).toMatchObject({ state: "stopped" });
  home.mounts.add("/mnt/films");
  const ended = new AbortController();
  await home.engine.watch(([app]) => {
    if (app?.state === "running" && !app.busy) ended.abort();
  }, ended.signal);
  expect(home.docker.running.get("wiki")).toHaveLength(1);
});

test("runs an automation and keeps what it said", async () => {
  await deploy("1");
  const { engine, docker } = home;
  expect(await engine.runJob("wiki", "clean")).toMatchObject({ job: "clean" });
  const of = { job: "clean" };
  expect(await engine.logs("wiki", { of })).toMatchObject([
    { service: "clean", text: "clean did something" },
  ]);
  docker.codes.set("clean", 3);
  await expect(engine.runJob("wiki", "clean")).rejects.toThrow("Exit code 3");
  await expect(engine.runJob("wiki", "web")).rejects.toThrow("doesn't have");
  await engine.stop("wiki");
  await expect(engine.runJob("wiki", "clean")).rejects.toThrow("is stopped");
});

/** The wiki with the automations of these lines in place of its own. */
const withJobs = (jobs: string, more: AppFiles = {}): AppFiles => ({
  "app.toml": settings().split("[[job]]")[0] + jobs,
  "compose.yaml": wiki("1")["compose.yaml"]!.replace(
    / {2}clean:\n( {4}.*\n)+/,
    "",
  ),
  ...more,
});
const scan = (more = "") => `[[job]]
name = "Scan it"
service = "web"
command = "echo one | tr n k; echo two >&2; exit 4"
${more}`;

test("a command runs in the part of the app that runs already", async () => {
  await deploy("1", withJobs(scan('user = "www-data"')));
  const { engine, docker } = home;
  await expect(engine.runJob("wiki", "run.scan-it")).rejects.toThrow(
    "Exit code 4",
  );
  expect(docker.calls.at(-1)).toBe("exec wiki web as www-data");
  const lines = await engine.logs("wiki", { of: { job: "run.scan-it" } });
  expect(lines.map(({ text }) => text).sort()).toEqual(["oke", "two"]);

  docker.exec = async (_, { onLine }) => {
    onLine('OCI runtime exec failed: exec: "sh": executable file not found');
    return 127;
  };
  await expect(engine.runJob("wiki", "run.scan-it")).rejects.toThrow(
    "web has no shell",
  );
  docker.change("wiki", { state: "restarting" });
  await expect(engine.runJob("wiki", "run.scan-it")).rejects.toThrow(
    "web doesn't run now",
  );
});

test("a command that goes on is ended with the app, and after a kill", async () => {
  await deploy("1", withJobs(scan().replace(/command = .*/, 'command = "on"')));
  home.docker.endless.add("on");
  const job = home.engine
    .runJob("wiki", "run.scan-it")
    .catch((error) => `${error}`);
  await Bun.sleep(20);
  await home.engine.stopJob("wiki", "run.scan-it");
  expect(await job).toContain("Somebody stopped it");
  const ends = () =>
    home.docker.calls.splice(0).filter((one) => one.startsWith("end exec"));
  expect(ends()).not.toEqual([]);

  // An agent that is killed leaves the run to the next one.
  void home.engine.runJob("wiki", "run.scan-it").catch(() => {});
  await Bun.sleep(20);
  const { run } = home.state("wiki");
  expect(run).toBeString();
  await home.start().recover();
  await Bun.sleep(10);
  expect(ends()).toEqual([`end exec ${run}`]);
  expect(home.state("wiki")).not.toHaveProperty("run");
});

test("a command that nothing can end keeps nobody waiting", async () => {
  await deploy("1", withJobs(scan().replace(/command = .*/, 'command = "on"')));
  home.docker.endless.add("on");
  home.docker.isStuck = true;
  void home.engine.runJob("wiki", "run.scan-it").catch(() => {});
  await Bun.sleep(20);
  await expect(home.engine.stopJob("wiki", "run.scan-it")).rejects.toThrow(
    "waits for something that doesn't answer",
  );
  // The machine was restarted, and nothing runs yet.
  home.docker.running.clear();
  const never = Promise.withResolvers<boolean>();
  const ends = spyOn(home.docker, "endExec").mockReturnValue(never.promise);
  await home.start().recover();
  expect(ends).toHaveBeenCalled();
  expect(await report()).toMatchObject({ state: "running" });
  // Nor the next start.
  never.resolve(false);
  await Bun.sleep(10);
  expect(home.state("wiki")).not.toHaveProperty("run");
  ends.mockClear();
  await home.start().recover();
  expect(ends).not.toHaveBeenCalled();
  ends.mockRestore();
});

test("a command whose line broke is ended, and isn't taken for one that is over", async () => {
  await deploy("1", withJobs(scan()));
  home.docker.exec = async () => undefined;
  await expect(home.engine.runJob("wiki", "run.scan-it")).rejects.toThrow(
    "The connection to the command was lost",
  );
  expect(home.docker.calls.at(-1)).toStartWith("end exec");
  expect(home.state("wiki")).not.toHaveProperty("run");
});

test("what a command has left running at its end is left alone", async () => {
  await deploy("1", withJobs(scan().replace(/command = .*/, 'command = ":"')));
  await home.engine.runJob("wiki", "run.scan-it");
  expect(home.state("wiki")).not.toHaveProperty("run");
  await home.engine.stopJob("wiki", "run.scan-it");
  await home.start().recover();
  expect(home.docker.calls.join()).not.toContain("end exec");
});

test("a run that takes too long is ended, and says so", async () => {
  await deploy("1", withJobs(scan()));
  home.docker.exec = async () => {
    throw new Error("env took longer than 21600 seconds.");
  };
  await expect(home.engine.runJob("wiki", "run.scan-it")).rejects.toThrow(
    "more than 6 hours",
  );
  expect(home.docker.calls.at(-1)).toStartWith("end exec");
});

test("runs belong to an automation until it goes, and follow it to another name", async () => {
  const named = (name: string, more = "echo hi; exit 4") =>
    withJobs(`[[job]]
name = "${name}"
service = "web"
command = "${more}"
`);
  const jobsOf = async () =>
    (await report()).history.flatMap(({ job }) => job ?? []);
  const log = (job: string) => home.engine.logs("wiki", { of: { job } });
  await deploy("1", named("Scan"));
  await home.engine.runJob("wiki", "run.scan").catch(() => {});
  const { jobsSince } = await report();
  await deploy("1", named("Look"));
  expect(await jobsOf()).toEqual(["run.look"]);
  expect(await log("run.look")).toMatchObject([{ text: "hi" }]);
  expect(await log("run.scan")).toEqual([]);
  expect((await report()).jobsSince).toEqual([
    { job: "run.look", at: jobsSince![0]!.at },
  ]);

  // One that does something else at the same place is another one.
  await deploy("1", named("Scan", "true"));
  expect(await jobsOf()).toEqual([]);
  await home.engine.runJob("wiki", "run.scan");
  await deploy("1", withJobs(""));
  expect(await jobsOf()).toEqual([]);
  const before = Date.now();
  await deploy("1", named("Scan", "true"));
  expect(await jobsOf()).toEqual([]);
  expect(await log("run.scan")).toEqual([]);
  const [since] = (await report()).jobsSince!;
  expect(Date.parse(since!.at)).toBeGreaterThanOrEqual(before);
  // The same when the app itself changes too.
  await home.engine.runJob("wiki", "run.scan");
  await deploy("2");
  expect(await jobsOf()).toEqual([]);
});

test("a number that is only spelled in another way is a change of the app", async () => {
  const compose = wiki("1")["compose.yaml"]!;
  const withMask = (mask: string) => ({
    "compose.yaml": compose.replace(
      'environment: ["PASSWORD=${PASSWORD}"]',
      `environment:\n      PASSWORD: "\${PASSWORD}"\n      MASK: ${mask}`,
    ),
  });
  let count = 1;
  await deploy("1", withMask("022"));
  for (const mask of [
    ...["22", '"22"', "1234567890123456789", "1234567890123456780"],
  ]) {
    await deploy("1", withMask(mask));
    expect(downs(), mask).toHaveLength(++count);
  }
  await deploy("1", withMask("1234567890123456780 # the same"));
  expect(downs()).toHaveLength(count);
});

test("the app goes on while only its automations change", async () => {
  await deploy("1");
  const { engine, docker } = home;
  const { folder, secrets } = home.layout.app("wiki");
  const places = [folder, secrets, join(folder, "wiki.conf")];
  const before = places.map((path) => statSync(path).ino);
  const [running] = structuredClone(docker.running.get("wiki")!);
  docker.calls.splice(0);

  await deploy("1", withJobs(scan('schedule = "0 4 * * *"\nenabled = false')));
  let now = await report();
  expect(now.about.jobs).toMatchObject([
    { service: "run.scan-it", isOff: true },
  ]);
  expect(now.changes).toBeUndefined();
  expect(now.snapshots).toEqual([]);
  // With an image of its own, which has to be there first.
  const dump = `  dump: { image: "dump:1.0", profiles: [job], command: go }\n`;
  const compose = wiki("1")["compose.yaml"]!;
  await deploy("1", {
    "app.toml": `${settings()}\n[[job]]\nname = "Dump"\nservice = "dump"\n`,
    "compose.yaml": compose.replace(
      "networks: { proxy: { external",
      `${dump}$&`,
    ),
  });
  await engine.runJob("wiki", "dump");
  now = await report();
  expect(now.about.jobs.map(({ service }) => service)).toEqual([
    "clean",
    "dump",
  ]);
  expect(docker.images.has("dump:1.0")).toBe(true);
  // And when it goes, the image goes too.
  await deploy("1");
  expect(docker.images.has("dump:1.0")).toBe(false);

  expect(docker.calls.filter((one) => /^(up|down)/.test(one))).toEqual([]);
  expect(docker.running.get("wiki")).toEqual([running!]);
  expect(places.map((path) => statSync(path).ino)).toEqual(before);
  expectVersion("1");
  // Anything else still needs a new start.
  await deploy("1", { "app.toml": settings("backup = false") });
  expect(downs()).toHaveLength(1);
});

test("an app that is stopped stays so when its automations change", async () => {
  await deploy("1");
  await home.engine.stop("wiki");
  await deploy("1", withJobs(scan()));
  expect(await report()).toMatchObject({ state: "stopped", stopped: true });
  expect(home.docker.running.has("wiki")).toBe(false);
});

test("a run every few minutes doesn't push the last one of others out", async () => {
  await deploy("1");
  await home.engine.runJob("wiki", "clean");
  await deploy("1", { "app.toml": `${settings()}\n${scan()}` });
  for (let i = 0; i < 40; i++) {
    await home.engine.runJob("wiki", "run.scan-it").catch(() => {});
  }
  const { history } = await report();
  expect(history).toHaveLength(31);
  expect(history.at(-1)).toMatchObject({ job: "clean", succeeded: true });
});

test("tells within a moment when something changes, and how large the data is", async () => {
  await deploy("1");
  const ended = new AbortController();
  const states = new Set<string>();
  let bytes: number | undefined;
  await home.engine.watch(([app]) => {
    bytes ??= app!.data?.bytes;
    states.add(app!.state);
    if (bytes) home.docker.change("wiki", { state: "exited" });
    if (app!.state === "stopped") ended.abort();
  }, ended.signal);
  expect([...states]).toEqual(["running", "stopped"]);
  expect(bytes).toBeGreaterThan(0);
});

/** Makes the first commands that match fail as on a full disk. */
const withFullDisk = (program: string, times: number): Run => {
  let left = times;
  return async (command, options) =>
    command[0] === program && left-- > 0
      ? { code: 1, out: "", error: "cp: No space left on device" }
      : await run(command, options);
};

test("a full disk while the data is saved changes nothing", async () => {
  await deploy("1");
  home.start({ run: withFullDisk("cp", 1) });
  await expect(deploy("2")).rejects.toThrow(
    "The disk of this machine is full. Free up some space, and try again. The version before runs again",
  );
  expectVersion("1");
  // It wasn't the version, so it can be installed later.
  expect((await report()).changes).not.toHaveProperty("failedBefore");
  expect(allIn(home.layout.app("wiki").snapshots)).toEqual([]);
  await expect(
    home
      .start({ leastFreeBytes: Number.MAX_SAFE_INTEGER })
      .deploy("wiki", (await report()).changes!.commit),
  ).rejects.toThrow("GB left");
});

test("when even going back fails, it's tried again until it works", async () => {
  await deploy("1");
  // Files, secrets and data are saved, and then nothing can be copied any more.
  let copies = 0;
  const full: Run = async (command, options) =>
    command[0] === "cp" && ++copies > 3
      ? { code: 1, out: "", error: "No space left on device" }
      : await run(command, options);
  home.start({ run: full });
  const commit = home.repo.save("wiki", wiki("2-crashes"));
  const statuses: string[] = [];
  const attempt = home.engine.deploy("wiki", commit, {}, (_, recovery) => {
    if (recovery) statuses.push(recovery.status);
  });
  await expect(attempt).rejects.toThrow("The disk");
  expect(statuses).toEqual(["running"]);
  expect(await report()).toMatchObject({ problem: expect.any(String) });
  await expect(home.engine.stop("wiki")).rejects.toThrow("The disk");
  expect(home.data("wiki")).toBeUndefined();

  const [result] = await home.start().recover();
  expect(result).toMatchObject({
    succeeded: false,
    action: "deploy",
    recovery: {
      title: "Going back to the version before",
      failedAt: "Waiting until it works",
      status: "succeeded",
    },
  });
  expectVersion("1");
  expect(home.data("wiki")).toBe("1\n");
  expect(await report()).not.toHaveProperty("problem");
});

test("an app doesn't have to wait until the disk has written what is there already", async () => {
  await deploy("1");
  const ran: boolean[] = [];
  const watched: Run = async (command, options) => {
    if (command[0] === "sync") {
      ran.push((await home.docker.containers("wiki")).length > 0);
    }
    return await run(command, options);
  };
  home.start({ run: watched });
  await deploy("2");
  expect(ran.slice(0, 2)).toEqual([true, false]);
});

test("links out of the folder of the app are refused", async () => {
  await deploy("1");
  const place = join(home.repo.folder, "home/wiki/extra");
  symlinkSync("../../README.md", place);
  await expect(deploy("2")).rejects.toThrow("extra is a link that leads out");
  home.repo.write("home/wiki/extra", undefined);
  symlinkSync("wiki.conf", place);
  await deploy("2");
  const { folder } = home.layout.app("wiki");
  expect(read(join(folder, "extra"))).toBe("version = 2\n");
});

test("a damaged file is no reason to forget an app", async () => {
  await deploy("1");
  writeFileSync(home.layout.app("wiki").state, "{");
  const complain = spyOn(console, "error").mockImplementation(() => {});
  await home.start().recover();
  complain.mockRestore();
  expect(await report()).toMatchObject({
    state: "unknown",
    problem: expect.stringContaining("is damaged"),
  });
  await expect(deploy("2")).rejects.toThrow("is damaged");
  expect(home.docker.running.get("wiki")).toHaveLength(1);
});

test("no secret gets into what people see", async () => {
  await deploy("1");
  const secrets = { "secrets.env": fakeValues({ PASSWORD: "very-secret" }) };
  spyOn(home.docker, "up").mockRejectedValueOnce(
    new DockerError("invalid value very-secret for web"),
  );
  await expect(deploy("2", secrets)).rejects.toThrow("invalid value ••• for");
  expect(JSON.stringify(await home.engine.list())).not.toContain("very-secret");
});

test("a token never shows, and the folder is closed to others", async () => {
  chmodSync(home.root, 0o700);
  const seen: string[] = [];
  const watched: Run = (command, options) => {
    seen.push(JSON.stringify([command, options?.environment]));
    return run(command, options);
  };
  const tokenFile = join(home.folder, "it's a token");
  writeFileSync(tokenFile, "very-secret-token");
  const repo = { url: "https://git.invalid/config.git", tokenFile };
  const engine = home.start({ repo, run: watched });
  const complain = spyOn(console, "error").mockImplementation(() => {});
  await expect(engine.check()).rejects.toThrow("can't reach the config repo");
  complain.mockRestore();
  expect(seen.join()).toContain("credential.https://git.invalid.helper");
  expect(seen.join()).not.toContain("very-secret-token");
});

test("looks after an app as soon as Docker answers", async () => {
  await deploy("1");
  home.docker.running.clear();
  const complain = spyOn(console, "error").mockImplementation(() => {});
  const broken = spyOn(home.docker, "containers").mockRejectedValue(
    new DockerError("Docker doesn't answer on this machine."),
  );
  await home.start().recover();
  expect(await report()).toMatchObject({
    ...{ state: "unknown", problem: "Docker doesn't answer on this machine." },
  });
  broken.mockRestore();
  complain.mockRestore();
  const ended = new AbortController();
  await home.engine.watch(([app]) => {
    if (app?.state === "running" && !app.busy) ended.abort();
  }, ended.signal);
  expectVersion("1");
});

test("signs in to a registry before it downloads", async () => {
  const config = join(home.home, ".docker", "config.json");
  mkdirSync(join(home.home, ".docker"), { recursive: true });
  writeFileSync(
    config,
    '{"auths":{"mine.example.com":{"auth":"by hand"}},"psFormat":"x"}',
  );
  const registry = (host: string) =>
    `[[registry]]\nhost = "${host}"\nuser = "octocat"\n`;
  const hosts = registry("ghcr.io") + registry("other.example.com");
  home.repo.write("home/machine.toml", hosts);
  // An app without such an image doesn't need the passwords.
  await deploy("1");
  expect(read(config)).not.toContain("ghcr.io");

  const secret = {
    "compose.yaml": wiki("2")["compose.yaml"]!.replace(
      "wiki:2.0",
      "ghcr.io/example/wiki:2.0",
    ),
  };
  await expect(deploy("2", secret)).rejects.toThrow(
    "The secrets.env of this machine has no REGISTRY_PASSWORD_GHCR_IO",
  );
  const values = { REGISTRY_PASSWORD_GHCR_IO: "token" };
  home.repo.write("home/secrets.env", fakeValues(values));
  await deploy("2", secret);
  expect(JSON.parse(read(config)!)).toEqual({
    auths: {
      "mine.example.com": { auth: "by hand" },
      "ghcr.io": { auth: Buffer.from("octocat:token").toString("base64") },
    },
    psFormat: "x",
  });
  expect(statSync(config).mode & 0o777).toBe(0o600);

  // Only what came from here goes away again.
  const [other] = [registry("docker.io")];
  home.repo.write("home/machine.toml", other);
  const more = { REGISTRY_PASSWORD_DOCKER_IO: "hub" };
  home.repo.write("home/secrets.env", fakeValues(more));
  await deploy("3");
  expect(Object.keys(JSON.parse(read(config)!).auths)).toEqual([
    ...["mine.example.com", "https://index.docker.io/v1/"],
  ]);
});

test("newer versions of what Git names are in the report, also from a private registry", async () => {
  const registry = new FakeRegistry();
  registry.signIns.set("ghcr.io", "octocat:token");
  const name = "ghcr.io/example/wiki";
  registry.publish(`${name}:1.0.0`);
  registry.publish(`${name}:1.0.1`);
  const engine = home.start({ registries: { registry: registry.options } });
  home.repo.write(
    "home/machine.toml",
    '[[registry]]\nhost = "ghcr.io"\nuser = "octocat"\n',
  );
  const values = { REGISTRY_PASSWORD_GHCR_IO: "token" };
  home.repo.write("home/secrets.env", fakeValues(values));
  const files = (image: string) => ({
    "compose.yaml": wiki("1")["compose.yaml"]!.replace("wiki:1.0", image),
  });
  await deploy("1", files(`${name}:1.0.0`));
  expect((await engine.findNewer()).hasNews).toBeTrue();
  const newer = async () => (await engine.list())[0]!.newer;
  expect(await newer()).toEqual([
    { image: `${name}:1.0.0`, to: `${name}:1.0.1` },
  ]);
  expect((await engine.findNewer({ again: true })).hasNews).toBeFalse();

  // Git counts, also while the app still runs the version before.
  registry.publish(`${name}:1.0.2`);
  home.repo.save("wiki", wiki("1", files(`${name}:1.0.1`)));
  await engine.check();
  expect(await newer()).toBeUndefined();
  await engine.findNewer();
  expect(await newer()).toEqual([
    { image: `${name}:1.0.1`, to: `${name}:1.0.2` },
  ]);
});

test("stopping an app ends its automation, and nobody waits for one for hours", async () => {
  await deploy("1");
  const { engine, docker } = home;
  docker.endless.add("clean");
  const job = engine.runJob("wiki", "clean").catch((error) => `${error}`);
  await Bun.sleep(20);
  await expect(engine.restart("wiki")).rejects.toThrow("An automation of this");
  const held = engine.hold({ limitMs: 50 });
  await expect(held).rejects.toThrow("wiki is still busy.");
  await engine.stop("wiki");
  expect(await job).toContain("Somebody stopped the app");
  expect(await report()).toMatchObject({ state: "stopped", stopped: true });
  (await engine.hold())();
});

test("an automation doesn't run without its disk, and its log has a limit", async () => {
  home.mounts.add("/mnt/films");
  await deploy("1", { "app.toml": settings('needs = ["/mnt/films"]') });
  home.mounts.clear();
  await expect(home.engine.runJob("wiki", "clean")).rejects.toThrow(
    "Nothing is mounted at /mnt/films",
  );
  home.mounts.add("/mnt/films");
  home.docker.runOnce = async (_, __, onLine) => {
    for (let i = 0; i < 3000; i++) onLine(`${i} ${"x".repeat(64 * 1024)}`);
    return 0;
  };
  await home.engine.runJob("wiki", "clean");
  const path = join(home.layout.app("wiki").logs, "job-clean.jsonl");
  expect(statSync(path).size).toBeLessThan(2 * 1024 * 1024);
  const lines = await home.engine.logs("wiki", { of: { job: "clean" } });
  expect(lines.at(-1)!.text).toStartWith("2999 xxx");
});

/** What the clock does every ten minutes. */
async function tenMinutesLater() {
  const engine = home.engine as unknown as {
    lastRetry: number;
    lookAfter(): Promise<void>;
  };
  engine.lastRetry = 0;
  await engine.lookAfter();
}

test("what goes wrong only for a moment doesn't leave an app down", async () => {
  await deploy("1");
  // As after a kill in the middle of a restart.
  home.docker.running.clear();
  const up = home.docker.up.bind(home.docker);
  const busy = async () => {
    throw new DockerError("port is already allocated");
  };
  home.docker.up = busy;
  const [failed] = await home.start().recover();
  expect(failed).toMatchObject({ action: "start", succeeded: false });
  expect((await report()).problem).toContain("port is already allocated");
  await tenMinutesLater();
  expect((await report()).history).toHaveLength(2);
  home.docker.up = up;
  await tenMinutesLater();
  expectVersion("1");
  expect(await report()).not.toHaveProperty("problem");

  // The same while an update is taken back.
  let ups = 0;
  home.docker.up = async (project) => {
    if (++ups === 2) await busy();
    await up(project);
  };
  await expect(deploy("2-crashes")).rejects.toThrow("doesn't work now either");
  expect((await report()).problem).toContain("port is already allocated");
  await tenMinutesLater();
  expectVersion("1");
  expect(await report()).not.toHaveProperty("problem");

  // One that runs but isn't well gets the time that it needs.
  const { calls } = home.docker;
  home.docker.up = async (project) => {
    await up(project);
    home.docker.change("wiki", { health: "unhealthy" });
  };
  await expect(home.engine.restart("wiki")).rejects.toThrow("health check");
  const before = calls.length;
  await tenMinutesLater();
  expect(calls).toHaveLength(before);
  home.docker.change("wiki", { health: "healthy" });
  await tenMinutesLater();
  expect(await report()).not.toHaveProperty("problem");
});

test("what a git that was killed has left stops nothing", async () => {
  await deploy("1");
  const { repo } = home.layout;
  writeFileSync(join(repo, "refs/heads/main.lock"), "");
  writeFileSync(join(repo, "refs/deployed/wiki.lock"), "");
  await home.start().recover();
  await deploy("2");
  expect(allIn(repo).filter((path) => path.endsWith(".lock"))).toEqual([]);
});

test("a file that becomes a link doesn't mix up the others", async () => {
  await deploy("1", { "a.conf": "a\n", "b.conf": "old b\n" });
  const place = join(home.repo.folder, "home/wiki/a.conf");
  home.repo.write("home/wiki/a.conf", undefined);
  symlinkSync("wiki.conf", place);
  home.repo.save("wiki", { "b.conf": "new b\n" });
  const [app] = await home.engine.check();
  expect(app!.changes!.files).toEqual([
    { path: "a.conf", kind: "changed" },
    {
      ...{ path: "b.conf", kind: "changed" },
      diff: "@@ -1 +1 @@\n-old b\n+new b",
    },
  ]);
});

test("what is wrong in Git doesn't hide the app that runs", async () => {
  await deploy("1");
  home.repo.save("wiki", { "large.bin": "x".repeat(21 * 1024 * 1024) });
  const [app] = await home.engine.check();
  expect(app).toMatchObject({
    ...{ state: "running", about: { name: "Wiki" } },
    changes: { problems: [expect.stringContaining("is too large")] },
  });
  expect(app).not.toHaveProperty("problem");
});

test("a snapshot that this agent can't read stays", async () => {
  for (const tag of ["1", "2"]) await deploy(tag);
  const { snapshots } = home.layout.app("wiki");
  const [id] = allIn(snapshots);
  writeFileSync(join(snapshots, id!, "snapshot.json"), '{"from":"later"}');
  mkdirSync(join(snapshots, "half-done"));
  home.start({ keepSnapshots: { count: 1, days: 1 } });
  for (const tag of ["3", "4"]) await deploy(tag);
  const left = allIn(snapshots).filter((path) => !path.includes("/"));
  expect(left).toHaveLength(2);
  expect(left).toContain(id!);
  expect((await report()).snapshots).toHaveLength(1);
});

test("a link in its own data is never followed", async () => {
  await deploy("1");
  const { data } = home.layout.app("wiki");
  await home.engine.stop("wiki");
  rmSync(join(data, "db"), { recursive: true });
  symlinkSync("/etc", join(data, "db"));
  await expect(home.engine.start("wiki")).rejects.toThrow("db is a link");
  expect(home.docker.running.has("wiki")).toBe(false);
});

const afterFailure = (tag: string) => ({
  "compose.yaml": wiki(tag)["compose.yaml"]!.replace(
    "unless-stopped",
    "on-failure",
  ),
});

test.each(["running", "restarting", "paused"] as const)(
  "a Docker restart before the first event connection recovers a %s service",
  async (state) => {
    await deploy("1", afterFailure("1"));
    await home.engine.recover();
    home.docker.change("wiki", { state });
    home.docker.restartDaemon();
    expect(home.docker.running.get("wiki")![0]!.state).toBe("exited");
    const ended = new AbortController();
    await home.engine.watch(([app]) => {
      if (app?.state === "running" && !app.busy) ended.abort();
    }, ended.signal);
    expectVersion("1");
  },
);

async function afterDockerRestart(
  recovered: () => boolean,
  beforeRestart?: () => void,
) {
  const ended = new AbortController();
  const ready = Promise.withResolvers<void>();
  const watching = home.engine.watch(() => ready.resolve(), ended.signal);
  try {
    await ready.promise;
    beforeRestart?.();
    home.docker.restartDaemon();
    const until = Date.now() + 4000;
    while (!recovered() && Date.now() < until) await Bun.sleep(10);
    expect(recovered()).toBe(true);
  } finally {
    ended.abort();
    await watching;
  }
}

test("a second Docker restart retries an interrupted service without the normal ten-minute delay", async () => {
  await deploy("1", afterFailure("1"));
  const name = imageOf("1");
  let repeated = false;
  await afterDockerRestart(
    () => {
      const { down } = home.state("wiki");
      if (down && !repeated) {
        repeated = true;
        home.docker.crashing.delete(name);
        home.docker.restartDaemon();
      }
      return (
        repeated &&
        !down &&
        home.docker.running.get("wiki")?.[0]?.state === "running"
      );
    },
    () => home.docker.crashing.add(name),
  );
  expectVersion("1");
}, 10000);

test.each(["always", "unless-stopped"] as const)(
  "at boot a failed Docker start gets another try with restart: %s",
  async (policy) => {
    await deploy("1", {
      "compose.yaml": wiki("1")["compose.yaml"]!.replace(
        "unless-stopped",
        policy,
      ),
    });
    home.docker.change("wiki", {
      state: "exited",
      exitCode: 128,
      failure: "start",
    });
    await home.start().recover();
    expectVersion("1");
    expect(home.state("wiki").down).toBeUndefined();
  },
);

test("one running replica cannot hide another that Docker failed to start", async () => {
  await deploy("1");
  const replicas = home.docker.running.get("wiki")!;
  replicas.push({
    ...replicas[0]!,
    id: "second",
    state: "exited",
    failure: "start",
    exitCode: 128,
  });
  expect(await home.start().recover()).toMatchObject([
    { app: "wiki", action: "start", succeeded: true },
  ]);
  expectVersion("1");
});

test("on reconnect a failed start gets a retry while a normal stop is respected", async () => {
  await deploy("1");
  await home.engine.deploy("films", home.repo.save("films", films()));
  home.docker.change("films", { state: "exited", exitCode: 143 });
  home.docker.change("wiki", {
    state: "exited",
    exitCode: 128,
    failure: "start",
  });
  const image = imageOf("1");
  home.docker.crashing.add(image);
  await afterDockerRestart(() => !!home.state("wiki").down);
  home.docker.crashing.delete(image);
  await afterDockerRestart(
    () =>
      !home.state("wiki").down &&
      home.docker.running.get("wiki")?.[0]?.state === "running",
  );
  expect(home.docker.running.get("films")).toMatchObject([{ state: "exited" }]);
});

test("a Docker restart brings back services after the agent has checked their disks", async () => {
  home.mounts.add("/mnt/films");
  const app = {
    ...afterFailure("1"),
    "app.toml": settings('needs = ["/mnt/films"]'),
  };
  await deploy("1", app);
  const filmsCommit = home.repo.save("films", films());
  await home.engine.deploy("films", filmsCommit);
  home.docker.change("films", { state: "exited" });
  const old = home.docker.running.get("wiki")![0]!.id;
  await afterDockerRestart(() => {
    const web = home.docker.running.get("wiki")?.[0];
    return !!web && web.id !== old && web.state === "running";
  });
  expect(home.docker.running.get("wiki")).toMatchObject([
    { state: "running", restart: "on-failure" },
  ]);
  expect(home.docker.running.get("films")).toMatchObject([{ state: "exited" }]);
});

test("on Docker reconnect the agent waits for the missing disk and respects a stopped app", async () => {
  home.mounts.add("/mnt/films");
  const app = {
    ...afterFailure("1"),
    "app.toml": settings('needs = ["/mnt/films"]'),
  };
  await deploy("1", app);
  const filmsCommit = home.repo.save(
    "films",
    films({
      "compose.yaml": films()["compose.yaml"]!.replace(
        "unless-stopped",
        "on-failure",
      ),
    }),
  );
  await home.engine.deploy("films", filmsCommit);
  await home.engine.stop("films");
  await afterDockerRestart(
    () => home.state("wiki").down?.mount === "/mnt/films",
    () => home.mounts.clear(),
  );
  expect(home.docker.running.has("wiki")).toBe(false);
  expect(home.docker.running.has("films")).toBe(false);
  expect(home.state("films").stopped).toBe(true);
  expect(home.state("wiki").down?.mount).toBe("/mnt/films");
  home.mounts.add("/mnt/films");
  await home.start().recover();
  expect(home.docker.running.get("wiki")).toMatchObject([{ state: "running" }]);
  expect(home.docker.running.has("films")).toBe(false);
});

test("updating an on-failure service respects an external stop", async () => {
  await deploy("1", afterFailure("1"));
  home.docker.change("wiki", { state: "exited", exitCode: 0 });
  await deploy("2", afterFailure("2"));
  expect(await report()).toMatchObject({ state: "stopped", stopped: true });
  expect(home.data("wiki")).toBe("1\n");
  await home.start().recover();
  expect(home.docker.running.has("wiki")).toBe(false);
});

test("a service that starts again only after an error still has to run", async () => {
  const compose = wiki("1-done")["compose.yaml"]!.replace(
    "unless-stopped",
    "on-failure",
  );
  await expect(deploy("1", { "compose.yaml": compose })).rejects.toThrow(
    "web ended by itself.",
  );
});

test("puts other data in the place of the app's, and takes it back", async () => {
  const from = (tag: string) => {
    const data = join(home.folder, "from-backup");
    mkdirSync(join(data, "db"), { recursive: true });
    writeFileSync(join(data, "db", "written-by"), `${tag}\n`);
    return data;
  };
  const { engine } = home;
  await expect(engine.restoreData("wiki", { data: from("1") })).rejects.toThrow(
    "isn't on this machine",
  );
  const { commit: first } = await deploy("1");
  const { commit: second } = await deploy("2");
  const { deployed } = await report();

  // The version of now with older data.
  const { snapshot, ...result } = await engine.restoreData("wiki", {
    data: from("1"),
  });
  expect(result).toMatchObject({ action: "restore", commit: second! });
  expectVersion("2");
  expect(home.data("wiki")).toBe("1\n2\n");
  expect((await report()).snapshots[0]).toMatchObject({
    ...{ id: snapshot!, before: "restore" },
  });

  // The version of then.
  const data = from("1");
  await engine.restoreData("wiki", { data, commit: first! });
  expectVersion("1");
  expect(home.data("wiki")).toBe("1\n");
  expect(existsSync(data)).toBe(false);
  // The version that was left did nothing wrong.
  expect((await report()).changes).toMatchObject({ folder: deployed!.folder });
  expect((await report()).changes).not.toHaveProperty("failedBefore");

  // Data that this version can't read.
  const bad = engine.restoreData("wiki", { data: from("7") });
  await expect(bad).rejects.toThrow("The version before runs again, with");
  expectVersion("1");
  expect(home.data("wiki")).toBe("1\n");
  expect(existsSync(data)).toBe(false);
  expect(home.state("wiki").failed).toEqual([]);

  // What fails before anything happens leaves the data to whoever brought it.
  const wrong = { data: from("1"), commit: "0".repeat(40) };
  await expect(engine.restoreData("wiki", wrong)).rejects.toThrow("isn't on");
  expect(existsSync(data)).toBe(true);
  await engine.stop("wiki");
  await engine.restoreData("wiki", { data });
  expect(await report()).toMatchObject({ state: "stopped", stopped: true });

  // An app that isn't here, with data that somebody has left there.
  await engine.remove("wiki", { keepData: false });
  const place = home.layout.app("wiki").data;
  mkdirSync(place);
  writeFileSync(join(place, "old"), "");
  const { message } = await engine.restoreData("wiki", {
    ...{ data: from("1"), commit: second! },
  });
  expectVersion("2");
  const [aside] = allIn(home.layout.removed);
  expect(message).toContain(join(home.layout.removed, aside!));
  expect(allIn(home.layout.removed)).toEqual([aside!, `${aside}/old`]);
});

test("an app that takes the address of another one isn't installed", async () => {
  await deploy("1");
  const [address, name] = ["traefik.yaml", "compose.yaml"].map(
    (file) => wiki("1")[file]!,
  );
  const thief = {
    "compose.yaml": name!.replace("5353:53", "5454:53"),
    "traefik.yaml": address!
      .replaceAll(/^( {4})wiki:/gm, "$1films:")
      .replace("service: wiki", "service: films"),
    "app.toml": settings(),
    "wiki.conf": "",
    "secrets.env": wiki("1")["secrets.env"],
    "secrets/key.pem": wiki("1")["secrets/key.pem"],
  };
  const commit = home.repo.save("films", thief);
  await expect(home.engine.deploy("films", commit)).rejects.toThrow(
    /The app wiki also has "web" in the network proxy.*already has the address wiki\.example\.com/,
  );
  expect(home.docker.running.has("films")).toBe(false);
  const [app] = (await home.engine.list()).filter(({ id }) => id === "films");
  expect(app!.changes!.problems.join()).toContain("wiki.example.com");
  // It goes away with the problem, although nothing changed in the folder of this app.
  home.repo.git("rm", "-r", "--quiet", "home/wiki");
  home.repo.commit();
  const [now] = (await home.engine.check()).filter(({ id }) => id === "films");
  expect(now!.changes!.problems).toEqual([]);
});

test("an app gets out to Tailscale only while its files say so", async () => {
  const deployFilms = (more: AppFiles) =>
    home.engine.deploy("films", home.repo.save("films", films(more)));
  await deployFilms({ "app.toml": "tailscale = true\n" });
  expect(home.openPorts.get("films")).toBe("br-films");
  // The networks have to be there before the app starts.
  expect(home.docker.calls.slice(-2)).toEqual(["create films", "up films"]);
  await deployFilms({ "app.toml": "tailscale = false\n" });
  expect(home.openPorts.has("films")).toBe(false);

  // What an older agent has written is put right at the start, without a restart of the app.
  await deploy("1");
  home.openPorts.set("wiki", "53/udp");
  home.docker.calls.length = 0;
  await home.start().recover();
  expect(home.openPorts.get("wiki")).toBe("5353/udp");
  expect(home.docker.calls.filter((one) => /^(up|down)/.test(one))).toEqual([]);
});

test("what was found in Git still counts when the next look can't be finished", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  let isStuck = false;
  const engine = home.start({
    run: async (command, options) => {
      if (isStuck && command.includes("blob")) {
        throw new Error("git took too long.");
      }
      return await run(command, options);
    },
  });
  const bad = films()["compose.yaml"]!.replace("films:1.0", "films");
  home.repo.save("films", { "compose.yaml": bad });
  const look = async () =>
    (await engine.check()).map(({ id, state, changes }) => ({
      ...{ id, state },
      files: changes?.mistakes.map(({ file, line }) => `${file}:${line}`),
    }));
  const before = await look();
  expect(before).toEqual([
    { id: "films", state: "missing", files: ["home/films/compose.yaml:3"] },
  ]);
  // Another app has changed, so this one is compared again.
  home.repo.save("wiki", wiki("1"));
  isStuck = true;
  const [same, other] = await look();
  expect(same).toEqual(before[0]!);
  // Nobody knows anything about this one yet.
  expect(other).toMatchObject({ id: "wiki", files: ["home/wiki:undefined"] });
  isStuck = false;
  expect((await look())[1]!.files).toEqual([]);
  log.mockRestore();
});
