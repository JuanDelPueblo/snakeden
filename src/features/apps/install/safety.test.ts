import { expect, spyOn, test } from "bun:test";
import { Problem } from "../../../core/drivers.ts";
import { openTestDatabase } from "../../../core/test-database.ts";
import {
  dump,
  faults,
  file,
  type Session,
  startSession,
  Systems,
} from "./fake-systems.ts";
import { keepImages } from "./images.ts";

/** What people and other tools do between the steps, and what must not be lost then. */

const id = "home/miniflux";
const oldImage = "miniflux/miniflux:2.3.6";
const newImage = "miniflux/miniflux:2.4.0";
const composeFile = file("miniflux/compose.yaml");
const miniflux = {
  machine: "home",
  name: "miniflux",
  template: "miniflux",
  answers: { admin_user: "admin", admin_password: "a chosen password" },
  address: "news.example.com",
  place: "tank/apps",
};
const own = (compose: string, more: object = {}) => ({
  machine: "home",
  name: "own",
  compose,
  answers: {},
  address: "",
  place: "tank/apps",
  ...more,
});
const withFolder = "services:\n  a:\n    image: a:1\n    volumes: ['./x:/x']\n";

const dataOf = (systems: Systems) =>
  systems.datasets.get("tank/apps/miniflux")!;

async function install(session: Session, request: object = miniflux) {
  const plan = await session.plan(request);
  return session.run("/api/install/start", { ...request, plan: plan.id });
}
async function installed() {
  const systems = new Systems();
  const database = openTestDatabase();
  const session = startSession(systems, database);
  expect((await install(session)).status).toBe("succeeded");
  return { systems, database, session };
}
function update(session: Session) {
  const seen = session.app(id)?.updates?.[0];
  return session.run("/api/apps/action", {
    id,
    action: "update",
    ...(seen && { update: { id: seen.id, commit: seen.commit } }),
  });
}
async function updated() {
  const all = await installed();
  all.systems.propose(id, "miniflux", newImage);
  expect((await update(all.session)).status).toBe("succeeded");
  return all;
}
const undo = (session: Session) =>
  session.run("/api/apps/undo", {
    id,
    undo: session.app(id)?.undo?.id ?? "none",
  });
/** An undo whose copy of the data ended with an error. */
async function stuck() {
  const all = await updated();
  all.systems.broken.set("copy-back", new Problem("The job ended."));
  expect((await undo(all.session)).status).toBe("failed");
  all.systems.broken.clear();
  return all;
}
type Stopped = { text?: string; code?: number; problem?: string };
const stop = async (session: Session, undoId = session.app(id)?.undo?.id) =>
  (await session.post("/api/apps/undo/stop", {
    id,
    undo: undoId,
  })) as Stopped;
const apply = (session: Session) =>
  session.post("/api/config/apply", {
    id: "sync",
    seen: [{ id: "a", kind: "change" }],
  });
async function remove(session: Session, deleteData: boolean, app = id) {
  const seen = await session.get("/api/apps/removal", { id: app });
  return session.run("/api/apps/remove", {
    id: app,
    seen: seen.id,
    deleteData,
  });
}

// Going back

test("going back later keeps what was written since the first try", async () => {
  const { systems, session } = await stuck();
  // Somebody starts it in another tool, and people use it.
  systems.start(id);
  dataOf(systems).content += "+a week of work";
  expect((await undo(session)).status).toBe("succeeded");
  const { copies, content } = dataOf(systems);
  expect(content).not.toContain("a week of work");
  expect([...copies.values()].join()).toContain("a week of work");
  // The den still knows the names of all of them, and deletes them after the next update.
  systems.propose(id, "miniflux", "miniflux/miniflux:2.5.0", "me/homelab#2");
  expect((await update(session)).status).toBe("succeeded");
  expect(dataOf(systems).copies.size).toBe(1);
  session.stop();
});

test("a copy whose answer got lost doesn't stand for a later one", async () => {
  const { systems, database, session: first } = await updated();
  const before = systems.calls.length;
  await undo(first);
  const place = systems.calls.slice(before).indexOf("takeSnapshot") + 1;
  first.stop();

  const again = await updated();
  again.systems.arm(place, "hang after");
  await undo(again.session);
  expect(again.systems.calls.at(-1)).toBe("takeSnapshot");
  again.systems.disarm();
  again.session.stop();
  again.systems.start(id);
  dataOf(again.systems).content += "+a week of work";
  const session = startSession(again.systems, again.database);
  expect((await undo(session)).status).toBe("succeeded");
  expect([...dataOf(again.systems).copies.values()].join()).toContain(
    "a week of work",
  );
  session.stop();
  database.close();
});

