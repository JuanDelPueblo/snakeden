import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { contentId } from "../../../core/content-id.ts";
import { Problem } from "../../../core/drivers.ts";
import { openTestDatabase } from "../../../core/test-database.ts";
import {
  faults,
  file,
  type Session,
  startSession,
  Systems,
} from "./fake-systems.ts";

const id = "home/miniflux";
const miniflux = {
  machine: "home",
  name: "miniflux",
  template: "miniflux",
  answers: { admin_user: "admin", admin_password: "a chosen password" },
  address: "news.example.com",
  place: "tank/apps",
};

async function installed(options: { storage?: boolean } = {}) {
  const systems = new Systems(options);
  const database = openTestDatabase();
  const session = startSession(systems, database);
  const request = {
    ...miniflux,
    place: options.storage === false ? "/srv/apps" : miniflux.place,
  };
  const plan = await session.plan(request);
  const done = await session.run("/api/install/start", {
    ...request,
    plan: plan.id,
  });
  expect(done.status).toBe("succeeded");
  return { systems, database, session };
}

async function remove(session: Session, deleteData: boolean) {
  const seen = await session.get("/api/apps/removal", { id });
  return session.run("/api/apps/remove", { id, seen: seen.id, deleteData });
}

test("what was seen stays the same while nobody changes the app", async () => {
  const { systems, session } = await installed();
  const { state } = session.den;
  const { installs } = state.findInstaller("home")!;
  const shared = file("apps.toml");
  systems.files.set(shared, "miniflux, wiki");
  let isTurned = false;
  const { planRemoval } = installs;
  installs.planRemoval = async (...all) => {
    // A file with other apps, which is a new one whenever one of those changes.
    const now = systems.files.get(shared)!;
    const own = [
      ...(await planRemoval(...all)),
      {
        file: shared,
        seen: contentId(now),
        text: now.replace("miniflux, ", ""),
      },
    ];
    return isTurned ? own.reverse() : own;
  };
  const look = async () =>
    (await session.get("/api/apps/removal", { id })).id as string;

  const seen = await look();
  systems.files.set(shared, "miniflux, wiki, films");
  expect(await look()).toBe(seen);
  // It depends on what the other system has read by then which file comes first.
  isTurned = true;
  expect(await look()).toBe(seen);

  // The size of an app that the den didn't install comes from the storage, which can answer later.
  session.context.records.remove(id);
  const before = await look();
  state.report(state.read().connections[0]!.id, {
    pools: [
      {
        id: "home/tank",
        machineId: "home",
        name: "tank",
        condition: "healthy",
        usage: { usedBytes: 1, totalBytes: 2 },
        toleratesFailures: 1,
        disks: [],
        contents: [{ label: "Miniflux", bytes: 5e9, appId: id }],
      },
    ],
  });
  expect(session.app(id)?.dataBytes).toBe(5e9);
  expect(await look()).toBe(before);
  const done = await session.run("/api/apps/remove", {
    id,
    seen: before,
    deleteData: false,
  });
  expect(done.status).toBe("succeeded");
  expect(systems.files.get(shared)).toBe("wiki, films");
  session.stop();
});

test("why data stays may be told differently, but not whether it's deleted", async () => {
  const { systems, session } = await installed();
  const look = () => session.get("/api/apps/removal", { id });
  const { id: whole } = await look();
  systems.broken.set("measureData", new Problem("Not now.", 503));
  const first = await look();
  expect(first.data?.keptBecause).toContain("Not now.");
  systems.broken.set("measureData", new Problem("It's starting.", 503));
  expect((await look()).id).toBe(first.id);

  const remove = (seen: string, deleteData: boolean) =>
    session.post("/api/apps/remove", { id, seen, deleteData });
  expect((await remove(whole, true)).problem).toContain("can't be deleted");
  // Whoever saw that it stays hasn't agreed to delete it.
  systems.broken.clear();
  expect((await remove(first.id, true)).problem).toContain("has changed");
  const done = await session.run("/api/apps/remove", {
    id,
    seen: first.id,
    deleteData: false,
  });
  expect(done.status).toBe("succeeded");
  expect(systems.datasets.size).toBe(1);
  session.stop();
});

/** Goes on as the page of an unfinished removal does. */
async function goOn(session: Session, deleteData: boolean) {
  const seen = await session.get("/api/apps/removal", { id });
  if (seen.data?.bytes === undefined) {
    return session.run("/api/install/continue", { id });
  }
  const plain = await session.post("/api/install/continue", { id });
  expect(plain.code).toBe(409);
  return session.run("/api/apps/remove", { id, seen: seen.id, deleteData });
}

