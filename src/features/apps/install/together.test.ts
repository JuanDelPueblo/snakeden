import { expect, test } from "bun:test";
import { Problem } from "../../../core/drivers.ts";
import { openTestDatabase } from "../../../core/test-database.ts";
import { file, type Session, startSession, Systems } from "./fake-systems.ts";

/** What installs, updates and undos do while machines and other changes come between. */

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
const dataOf = (systems: Systems) =>
  systems.datasets.get("tank/apps/miniflux")!;

async function install(session: Session) {
  const plan = await session.plan(miniflux);
  return session.run("/api/install/start", { ...miniflux, plan: plan.id });
}
async function installed() {
  const systems = new Systems();
  const database = openTestDatabase();
  const session = startSession(systems, database);
  expect((await install(session)).status).toBe("succeeded");
  return { systems, database, session };
}
async function updated() {
  const all = await installed();
  const { systems, session } = all;
  systems.propose(id, "miniflux", newImage);
  const seen = session.app(id)!.updates![0]!;
  const update = { id: seen.id, commit: seen.commit };
  expect(
    (await session.run("/api/apps/action", { id, action: "update", update }))
      .status,
  ).toBe("succeeded");
  return all;
}
const start = (session: Session) =>
  session.run("/api/apps/action", { id, action: "start" });
const undo = (session: Session) =>
  session.run("/api/apps/undo", { id, undo: session.app(id)?.undo?.id });
/** Somebody removes the containers of the app without the den. */
function takeDown(systems: Systems) {
  systems.apps.get(id)!.isDown = true;
  systems.changed();
}
const putInGit = (systems: Systems, from: string, to: string) =>
  systems.files.set(
    composeFile,
    systems.files.get(composeFile)!.replace(from, to),
  );
/** A change of a machine that goes on until the answer is called. */
function changeMachine({ den }: Session, action: string) {
  const { promise, resolve } = Promise.withResolvers<void>();
  den.operations.start(
    {
      title: "Change Home server",
      action,
      target: { kind: "machine", id: "home", name: "Home server" },
      timeoutMs: 1e6,
    },
    () => promise,
  );
  return async () => {
    resolve();
    await Bun.sleep(1);
  };
}

test("a start that takes what Git has never brings back a version that was taken back", async () => {
  const { systems, session } = await updated();
  expect((await undo(session)).status).toBe("succeeded");
  takeDown(systems);
  putInGit(systems, oldImage, newImage);
  expect((await start(session)).problem).toContain("that you went back from");
  expect(systems.apps.get(id)!.isDown).toBeTrue();
  putInGit(systems, newImage, oldImage);
  expect((await start(session)).status).toBe("succeeded");
});

test("nothing starts the new version on the old data before going back is done", async () => {
  const { systems, session } = await updated();
  systems.broken.set("commit", new Problem("GitHub is away."));
  expect((await undo(session)).status).toBe("failed");
  systems.broken.clear();
  expect(dataOf(systems).content).not.toContain(newImage);
  expect((await start(session)).problem).toContain("is going back");
  expect(dataOf(systems).content).not.toContain(newImage);
  expect((await undo(session)).status).toBe("succeeded");
});

test("a start that brings another version keeps a copy of the data first, and can be taken back", async () => {
  const { systems, session } = await installed();
  takeDown(systems);
  expect((await start(session)).status).toBe("succeeded");
  // The same version needs no copy.
  expect(systems.calls).not.toContain("takeSnapshot");
  const before = dataOf(systems).content;

  takeDown(systems);
  putInGit(systems, oldImage, newImage);
  systems.changed();
  // What Git has now isn't what has written the data.
  expect(session.context.records.get(id)!.images!.miniflux).toBe(oldImage);
  expect((await start(session)).status).toBe("succeeded");
  expect([...dataOf(systems).copies.values()]).toEqual([before]);
  await Bun.sleep(150);
  expect(session.app(id)?.undo).toMatchObject({
    version: "2.3.6",
    from: "2.4.0",
    restoresData: true,
  });
  expect((await undo(session)).status).toBe("succeeded");
  expect(systems.apps.get(id)!.images.miniflux).toBe(oldImage);
});

test("an install that is done but not at its address yet says both", async () => {
  const systems = new Systems();
  const session = startSession(systems);
  session.context.ask = async () => undefined;
  const { outcome, problem } = await install(session);
  expect(outcome).toBe(
    "Miniflux was installed, but its address doesn't work yet",
  );
  expect(problem).toContain("nothing answers at news.example.com");
});