test("going back from a version that never ran leaves the data alone and says so", async () => {
  const { systems, session } = await installed();
  systems.propose(id, "miniflux", newImage);
  systems.broken.set("update", new Problem("The download failed."));
  expect((await update(session)).status).toBe("failed");
  systems.broken.clear();
  expect(session.app(id)?.undo?.restoresData).toBe(false);
  dataOf(systems).content += "+a week of work";
  expect((await undo(session)).status).toBe("succeeded");
  expect(dataOf(systems).content).toContain("a week of work");
  expect(systems.calls).not.toContain("takeDown");
  expect(systems.files.get(composeFile)).toContain(oldImage);
  session.stop();
});

test("nobody loses data to an answer about the version alone", async () => {
  const { systems, session } = await installed();
  systems.propose(id, "miniflux", newImage);
  systems.broken.set("update", new Problem("The download failed."));
  await update(session);
  systems.broken.clear();
  const seen = session.app(id)!.undo!;
  expect(seen.restoresData).toBe(false);
  // The new version runs for a moment, and someone starts the old one again.
  systems.start(id);
  await Bun.sleep(150);
  expect(session.app(id)?.undo?.restoresData).toBe(true);
  const stale = await session.post("/api/apps/undo", { id, undo: seen.id });
  expect(stale.code).toBe(409);
  systems.apps.get(id)!.images.miniflux = oldImage;
  systems.changed();
  expect(session.app(id)?.undo?.restoresData).toBe(true);
  session.stop();
});

test("nothing is stopped when something else uses the folder", async () => {
  const { systems, session } = await updated();
  systems.otherUsers = ["backup"];
  const failed = await undo(session);
  expect(failed.problem).toContain("backup uses the folder");
  expect(systems.calls).not.toContain("takeDown");
  session.stop();
});

test("config that began during the check keeps the app from being stopped", async () => {
  const { systems, session } = await updated();
  const { installs } = session.den.state.findInstaller("home")!;
  const wait = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const { fetchImages } = installs;
  installs.fetchImages = async (...all) => {
    reached.resolve();
    await wait.promise;
    return fetchImages(...all);
  };
  const { driver } = session.den.state.find("configSources", "sync")!;
  const end = Promise.withResolvers<void>();
  driver.applyConfig = () => end.promise;
  const going = undo(session);
  await reached.promise;
  expect((await apply(session)).problem).toBeUndefined();
  wait.resolve();
  const done = await going;
  expect(done.status).toBe("failed");
  expect(done.problem).toContain("could start the app again");
  expect(systems.calls).not.toContain("takeDown");
  end.resolve();
  await Bun.sleep(5);
  expect((await undo(session)).status).toBe("succeeded");
  session.stop();
});

test("an undo of an app that was deleted elsewhere holds nothing", async () => {
  const { systems, session } = await stuck();
  expect((await apply(session)).code).toBe(409);
  // The live state tells its listeners only about what has changed since the last burst.
  await Bun.sleep(150);
  systems.apps.delete(id);
  session.context.records.remove(id);
  systems.changed();
  expect((await undo(session)).code).toBe(404);
  expect((await session.get("/api/apps/removal", { id })).code).toBe(404);
  expect((await apply(session)).problem).toBeUndefined();
  await Bun.sleep(150);
  expect(session.context.records.notes(id)[0]?.isOver).toBe(true);
  session.stop();
});

test("an install ends what was left of going back", async () => {
  const { systems, session } = await stuck();
  systems.apps.delete(id);
  for (const name of systems.filesOf(id)) systems.files.delete(name);
  systems.changed();
  const record = session.context.records.get(id)!;
  session.context.records.save({ ...record, since: "2020-01-01T00:00:00Z" });
  expect(session.install(id)?.state).toBe("kept");
  expect((await install(session)).status).toBe("succeeded");
  dataOf(systems).content += "+new work";
  expect(session.app(id)?.undo).toBeUndefined();
  expect((await undo(session)).code).toBe(409);
  expect(dataOf(systems).content).toContain("new work");
  session.stop();
});