test("a removal takes everything away in the right order", async () => {
  const { systems, session } = await installed();
  const seen = await session.get("/api/apps/removal", { id });
  expect(seen).toMatchObject({
    files: ["miniflux/compose.yaml", "miniflux/app.toml"],
    data: { bytes: 1000 },
    secrets: 2,
  });
  systems.calls = [];
  const done = await remove(session, true);
  expect(done.status).toBe("succeeded");
  expect(done.title).toBe("Remove Miniflux");
  const changes = ["takeDown", "commit", "forget", "deleteData"];
  expect(
    systems.calls.filter((name) =>
      [...changes, "removeSecrets"].includes(name),
    ),
  ).toEqual([...changes, "removeSecrets"]);
  expect(systems.datasets.size + systems.secrets.size).toBe(0);
  expect(systems.apps.size + systems.files.size).toBe(0);
  expect(session.den.state.read().installs).toEqual([]);
  session.stop();
});

for (const storage of [true, false]) {
  for (const deleteData of [true, false]) {
    for (const fault of faults) {
      test(`a removal goes on after any step (${storage ? "kept apart" : "plain folder"}, ${deleteData ? "delete" : "keep"}, ${fault})`, async () => {
        let count = 1;
        for (; ; count++) {
          const {
            systems,
            database,
            session: first,
          } = await installed({
            storage,
          });
          const seen = await first.get("/api/apps/removal", { id });
          systems.arm(count, fault);
          await first.run("/api/apps/remove", {
            id,
            seen: seen.id,
            deleteData,
          });
          const hasFailed = systems.hasFailed;
          systems.disarm();
          first.stop();
          const session = startSession(systems, database);
          const stage = session.context.records.get(id)?.stage;
          if (stage === "installed") {
            // The first look was refused, so nothing has begun.
            expect(systems.apps.get(id)?.isDown).toBe(false);
            expect(systems.commits).toHaveLength(2);
          } else if (stage === "removing") {
            expect(session.install(id)?.state).toBe("removing");
            if (systems.apps.has(id)) {
              const start = await session.post("/api/apps/action", {
                id,
                action: "start",
              });
              expect(start.problem).toContain("is being removed");
              const apply = await session.post("/api/config/apply", {
                id: "sync",
                seen: [{ id: "a", kind: "change" }],
              });
              expect(apply.problem).toContain("is being removed");
            }
            const done = await goOn(session, deleteData);
            expect(done.status).toBe("succeeded");
          }
          expect(systems.crimes).toEqual([]);
          const data = systems.datasets.size + systems.folders.size;
          if (stage !== "installed") {
            expect(systems.apps.size + systems.files.size).toBe(0);
            expect(systems.commits).toHaveLength(3);
            expect(data).toBe(deleteData ? 0 : 1);
            expect(systems.secrets.size).toBe(deleteData ? 0 : 2);
            expect(session.install(id)?.state).toBe(
              deleteData ? undefined : "kept",
            );
          } else expect(data).toBe(1);
          session.stop();
          if (!hasFailed) break;
        }
        expect(count).toBeGreaterThan(8);
      });
    }
  }
}

async function kept(): Promise<{
  systems: Systems;
  database: Database;
  session: Session;
}> {
  const all = await installed();
  expect((await remove(all.session, false)).status).toBe("succeeded");
  return all;
}

test("kept data comes back with the same app, and only with that one", async () => {
  const { systems, session } = await kept();
  expect(session.install(id)).toMatchObject({
    state: "kept",
    template: "miniflux",
    has: ["secrets", "data"],
    dataBytes: 1000,
  });
  const secrets = structuredClone([...systems.secrets]);
  const content = systems.datasets.get("tank/apps/miniflux")!.content;
  const form = await session.get("/api/install/site", { machine: "home" });
  expect(form.takenNames).toEqual([]);
  const other = await session.plan({
    ...miniflux,
    template: "uptime-kuma",
    answers: {},
  });
  expect(other.mistakes[0]!.field).toBe("name");

  // The password from before is still stored, so nobody has to know it.
  const request = { ...miniflux, answers: { admin_user: "admin" } };
  const plan = await session.plan(request);
  expect(plan.usesKept).toBe(true);
  const done = await session.run("/api/install/start", {
    ...request,
    plan: plan.id,
  });
  expect(done.status).toBe("succeeded");
  expect([...systems.secrets]).toEqual(secrets);
  expect(systems.datasets.get("tank/apps/miniflux")!.content).toStartWith(
    content,
  );
  expect(session.install(id)).toBeUndefined();
  session.stop();
});

