import { afterEach, beforeEach, expect, test } from "bun:test";
import type {
  AppInstalls,
  AppsDriver,
  DataDriver,
  DriverUpdate,
  UpdatesDriver,
} from "../../core/drivers.ts";
import type { SampleKind } from "../../core/settings.ts";
import { fileOf } from "./files.ts";
import { sampleHomelab } from "./index.ts";

let stop: AbortController;
let apps: AppsDriver;
let installs: AppInstalls;
let data: DataDriver;
let git: UpdatesDriver;
let known: DriverUpdate;
const progress = { step: () => {} };

function open(kind: SampleKind) {
  stop = new AbortController();
  known = {};
  const { drivers } = sampleHomelab(kind, 0.001);
  apps = drivers.find((one) => "installs" in one) as AppsDriver;
  data = drivers.find((one) => "dataOf" in one) as DataDriver;
  git = drivers.find((one) => "commit" in one) as UpdatesDriver;
  installs = apps.installs!;
  for (const driver of drivers) {
    void driver.run((update) => Object.assign(known, update), stop.signal);
  }
}
beforeEach(() => open("homelab"));
afterEach(() => stop.abort());

const machineId = "home-server";
const find = (name: string) =>
  known.apps?.find(({ id }) => id === `${machineId}/${name}`);

const compose = (name: string) => `services:
  web:
    image: example/${name}:1.0
    labels:
      homepage.name: Letters
      traefik.http.routers.a.rule: Host(\`${name}.example.com\`)
      traefik.http.routers.a.entrypoints: https
    volumes:
      - /mnt/tank/apps/${name}/files:/files
      - /mnt/tank/scans:/scans:ro
  database:
    image: postgres:18
    volumes:
      - tables:/var/lib/postgresql
`;

/** What the den does for an install, without its own checks. */
async function save(name: string) {
  const secret = `${name.toUpperCase()}_KEY`;
  await installs.addSecrets({ [secret]: "x" }, "mark");
  const { composeFile } = await installs.site(machineId);
  const app = {
    machineId,
    name,
    compose: compose(name),
    composeFile: composeFile(name),
    secrets: { KEY: secret },
  };
  const files = await installs.plan(app, git.readFile);
  return git.commit(
    [{ file: app.composeFile, text: app.compose }, ...files],
    `Add ${name}`,
  );
}
const add = (name: string, commit: string) =>
  installs.add(
    { machineId, name },
    (newest) => git.hasCommit(commit, newest),
    progress,
  );

test("an app comes from its files in Git and leaves without a trace", async () => {
  await expect(add("letters", "0")).rejects.toThrow("haven't arrived");
  const commit = await save("letters");
  await add("letters", commit);
  expect(find("letters")).toMatchObject({
    name: "Letters",
    state: "running",
    removable: true,
    links: [{ url: "https://letters.example.com/" }],
    services: [
      { name: "web", image: "example/letters:1.0" },
      { name: "database", image: "postgres:18" },
    ],
  });
  const id = `${machineId}/letters`;
  expect(await installs.foldersOf(id)).toEqual({
    folders: ["/mnt/tank/apps/letters/files"],
    managed: ["tables"],
  });
  expect(await installs.usersOf(machineId, "/mnt/tank/apps/letters")).toEqual([
    "Letters",
  ]);

  const changes = await installs.planRemoval(id, git.readFile);
  expect(changes).toHaveLength(2);
  await installs.takeDown(id);
  expect(await installs.usersOf(machineId, "/mnt/tank/apps/letters")).toEqual(
    [],
  );
  await git.commit(changes, "Remove Letters");
  await installs.forget(id);
  expect(find("letters")).toBeUndefined();
  expect(await git.readFile(fileOf(id))).toBeUndefined();
  await installs.takeDown(id);
  await installs.forget(id);
});

test("the names that fail do so once", async () => {
  await expect(save("offline")).rejects.toThrow("GitHub doesn't answer");
  await installs.removeSecrets(["OFFLINE_KEY"], "mark");
  await save("offline");
  for (const name of ["stuck", "sick"]) {
    const commit = await save(name);
    await expect(add(name, commit)).rejects.toThrow();
    expect(find(name)?.state).toBe(name === "sick" ? "unhealthy" : undefined);
    await add(name, commit);
    expect(find(name)?.state).toBe("running");
  }
});

test("secrets belong to whoever stored them", async () => {
  await installs.addSecrets({ A: "1" }, "mine");
  await expect(installs.addSecrets({ A: "2" }, "other")).rejects.toThrow();
  await installs.removeSecrets(["A"], "other");
  expect(await installs.findSecrets(["A", "B"], "other")).toEqual(
    new Map([["A", false]]),
  );
  await installs.removeSecrets(["A", "B"], "mine");
  expect(await installs.findSecrets(["A"], "mine")).toEqual(new Map());
});