test("going back can be given up, and the answer says what is there", async () => {
  const { systems, session } = await stuck();
  const before = dataOf(systems).content;
  expect((await apply(session)).code).toBe(409);
  const { text } = await stop(session);
  expect(text).toBe(
    "The data of miniflux wasn't changed. Git has version 2.4.0. miniflux may be stopped. Start it when you want to use it.",
  );
  expect(dataOf(systems).opened.size).toBe(0);
  expect(dataOf(systems).content).toBe(before);
  expect(session.app(id)?.undo).toBeUndefined();
  expect((await apply(session)).problem).toBeUndefined();
  const start = await session.run("/api/apps/action", { id, action: "start" });
  expect(start.status).toBe("succeeded");
  expect(session.den.state.hasBlocked(id)).toBe(false);
  expect((await stop(session, "none")).code).toBe(409);
  session.stop();
});

test("giving up is refused only while the files are half in place", async () => {
  const { systems, session } = await stuck();
  systems.isHalfSwapped = true;
  const refused = await stop(session);
  expect(refused).toMatchObject({ code: 409 });
  expect(refused.problem).toContain("only half back");
  expect((await apply(session)).code).toBe(409);
  systems.isHalfSwapped = false;
  expect((await undo(session)).status).toBe("succeeded");
  session.stop();

  // Without a way to ask, a copy that was begun counts as half in place.
  const second = await stuck();
  delete second.session.den.state.findInstaller("home")!.installs.stopCopy;
  expect((await stop(second.session)).code).toBe(409);
  second.session.stop();
});

test("giving up after the data is back says that it is the old one", async () => {
  const { systems, session } = await updated();
  systems.broken.set("commit", new Problem("GitHub is away."));
  await undo(session);
  systems.broken.clear();
  const { text } = await stop(session);
  expect(text).toContain("is from before the update");
  expect(text).toContain("Git has version 2.4.0");
  expect(text).toContain("may change this older data");
  session.stop();
});

test("data that is only half back can be deleted with the app, but not kept", async () => {
  const { systems, session } = await stuck();
  systems.isHalfSwapped = true;
  systems.calls = [];
  const refused = await remove(session, false);
  expect(refused.code).toBe(409);
  expect(refused.problem).toContain("Finish going back first");
  expect(systems.calls).not.toContain("takeDown");
  expect(session.context.records.get(id)?.stage).toBe("installed");
  expect(session.app(id)?.undo?.unfinished).toBe(true);

  // A deletion that fails doesn't open another way to keep it.
  systems.broken.set("deleteData", new Problem("Not now."));
  expect((await remove(session, true)).status).toBe("failed");
  expect((await remove(session, false)).problem).toContain("Delete it too");
  systems.broken.clear();
  expect((await remove(session, true)).status).toBe("succeeded");
  expect(systems.datasets.size).toBe(0);
  session.stop();
});

test("data that wasn't touched yet can be kept, and a refusal after that costs nothing", async () => {
  const { session } = await stuck();
  const { installs } = session.den.state.findInstaller("home")!;
  const stopCopy = installs.stopCopy!;
  const end = Promise.withResolvers<void>();
  installs.stopCopy = async (...all) => {
    const result = await stopCopy(...all);
    session.den.operations.start(
      {
        title: "Apply changes",
        action: "apply",
        target: { kind: "config", id: "sync", name: "Config" },
        timeoutMs: 1000,
      },
      () => end.promise,
    );
    return result;
  };
  const before = session.context.records.notes(id)[0]!.undo!.job;
  expect((await remove(session, false)).problem).toContain("Apply changes");
  end.resolve();
  await Bun.sleep(5);
  installs.stopCopy = stopCopy;
  expect(session.context.records.notes(id)[0]!.undo!.job).not.toBe(before);
  expect((await undo(session)).status).toBe("succeeded");
  session.stop();

  const second = await stuck();
  expect((await remove(second.session, false)).status).toBe("succeeded");
  expect(second.session.install(id)?.state).toBe("kept");
  expect(second.systems.datasets.size).toBe(1);
  second.session.stop();
});

