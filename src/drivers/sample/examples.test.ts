import { afterEach, beforeEach, expect, test } from "bun:test";
import { startDen } from "../../core/den.ts";
import { type FileInGit, Problem } from "../../core/drivers.ts";
import type { Api } from "../../core/http.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import type { Operation } from "../../core/types.ts";
import { appsApi } from "../../features/apps/api.ts";
import { installApi } from "../../features/apps/install/api.ts";
import { Records } from "../../features/apps/install/records.ts";
import type {
  InstallForm,
  Removal,
} from "../../features/apps/install/shared.ts";
import { writeExamples } from "./examples.ts";
import { sampleHomelab } from "./index.ts";

/** The real logic of installs, updates, undo and removal, on the pretend homelab. */
let stop: AbortController;
let den: ReturnType<typeof startDen>;
let api: Api;

beforeEach(async () => {
  stop = new AbortController();
  const database = openTestDatabase();
  writeExamples(database, "homelab");
  const { addresses, ...systems } = sampleHomelab("homelab", 0.001);
  den = startDen({ ...systems, database }, stop.signal);
  const records = new Records(database, den.state);
  records.follow(stop.signal);
  const context = { den, records, ...addresses };
  api = { ...appsApi(den, context), ...installApi(context) };
  await until(() => find("immich")?.updates && find("paperless-ngx")?.undo);
});
afterEach(() => stop.abort());

const find = (name: string) =>
  den.state.read().apps.find(({ id }) => id === `home-server/${name}`);
const install = (id: string) =>
  den.state.read().installs.find((one) => one.id === id);

test("the app that leads to all others can't be removed", async () => {
  const { apps } = den.state.read();
  const caddy = apps.find(({ name }) => name === "Caddy")!;
  expect(caddy.removable).toBeUndefined();
  expect(find("immich")?.removable).toBe(true);
  const request = new Request(`http://den?id=${caddy.id}`);
  const answer = (async () =>
    api["/api/apps/removal"]!.GET!(request, undefined as never))();
  await expect(answer).rejects.toThrow("SnakeDen or other apps need it");
});

async function until(matches: () => unknown) {
  for (let tries = 0; !matches(); tries++) {
    if (tries > 2000) throw new Error("This never happened.");
    await Bun.sleep(1);
  }
}

async function post(path: keyof Api, body: object): Promise<Operation> {
  const request = new Request("http://den", {
    method: "POST",
    body: JSON.stringify(body),
  });
  const answer = await api[path]!.POST!(request, undefined as never);
  const { id } = (await answer.json()) as Operation;
  const done = () =>
    den.state
      .read()
      .operations.find((one) => one.id === id && one.status !== "running");
  await until(done);
  return done()!;
}

async function removalOf(id: string): Promise<Removal> {
  const request = new Request(`http://den?id=${id}`);
  const answer = await api["/api/apps/removal"]!.GET!(
    request,
    undefined as never,
  );
  return (await answer.json()) as Removal;
}

test("the app with the bad update gets healthy when it goes back", async () => {
  const id = "home-server/paperless-ngx";
  const { undo, name } = find("paperless-ngx")!;
  expect(undo).toMatchObject({
    version: "2.20.2",
    from: "2.20.3",
    restoresData: true,
  });
  // The app runs the blocked version until the end, which is nothing to show meanwhile.
  const { state } = den;
  const flashes: unknown[] = [];
  for (const name of ["report", "setRecords", "sawInGit"] as const) {
    const change = state[name].bind(state) as (...all: unknown[]) => void;
    state[name] = (...all: unknown[]) => {
      change(...all);
      const { blocked } = find("paperless-ngx") ?? {};
      if (blocked) flashes.push(blocked);
    };
  }
  expect(await post("/api/apps/undo", { id, undo: undo!.id })).toMatchObject({
    status: "succeeded",
  });
  await until(() => find("paperless-ngx")?.updates);
  expect(flashes).toEqual([]);
  expect(find("paperless-ngx")).toMatchObject({
    name,
    state: "running",
    updates: [{ blocked: true }],
  });
  expect(find("paperless-ngx")!.undo).toBeUndefined();
});

test("an update that breaks its app can be taken back, allowed and tried again", async () => {
  const id = "home-server/immich";
  const update = async () => {
    const [next] = find("immich")!.updates!;
    return post("/api/apps/action", {
      id,
      action: "update",
      update: { id: next!.id, commit: next!.commit },
    });
  };
  expect(await update()).toMatchObject({ status: "failed" });
  await until(() => find("immich")?.undo);
  expect(find("immich")).toMatchObject({
    state: "unhealthy",
    undo: {
      version: "v2.4.1",
      from: "v2.5.0",
      restoresData: true,
      leaves: ["/mnt/tank/photos"],
    },
  });

  const { undo } = find("immich")!;
  expect(await post("/api/apps/undo", { id, undo: undo!.id })).toMatchObject({
    status: "succeeded",
  });
  await until(() => find("immich")?.updates?.[0]?.blocked);
  const [blocked] = find("immich")!.updates!;
  const request = new Request("http://den", {
    method: "POST",
    body: JSON.stringify({ id, update: blocked!.id }),
  });
  await api["/api/apps/allow"]!.POST!(request, undefined as never);
  await until(() => !find("immich")?.updates?.[0]?.blocked);
  expect(await update()).toMatchObject({ status: "failed" });
});