test("a removal that leaves the data behind says that the app is gone", async () => {
  const { systems, session } = await installed();
  systems.broken.set("deleteData", new Problem("The disk is away."));
  const { id: seen } = await session.get("/api/apps/removal", { id });
  const body = { id, seen, deleteData: true };
  const { outcome, problem } = await session.run("/api/apps/remove", body);
  expect(outcome).toBe("Miniflux was removed, but its data wasn't deleted");
  expect(problem).toBe("The disk is away.");
});

test("a full disk doesn't undo what an app has done already", async () => {
  const { systems, database, session } = await updated();
  const { records } = session.context;
  // Only the notes about what runs, which the den takes by itself.
  database.run("PRAGMA query_only = ON");
  const isWritten = () => records.get(id)!.images!.miniflux !== newImage;
  putInGit(systems, newImage, "miniflux/miniflux:2.4.1");
  systems.start(id);
  let worked = false;
  await records.during(id, async () => void (worked = true));
  expect(worked).toBeTrue();
  expect(isWritten()).toBeFalse();
  database.run("PRAGMA query_only = OFF");
  await records.during(id, async () => {});
  expect(isWritten()).toBeTrue();
});

test("nothing begins on a machine that restarts, updates its system or is removed", async () => {
  const { session } = await installed();
  for (const action of ["restart", "install-updates", "remove"]) {
    const end = changeMachine(session, action);
    const { id: seen } = await session.get("/api/apps/removal", { id });
    const body = { id, seen, deleteData: false };
    expect((await session.post("/api/apps/remove", body)).problem).toBe(
      `"Change Home server" is still running. Try again when it's done.`,
    );
    const other = { ...miniflux, name: "other", address: "other.example.com" };
    const plan = await session.plan(other);
    expect(
      (await session.post("/api/install/start", { ...other, plan: plan.id }))
        .problem,
    ).toContain("is still running");
    await end();
  }
  changeMachine(session, "update-helper");
  const { id: seen } = await session.get("/api/apps/removal", { id });
  const body = { id, seen, deleteData: false };
  expect((await session.run("/api/apps/remove", body)).status).toBe(
    "succeeded",
  );
});

test("an app on a machine that is off isn't half removed", async () => {
  const { systems, session } = await installed();
  const { id: seen } = await session.get("/api/apps/removal", { id });
  systems.isOffline = true;
  systems.changed();
  const body = { id, seen, deleteData: false };
  expect((await session.post("/api/apps/remove", body)).problem).toContain(
    "Home server doesn't answer",
  );
  expect(session.install(id)).toBeUndefined();
});

test("what is left on a machine that is gone holds nothing and can be forgotten", async () => {
  const { systems, session } = await installed();
  systems.broken.set("commit", new Problem("GitHub is away."));
  const { id: seen } = await session.get("/api/apps/removal", { id });
  const body = { id, seen, deleteData: false };
  expect((await session.run("/api/apps/remove", body)).status).toBe("failed");
  const apply = () =>
    session.post("/api/config/apply", {
      id: "sync",
      seen: [{ id: "a", kind: "change" }],
    });
  expect((await apply()).problem).toContain("is being removed");

  systems.apps.clear();
  systems.changed();
  session.machines.remove("home");
  expect((await apply()).problem).toBeUndefined();
  const left = await session.get("/api/apps/removal", { id });
  expect(left.data?.keptBecause).toBe("Its machine isn't in SnakeDen anymore.");
  expect(left.forget).toContain("/mnt/tank/apps/miniflux");
  expect(left.forget).toContain("Git");
  await session.post("/api/install/forget", { id });
  expect(session.context.records.all()).toEqual([]);
});

test("a machine that joined says why it can't have apps yet", async () => {
  const session = startSession(new Systems());
  session.machines.add({
    id: "garage",
    name: "Garage",
    system: "debian",
    komodoServer: "garage",
    joined: true,
  });
  const site = () => session.get("/api/install/site", { machine: "garage" });
  expect((await site()).problem).toContain("Garage isn't ready for apps yet");
  session.machines.update("garage", { canGetApps: true });
  expect((await site()).problem).toBe(
    'Garage can\'t run apps yet. Open its page and choose "Set up apps".',
  );
});