test("nobody takes down what the den or other apps need, whatever its state", async () => {
  const { systems, session } = await updated();
  const seen = session.app(id)!.undo!.id;
  const removal = await session.get("/api/apps/removal", { id });
  systems.needed.add(id);
  systems.changed();
  expect(session.app(id)).not.toHaveProperty("removable");
  const answers = [
    await session.get("/api/apps/removal", { id }),
    await session.post("/api/apps/remove", {
      id,
      seen: removal.id,
      deleteData: false,
    }),
    await session.post("/api/apps/undo", { id, undo: seen }),
    await session.post("/api/apps/action", { id, action: "stop" }),
  ];
  for (const { problem, code } of answers) {
    expect(problem).toContain("SnakeDen or other apps need it");
    expect(code).toBe(409);
  }
  await Bun.sleep(150);
  expect(session.app(id)?.undo).toBeUndefined();

  // The system can also say so only after the start.
  systems.needed.clear();
  systems.changed();
  const { installs } = session.den.state.findInstaller("home")!;
  const { fetchImages } = installs;
  installs.fetchImages = async (...all) => {
    await fetchImages(...all);
    systems.needed.add(id);
    systems.changed();
  };
  const failed = await session.run("/api/apps/undo", { id, undo: seen });
  expect(failed.status).toBe("failed");
  expect(failed.problem).toContain("SnakeDen or other apps need it");
  expect(systems.calls).not.toContain("takeDown");
  session.stop();
});

test("a disk that is away never counts as deleted data", async () => {
  const { systems, session } = await installed();
  systems.broken.set("deleteData", new Problem("The connection broke.", 504));
  expect((await remove(session, true)).status).toBe("failed");
  expect(session.context.records.get(id)?.removal?.isDeleting).toBe(true);
  systems.broken.clear();
  const away = new Problem("The disk with the folder isn't there.", 503);
  systems.broken.set("measureData", away);
  const seen = await session.get("/api/apps/removal", { id });
  expect(seen.data?.keptBecause).toContain("isn't there");
  expect((await remove(session, true)).code).toBe(409);
  const goOn = await session.post("/api/install/continue", { id });
  expect(goOn.code).toBe(409);

  // It can also go away after the last look.
  systems.broken.clear();
  const { installs } = session.den.state.findInstaller("home")!;
  const { findSecrets } = installs;
  installs.findSecrets = async (...all) => {
    systems.broken.set("measureData", away);
    return findSecrets(...all);
  };
  const now = await session.get("/api/apps/removal", { id });
  systems.broken.clear();
  systems.calls = [];
  const failed = await session.run("/api/apps/remove", {
    id,
    seen: now.id,
    deleteData: true,
  });
  expect(failed.status).toBe("failed");
  expect(systems.calls).not.toContain("deleteData");
  expect(systems.calls).not.toContain("removeSecrets");
  expect(systems.secrets.size).toBe(2);
  expect(session.install(id)?.has).toEqual(["secrets", "data"]);

  installs.findSecrets = findSecrets;
  systems.broken.clear();
  expect((await remove(session, true)).status).toBe("succeeded");
  expect(systems.secrets.size + systems.datasets.size).toBe(0);
  session.stop();
});

test("a removal that leaves a file with passwords works, and says where it is", async () => {
  const text =
    "Delete /etc/komodo/stacks/miniflux/.env on Home server by hand. It has the app's old passwords.";
  for (const deleteData of [true, false]) {
    const { systems, session } = await installed();
    systems.leftover = "/etc/komodo/stacks/miniflux/.env";
    if (deleteData) {
      // It is still known after a removal that stopped in between.
      systems.broken.set("deleteData", new Problem("Not now."));
      const failed = await remove(session, true);
      expect(failed.steps.map(({ title }) => title)).not.toContain(text);
      systems.broken.clear();
    }
    const done = await remove(session, deleteData);
    expect(done.status).toBe("succeeded");
    expect(done.problem).toBeUndefined();
    expect(done.steps.at(-1)).toEqual({ title: text, status: "succeeded" });
    expect(session.install(id)?.state).toBe(deleteData ? undefined : "kept");
    session.stop();
  }
  const { session } = await installed();
  const done = await remove(session, true);
  expect(done.steps.at(-1)?.title).toBe("Deleting its passwords");
  session.stop();
});