test("going back that stopped in the middle can be given up", async () => {
  const id = "home-server/paperless-ngx";
  const { driver } = den.state.find("apps", id)!;
  const { undo } = find("paperless-ngx")!;
  driver.installs!.runFolderJob = async () => {
    throw new Problem("The machine doesn't answer.");
  };
  const body = { id, undo: undo!.id };
  expect(await post("/api/apps/undo", body)).toMatchObject({
    status: "failed",
  });
  await until(() => find("paperless-ngx")?.undo?.unfinished);
  expect(find("paperless-ngx")!.blocked).toBeUndefined();

  const answer = await api["/api/apps/undo/stop"]!.POST!(
    new Request("http://den", { method: "POST", body: JSON.stringify(body) }),
    undefined as never,
  );
  const { text } = (await answer.json()) as { text: string };
  expect(text).toContain("wasn't changed");
  const app = find("paperless-ngx")!;
  expect([app.undo, app.blocked]).toEqual([undefined, undefined]);
  expect(await post("/api/apps/action", { id, action: "start" })).toMatchObject(
    { status: "succeeded" },
  );
});

test("a blocked version that somebody merges can still be allowed", async () => {
  const id = "home-server/paperless-ngx";
  await post("/api/apps/undo", { id, undo: find("paperless-ngx")!.undo!.id });
  await until(() => find("paperless-ngx")?.updates);
  const { entry, driver } = den.state.find("apps", id)!;
  const git = den.state.findFiles(entry)!;
  const [{ file, version: seen, text }] = (await git.driver.readFiles(
    git.files.map((one) => one.file),
  )) as [FileInGit];
  const [proposal] = entry.updates!;
  git.driver.updateArrived(proposal!.id);
  await git.driver.commit(
    [{ file, seen, text: text.replace("2.20.2", "2.20.3") }],
    "Merged on GitHub",
  );
  await driver.checkFiles(id);
  const blocked = [{ service: "web", version: "2.20.3" }];
  expect(find("paperless-ngx")).toMatchObject({ blocked });
  expect(find("paperless-ngx")!.updates).toBeUndefined();

  // Then somebody installs it from there too.
  await driver.changeApp(id, "update", { step: () => {} }).catch(() => {});
  expect(find("paperless-ngx")).toMatchObject({
    services: [{ image: expect.stringContaining("2.20.3") }, {}, {}],
    blocked,
  });

  const allow = (seenThen: object[]) =>
    api["/api/apps/allow"]!.POST!(
      new Request("http://den", {
        method: "POST",
        body: JSON.stringify({ id, blocked: seenThen }),
      }),
      undefined as never,
    );
  await expect(
    (async () => allow([{ service: "web", version: "2.20.4" }]))(),
  ).rejects.toThrow("allowed already");
  expect(find("paperless-ngx")).toMatchObject({ blocked });
  expect((await allow(blocked)).status).toBe(204);
  expect(find("paperless-ngx")!.blocked).toBeUndefined();
});

test("the unfinished install can go on, and the app can go with its data", async () => {
  const id = "cloud-server/linkding";
  expect(install(id)).toMatchObject({ state: "unfinished" });
  expect(await post("/api/install/continue", { id })).toMatchObject({
    status: "succeeded",
  });
  const app = () => den.state.read().apps.find((one) => one.id === id);
  await until(() => app()?.state === "running");
  const { id: seen, data, files } = await removalOf(id);
  expect(files).toHaveLength(2);
  expect(data?.bytes).toBeGreaterThan(0);
  expect(
    await post("/api/apps/remove", { id, seen, deleteData: true }),
  ).toMatchObject({ status: "succeeded" });
  expect(app()).toBeUndefined();
  expect(install(id)).toBeUndefined();
});

test("the form knows the addresses of apps on every machine, also of unfinished ones", async () => {
  const answer = await api["/api/install/site"]!.GET!(
    new Request("http://den?machine=home-server"),
    undefined as never,
  );
  const form = (await answer.json()) as InstallForm;
  expect(form.takenNames).not.toContain("miniflux");
  expect(form.takenAddresses).toContain("miniflux.example.com");
  expect(form.takenAddresses).toContain("linkding.example.com");
  expect(new Set(form.takenAddresses).size).toBe(form.takenAddresses.length);
});

test("the kept data can be deleted, and an app from before keeps its own", async () => {
  const id = "home-server/recipes";
  expect(install(id)).toMatchObject({ state: "kept" });
  const kept = await removalOf(id);
  expect(kept).toMatchObject({ data: { bytes: 1.8e9 }, secrets: 1 });
  await post("/api/apps/remove", { id, seen: kept.id, deleteData: true });
  expect(install(id)).toBeUndefined();

  const grafana = "home-server/grafana";
  const { id: seen, data } = await removalOf(grafana);
  expect(data?.keptBecause).toBeString();
  expect(
    await post("/api/apps/remove", { id: grafana, seen, deleteData: false }),
  ).toMatchObject({ status: "succeeded" });
  expect(find("grafana")).toBeUndefined();
});