test("kept data can be deleted later", async () => {
  const { systems, session } = await kept();
  const keep = await remove(session, false);
  expect(keep.code).toBe(409);
  const done = await remove(session, true);
  expect(done.status).toBe("succeeded");
  expect(done.title).toBe("Delete the data of Miniflux");
  expect(systems.datasets.size + systems.secrets.size).toBe(0);
  expect(session.den.state.read().installs).toEqual([]);
  session.stop();
});

test("nobody deletes clearly more than they saw, or something else", async () => {
  const { systems, session } = await installed();
  const seen = await session.get("/api/apps/removal", { id });
  const body = { id, seen: seen.id, deleteData: true };
  systems.usedBytes = 2e8;
  expect((await session.post("/api/apps/remove", body)).code).toBe(409);
  systems.usedBytes = 1000;
  systems.files.set(file("miniflux/app.toml"), "{}");
  expect((await session.post("/api/apps/remove", body)).code).toBe(409);
  expect(systems.apps.get(id)?.isDown).toBe(false);

  // It can also grow after the last look.
  const now = await session.get("/api/apps/removal", { id });
  const { takeDown } = session.den.state.findInstaller("home")!.installs;
  session.den.state.findInstaller("home")!.installs.takeDown = async (app) => {
    systems.usedBytes = 2e8;
    await takeDown(app);
  };
  const failed = await session.run("/api/apps/remove", {
    ...body,
    seen: now.id,
  });
  expect(failed.status).toBe("failed");
  expect(failed.problem).toContain("clearly more data");
  expect(systems.datasets.size).toBe(1);
  expect((await goOn(session, true)).status).toBe("succeeded");
  expect(systems.datasets.size).toBe(0);
  session.stop();
});

test("data that something else uses stays", async () => {
  const { systems, session } = await installed();
  const seen = await session.get("/api/apps/removal", { id });
  systems.otherUsers = ["backup"];
  const failed = await session.run("/api/apps/remove", {
    id,
    seen: seen.id,
    deleteData: true,
  });
  expect(failed.problem).toContain("backup uses the same folder.");
  expect(systems.datasets.size).toBe(1);
  const now = await session.get("/api/apps/removal", { id });
  expect(now.data!.keptBecause).toBe("backup uses the same folder.");
  session.stop();
});

test("data that nobody can measure is never deleted", async () => {
  const { systems, session } = await installed();
  systems.broken.set(
    "measureData",
    new Problem("Home server is offline.", 503),
  );
  const seen = await session.get("/api/apps/removal", { id });
  expect(seen.data).toEqual({
    keptBecause:
      "Nobody can tell now how much there is. Home server is offline.",
  });
  const refused = await session.post("/api/apps/remove", {
    id,
    seen: seen.id,
    deleteData: true,
  });
  expect(refused.code).toBe(409);
  expect(systems.apps.get(id)?.isDown).toBe(false);
  session.stop();
});

test("an app that the den didn't install loses its files but never its data", async () => {
  const systems = new Systems();
  const app = "home/old";
  systems.files.set(
    file("old/compose.yaml"),
    "services:\n  old:\n    image: old:1\n    volumes: [/mnt/tank/apps/old/x:/x]\n",
  );
  systems.start(app);
  const session = startSession(systems);
  const seen = await session.get("/api/apps/removal", { id: app });
  expect(seen.data!.keptBecause).toContain("didn't install");
  const body = { id: app, seen: seen.id };
  const refused = await session.post("/api/apps/remove", {
    ...body,
    deleteData: true,
  });
  expect(refused.code).toBe(409);
  systems.broken.set("commit", new Problem("GitHub is away."));
  const failed = await session.run("/api/apps/remove", {
    ...body,
    deleteData: false,
  });
  expect(failed.status).toBe("failed");
  expect(session.install(app)?.state).toBe("removing");
  systems.broken.clear();
  const done = await session.run("/api/install/continue", { id: app });
  expect(done.status).toBe("succeeded");
  expect(systems.calls).not.toContain("deleteData");
  expect(systems.calls).not.toContain("delete");
  expect(systems.calls).not.toContain("removeSecrets");
  expect(session.install(app)).toBeUndefined();
  expect(systems.apps.size + systems.files.size).toBe(0);
  session.stop();
});