test("an app that only has the name of an install is never touched", async () => {
  const systems = new Systems();
  const session = startSession(systems);
  const { git, installs } = session.den.state.findInstaller("home")!;
  const { commit } = git;
  // Somebody makes an app with this name by hand while the install runs.
  const { site } = installs;
  installs.site = async (machineId) => ({
    ...(await site(machineId)),
    composeFile: (name) => file(`apps/${name}/compose.yaml`),
  });
  git.commit = async (...all) => {
    const made = await commit(...all);
    systems.files.set(composeFile, "services:\n  other:\n    image: other:1\n");
    systems.start(id);
    return made;
  };
  const failed = await install(session);
  git.commit = commit;
  expect(failed.problem).toContain("another app named miniflux");
  expect(session.install(id)?.has).not.toContain("app");
  expect(session.context.records.get(id)?.images).toBeUndefined();
  systems.calls = [];
  const seen = await session.get("/api/apps/removal", { id });
  expect(seen.files.toSorted()).toEqual([
    "apps/miniflux/app.toml",
    "apps/miniflux/compose.yaml",
  ]);
  expect((await remove(session, true)).status).toBe("succeeded");
  expect(systems.calls).not.toContain("takeDown");
  expect(systems.calls).not.toContain("forget");
  expect(systems.apps.get(id)).toMatchObject({ isDown: false });
  expect(systems.files.has(composeFile)).toBe(true);
  expect(session.install(id)).toBeUndefined();
  session.stop();
});

test("a removal leaves an app alone that came after a start that failed", async () => {
  const systems = new Systems();
  const session = startSession(systems);
  systems.broken.set("add", new Problem("The machine is away."));
  await install(session);
  systems.broken.clear();
  expect(session.install(id)?.has).toContain("app");
  // The files of the install are gone, and somebody's own app has the name.
  systems.files.clear();
  systems.apps.set(id, { images: { other: "other:1" }, isDown: false });
  systems.changed();
  systems.calls = [];
  expect((await remove(session, true)).status).toBe("succeeded");
  expect(systems.calls).not.toContain("takeDown");
  expect(systems.calls).not.toContain("forget");
  expect(systems.apps.get(id)).toMatchObject({ isDown: false });
  session.stop();
});

// Folders

test("the data of one app can't go into, onto or around that of another", async () => {
  const { systems, session } = await installed();
  systems.files.set(
    file("films/compose.yaml"),
    "services:\n  f:\n    image: f:1\n    volumes: [/srv/films/config:/c]\n",
  );
  systems.files.set(
    file("backup/compose.yaml"),
    "services:\n  b:\n    image: b:1\n    volumes: [/srv:/all]\n",
  );
  systems.start("home/films");
  systems.start("home/backup");
  const plan = (place: string, name = "own") =>
    session.plan(own(withFolder, { place, name }));
  for (const place of [
    "/mnt/tank/apps/miniflux",
    "/mnt/tank/apps/miniflux/database",
    "/mnt//tank/./apps/miniflux/",
    "/srv/films/config",
  ]) {
    expect((await plan(place)).mistakes[0]).toMatchObject({ field: "place" });
  }
  expect((await plan("/srv", "films-2")).mistakes).toBeUndefined();
  expect((await plan("/srv/films", "config")).mistakes[0]!.field).toBe("place");
  expect((await plan("/mnt/tank", "apps")).mistakes[0]!.field).toBe("place");
  // The proposed place, however it is written.
  const same = await plan("/mnt//tank/apps/");
  expect(same.dataPath).toBe("/mnt/tank/apps/own");
  expect(same.notes.join()).not.toContain("isn't kept apart");
  // A tool that opens the folder of all apps doesn't own it.
  expect((await plan("/srv/other")).mistakes).toBeUndefined();
  session.stop();
});

test("data with that of another app in it is neither deleted nor replaced", async () => {
  const { systems, session } = await updated();
  const { records } = session.context;
  const inner = records.get(id)!;
  records.save({
    ...inner,
    id: "home/inner",
    name: "inner",
    title: "Inner",
    stage: "kept",
    made: {
      ...inner.made!,
      data: { ...inner.made!.data!, path: "/mnt/tank/apps/miniflux/inner" },
    },
  });
  expect((await undo(session)).problem).toContain("Inner has its files");
  expect(systems.calls).not.toContain("takeDown");
  const seen = await session.get("/api/apps/removal", { id });
  expect(seen.data?.keptBecause).toContain("Inner has its files");
  expect((await remove(session, true)).code).toBe(409);

  // It can also turn up after the last look.
  records.remove("home/inner");
  const now = await session.get("/api/apps/removal", { id });
  const { installs } = session.den.state.findInstaller("home")!;
  const { forget } = installs;
  installs.forget = async (app) => {
    await forget(app);
    records.save({ ...inner, id: "home/late", title: "Late", stage: "kept" });
  };
  const failed = await session.run("/api/apps/remove", {
    id,
    seen: now.id,
    deleteData: true,
  });
  expect(failed.problem).toContain("Late has its files");
  expect(systems.datasets.size).toBe(1);
  session.stop();
});