test("data goes back to what it was, but not while the app has it open", async () => {
  const id = `${machineId}/immich`;
  const { folders } = await installs.foldersOf(id);
  expect(folders).toContain("/mnt/tank/photos");
  const found = (await data.findData("immich", folders))!;
  const size = async () => (await data.measureData(found))!.usedBytes;
  const before = await size();
  await data.takeSnapshot(found, "one");
  while (!known.apps) await Bun.sleep(1);
  await apps.changeApp(id, "restart", progress);
  expect(await size()).toBeGreaterThan(before);

  const from = await data.openSnapshot(found, "one");
  const job = { kind: "copy-back", path: found.path, from } as const;
  await expect(installs.runFolderJob(machineId, "1", job)).rejects.toThrow(
    "still uses",
  );
  await installs.takeDown(id);
  const first = installs.runFolderJob(machineId, "2", job);
  await Bun.sleep(0);
  await expect(installs.runFolderJob(machineId, "3", job)).rejects.toThrow();
  await first;
  await data.closeSnapshot(found, "one");
  // The copy that it needs is closed, so this proves that nothing is copied again.
  await installs.runFolderJob(machineId, "2", job);
  expect(await size()).toBe(before);
  await expect(data.deleteData(found, "mark")).rejects.toThrow();
  await expect(
    data.measureData({ ...found, stamp: "another" }),
  ).rejects.toThrow();
});

test("a folder is deleted only with its own mark", async () => {
  const path = "/srv/apps/letters";
  const run = (id: string, kind: "make" | "delete", mark: string) =>
    installs.runFolderJob("cloud-server", id, {
      kind,
      path,
      mark,
      folders: [],
    });
  await run("1", "make", "mine");
  await run("2", "make", "mine");
  await expect(run("3", "make", "other")).rejects.toThrow("something else");
  await expect(run("4", "delete", "other")).rejects.toThrow("wasn't deleted");
  await run("5", "delete", "mine");
  await run("6", "delete", "mine");
});

test("an app offers to update only once its new version is known", async () => {
  while (!known.apps) await Bun.sleep(1);
  // The updates may be there by now, so this looks at a start that is slow enough.
  stop.abort();
  stop = new AbortController();
  const seen: boolean[] = [];
  let updates = false;
  const { drivers } = sampleHomelab("homelab", 0.05);
  for (const driver of drivers) {
    void driver.run((update) => {
      updates ||= update.updates !== undefined;
      const app = update.apps?.find(({ id }) => id.endsWith("/immich"));
      if (app) seen.push(app.actions.includes("update") === updates);
    }, stop.signal);
  }
  while (!updates || seen.length < 2) await Bun.sleep(1);
  expect(seen).toEqual([true, true]);
});

test("a version comes back as a proposal when Git goes back from it", async () => {
  while (!known.updates || !known.apps) await Bun.sleep(1);
  const id = `${machineId}/immich`;
  const file = fileOf(id);
  const old = (await git.readFile(file))!.text;
  const update = known.updates.find(({ files }) => files.includes(file))!;
  await expect(
    apps.changeApp(id, "update", progress, {
      files: update.files,
      images: update.images,
      accept: () => git.acceptUpdate(update, progress),
      arrived: () => git.updateArrived(update.id),
    }),
  ).rejects.toThrow("isn't healthy");
  expect(find("immich")).toMatchObject({ state: "unhealthy" });
  const own = () => known.updates!.filter(({ files }) => files.includes(file));
  expect(own()).toEqual([]);

  const now = (await git.readFile(file))!;
  await expect(
    git.commit([{ file, seen: "older", text: old }], "Go back"),
  ).rejects.toThrow("have changed");
  await git.commit([{ file, seen: now.version, text: old }], "Go back");
  expect(own()).toMatchObject([{ images: update.images, changes: [{}, {}] }]);
  await installs.takeDown(id);
  await apps.changeApp(id, "update", progress);
  expect(find("immich")).toMatchObject({ state: "running" });
});

test("a homelab without apps can get its first one", async () => {
  stop.abort();
  open("empty");
  const site = await installs.site(machineId);
  expect(site.takenNames).toEqual([]);
  expect(site.address).toBeUndefined();
  expect(await data.dataPlaces()).toMatchObject([{ path: "/mnt/tank/apps" }]);
  await add("letters", await save("letters"));
  expect(find("letters")?.state).toBe("running");
});