// Kept data

test("kept data comes back with the version that wrote it", async () => {
  const { systems, session } = await updated();
  expect((await remove(session, false)).status).toBe("succeeded");
  const plan = await session.plan(miniflux);
  expect(plan.usesKept).toBe(true);
  expect(plan.files[0]!.text).toContain(newImage);
  expect(plan.notes).toContain(
    "The kept data belongs to version 2.4.0, so that one is installed and not 2.3.6 from the catalog.",
  );
  expect((await install(session)).status).toBe("succeeded");
  expect(systems.apps.get(id)?.images.miniflux).toBe(newImage);
  session.stop();
});

test("kept images win unless the catalog surely has newer ones", () => {
  const compose =
    "services:\n  web:\n    image: web:2.0\n  db:\n    image: db:16-x1\n";
  const keep = (kept: Record<string, string>) =>
    keepImages(compose, kept)?.compose;
  expect(keep({ web: "web:1.9", db: "db:16-x1" })).toBeUndefined();
  expect(keep({})).toBeUndefined();
  expect(keep({ web: "web:2.10" })).toContain("web:2.10");
  // These two can't be compared.
  expect(keep({ db: "db:16-y1" })).toContain("db:16-y1");
  expect(keep({ web: "other/web:1.0" })).toContain("other/web:1.0");
  // One that needs to stay keeps the others with it.
  expect(keep({ web: "web:1.9", db: "db:17-x1" })).toContain("web:1.9");
});

test("data of somebody else never counts as that of the install", async () => {
  const systems = new Systems();
  const session = startSession(systems);
  systems.datasets.set("tank/apps/miniflux", {
    id: "tank/apps/miniflux",
    path: "/mnt/tank/apps/miniflux",
    stamp: "s",
    mark: "",
    content: "theirs",
    copies: new Map(),
    opened: new Set(),
  });
  expect((await install(session)).problem).toContain("Other data");
  expect(session.install(id)?.has).toEqual(["secrets"]);
  expect((await remove(session, true)).status).toBe("succeeded");
  expect(session.install(id)).toBeUndefined();
  expect(dataOf(systems).content).toBe("theirs");
  session.stop();
});

test("a removal makes nothing, even when nobody knows what an install made", async () => {
  const { systems: whole, session: first } = await installed();
  first.stop();
  // The first plan asks as often as the one that the start makes again.
  const start = (whole.calls.indexOf("addSecrets") - 1) / 2;
  const place = whole.calls.indexOf("makeData") - start + 1;
  for (const fault of faults) {
    const systems = new Systems();
    const database = openTestDatabase();
    let session = startSession(systems, database);
    const plan = await session.plan(miniflux);
    systems.arm(place, fault);
    await session.run("/api/install/start", { ...miniflux, plan: plan.id });
    expect(systems.calls.at(-1)).toBe("makeData");
    systems.disarm();
    session.stop();
    session = startSession(systems, database);
    systems.calls = [];
    expect((await remove(session, true)).status).toBe("succeeded");
    expect(systems.calls).not.toContain("makeData");
    expect(systems.calls).not.toContain("make");
    expect(systems.datasets.size).toBe(0);
    expect(session.context.records.get(id)).toBeUndefined();
    session.stop();
  }
});

test("an entry whose data can't be deleted here can be forgotten", async () => {
  const { systems, session } = await installed();
  const forget = async () =>
    (await session.post("/api/install/forget", { id })) as Stopped;
  // There is nothing to forget about an app that can be removed.
  expect((await forget()).code).toBe(409);
  expect((await remove(session, false)).status).toBe("succeeded");
  expect((await session.get("/api/apps/removal", { id })).forget).toBe(
    undefined,
  );
  expect((await forget()).code).toBe(409);

  systems.otherUsers = ["backup"];
  const seen = await session.get("/api/apps/removal", { id });
  expect(seen.forget).toBe(
    "The folder /mnt/tank/apps/miniflux stays on Home server. Its passwords stay too.",
  );
  const { text } = await forget();
  expect(text).toBe(seen.forget!);
  expect(session.install(id)).toBeUndefined();
  expect(systems.datasets.size).toBe(1);
  expect(systems.secrets.size).toBe(2);
  session.stop();
});

test("data that the storage refuses to delete can be forgotten too", async () => {
  const { systems, session } = await installed();
  systems.broken.set("deleteData", new Problem("It has another mark.", 409));
  expect((await remove(session, true)).status).toBe("failed");
  const seen = await session.get("/api/apps/removal", { id });
  expect(seen.forget).toBeDefined();
  const { text } = (await session.post("/api/install/forget", {
    id,
  })) as Stopped;
  expect(text).toContain("/mnt/tank/apps/miniflux");
  expect(session.den.state.read().installs).toEqual([]);
  session.stop();
});

// Installing

test("an install goes on with settings that were corrected in Git", async () => {
  const systems = new Systems();
  const session = startSession(systems);
  const { installs } = session.den.state.findInstaller("home")!;
  const { add } = installs;
  installs.add = async (...all) => {
    await add(...all);
    throw new Problem("It isn't healthy.");
  };
  expect((await install(session)).status).toBe("failed");
  installs.add = add;
  const { files } = await session.get("/api/apps/settings", { id });
  const { file: name, version, text } = files[0]!;
  const saved = await session.run("/api/apps/settings", {
    id,
    files: [{ file: name, seen: version, text: `${text}# corrected\n` }],
  });
  expect(saved.status).toBe("succeeded");
  const done = await session.run("/api/install/continue", { id });
  expect(done.status).toBe("succeeded");
  expect(systems.files.get(composeFile)).toContain("# corrected");
  session.stop();
});

for (const [what, service, end = ""] of [
  ["the way to Docker", "use_api_socket: true"],
  ["privileged in capitals", "privileged: True"],
  ["a disk", "devices: ['/dev/sda:/dev/sda']"],
  ["another program", "provider: { type: tool }"],
  ["the processes of the machine", "ipc: host"],
  ["loosened rules", "security_opt: ['seccomp:unconfined']"],
  ["more rights", "cap_add: [NET_ADMIN]"],
  [
    "the network of the machine",
    "networks: [outside]",
    "networks:\n  outside: { external: true, name: host }\n",
  ],
  [
    "the root folder behind a name",
    "volumes: ['all:/host']",
    "volumes:\n  all:\n    driver_opts: { type: none, o: bind, device: / }\n",
  ],
] as const) {
  test(`the plan warns about ${what}`, async () => {
    const session = startSession(new Systems());
    const plan = await session.plan(
      own(`services:\n  a:\n    image: a:1\n    ${service}\n${end}`),
    );
    expect(plan.notes.join()).toMatch(/machine/);
    expect(plan.notes.join()).not.toContain("place of its own");
    session.stop();
  });
}

test("a password that comes back in another spelling stays hidden", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const systems = new Systems();
  const database = openTestDatabase();
  const session = startSession(systems, database);
  const password = 'my"long"password/ä';
  const json = JSON.stringify({ value: password });
  systems.broken.set(
    "addSecrets",
    new Problem(
      `Bad request: ${json} ${JSON.stringify(json)} ${encodeURIComponent(password)}`,
    ),
  );
  const failed = await install(session, {
    ...miniflux,
    answers: { admin_user: "a", admin_password: password },
  });
  const text = log.mock.calls.join();
  log.mockRestore();
  expect(failed.problem).toBe(
    "The passwords couldn't be saved. The server log has the details.",
  );
  expect(text).toContain("Bad request");
  for (const place of [text, dump(database)]) {
    expect(place).not.toContain("long");
  }
  session.stop();
});

test("a password that can't be stored is a mistake at its field, and never repeated", async () => {
  const systems = new Systems();
  const session = startSession(systems);
  const bad = "pa$$word-1";
  const mistakes = [{ field: "admin_password", text: "Leave out $." }];
  const request = {
    ...miniflux,
    answers: { admin_user: "admin", admin_password: bad },
  };
  const plan = await session.plan(request);
  expect(plan.mistakes).toEqual(mistakes);
  const ownPlan = await session.plan(
    own("services:\n  a:\n    image: a:1\n    environment: { K: '${KEY}' }\n", {
      answers: { KEY: bad },
    }),
  );
  expect(ownPlan.mistakes).toEqual([{ field: "KEY", text: "Leave out $." }]);

  systems.broken.set("addSecrets", new Problem("Not now."));
  const log = spyOn(console, "error").mockImplementation(() => {});
  expect((await install(session)).status).toBe("failed");
  log.mockRestore();
  systems.broken.clear();
  const answers = { admin_password: bad };
  const again = await session.post("/api/install/continue", { id, answers });
  expect(again.mistakes).toEqual(mistakes);
  expect(systems.secrets.size).toBe(0);
  session.stop();
});

test("a late retry keeps all files in the folder of the plan", async () => {
  const systems = new Systems();
  const session = startSession(systems);
  systems.broken.set("commit", new Problem("GitHub is away."));
  expect((await install(session)).status).toBe("failed");
  systems.broken.clear();
  // The other apps have moved in the meantime.
  systems.parent = "moved/";
  const done = await session.run("/api/install/continue", { id });
  expect(done.status).toBe("succeeded");
  expect([...systems.files.keys()].sort()).toEqual([
    file("miniflux/app.toml"),
    composeFile,
  ]);
  session.stop();
});

test("what the machine wants people to know is in the plan", async () => {
  const systems = new Systems();
  systems.siteNotes = ["The install sets something up."];
  const session = startSession(systems);
  const plan = await session.plan(miniflux);
  expect(plan.notes).toContain("The install sets something up.");
  session.stop();
});

test("the address of an install that isn't finished is taken", async () => {
  const systems = new Systems();
  const session = startSession(systems);
  systems.broken.set("add", new Problem("The machine is away."));
  await install(session);
  systems.broken.clear();
  const compose = "services:\n  a:\n    image: a:1\n";
  const opens = { service: "a", port: 80 };
  const same = await session.plan(
    own(compose, { opens, address: "News.example.com" }),
  );
  expect(same.mistakes).toEqual([
    { field: "address", text: "Miniflux has this address already." },
  ]);
  const other = await session.plan(
    own(compose, { opens, address: "other.example.com" }),
  );
  expect(other.mistakes).toBeUndefined();
  session.stop();
});

test("an address that is no address is a mistake", async () => {
  const session = startSession(new Systems());
  for (const more of [
    { address: "10.0.0.256" },
    { address: "10.0.0.256", number: 8080 },
    { address: "192.0.2", number: 8080 },
  ]) {
    const plan = await session.plan({ ...miniflux, ...more });
    expect(plan.mistakes[0]!.field).toBe("address");
  }
  session.stop();
});

// Copies before an update

test("without the right to take copies, an update runs as it always did", async () => {
  const { systems, session } = await installed();
  systems.canCopy = false;
  systems.calls = [];
  // Git isn't asked either, because it may be away.
  expect((await update(session)).status).toBe("succeeded");
  expect(systems.calls).toEqual(["foldersOf", "findData", "update"]);
  systems.propose(id, "miniflux", newImage);
  expect((await update(session)).status).toBe("succeeded");
  expect(systems.calls).not.toContain("takeSnapshot");
  expect(session.app(id)?.undo?.restoresData).toBe(false);
  session.stop();
});

test("a copy that fails despite the right stops the update", async () => {
  const { systems, session } = await installed();
  systems.broken.set("takeSnapshot", new Problem("The storage is full."));
  systems.propose(id, "miniflux", newImage);
  expect((await update(session)).problem).toBe("The storage is full.");
  expect(systems.calls).not.toContain("acceptUpdate");
  session.stop();
});

test("where a copy was taken before, no update runs while the storage doesn't answer", async () => {
  const { systems, database, session: first } = await updated();
  first.stop();
  systems.isStorageAway = true;
  let session = startSession(systems, database);
  systems.calls = [];
  const plain = await update(session);
  expect(plain.problem).toBe(
    "No copy of the data of miniflux can be made, because the storage of Home server doesn't answer. Try again when it does.",
  );
  systems.propose(id, "miniflux", "miniflux/miniflux:2.5.0", "me/homelab#2");
  expect((await update(session)).status).toBe("failed");
  expect(systems.calls).not.toContain("acceptUpdate");
  expect(systems.calls).not.toContain("update");
  session.stop();

  systems.isStorageAway = false;
  session = startSession(systems, database);
  expect((await update(session)).status).toBe("succeeded");
  session.stop();
});

test("a den that never took a copy updates while the storage doesn't answer", async () => {
  const { systems, database, session: first } = await installed();
  first.stop();
  systems.isStorageAway = true;
  const session = startSession(systems, database);
  systems.propose(id, "miniflux", newImage);
  expect((await update(session)).status).toBe("succeeded");
  session.stop();
});
