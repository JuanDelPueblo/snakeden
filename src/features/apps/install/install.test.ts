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
import type { InstallRequest } from "./shared.ts";

const id = "home/miniflux";
const password = "a chosen password";
const miniflux: InstallRequest = {
  machine: "home",
  name: "miniflux",
  template: "miniflux",
  answers: { admin_user: "admin", admin_password: password },
  address: "news.example.com",
  place: "tank/apps",
};

/** Asks for the plan and confirms it, as the browser does. */
async function install(session: Session, request = miniflux) {
  const plan = await session.plan(request);
  expect(plan.mistakes).toBeUndefined();
  return session.run("/api/install/start", { ...request, plan: plan.id });
}

/** Whatever was made has to be in the records, or nobody would ever find it again. */
function expectRecorded(systems: Systems, session: Session) {
  const has = session.context.records.get(id)?.has ?? [];
  if (systems.secrets.size > 0) expect(has).toContain("secrets");
  if (systems.datasets.size + systems.folders.size > 0) {
    expect(has).toContain("data");
  }
  if (systems.files.size > 0) expect(has).toContain("files");
  if (systems.apps.size > 0) expect(has).toContain("app");
}

test("an install makes everything once and says each step", async () => {
  const systems = new Systems();
  const database = openTestDatabase();
  const session = startSession(systems, database);
  const done = await install(session);
  expect(done.status).toBe("succeeded");
  expect(done.steps.map(({ title }) => title)).toEqual([
    "Saving the passwords",
    "Making the folder for its data",
    "Saving it to Git",
    "Starting Miniflux",
    "Checking that it's healthy",
    "Checking its address",
  ]);
  expect(done.target).toEqual({ kind: "app", id, name: "Miniflux" });
  expect([...systems.secrets.keys()].sort()).toEqual([
    "MINIFLUX_ADMIN_PASSWORD",
    "MINIFLUX_DB_PASSWORD",
  ]);
  expect(systems.secrets.get("MINIFLUX_ADMIN_PASSWORD")!.value).toBe(password);
  expect(systems.secrets.get("MINIFLUX_DB_PASSWORD")!.value).toMatch(
    /^[A-Za-z0-9]{32}$/,
  );
  expect(systems.commits).toHaveLength(2);
  expect(session.install(id)).toBeUndefined();
  expect(session.context.records.get(id)?.made?.template).toBe("miniflux");
  expect(session.app(id)?.removable).toBe(true);
  session.stop();
});

for (const fault of faults) {
  test(`an install goes on after any step when its systems ${fault}`, async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    let count = 1;
    for (; ; count++) {
      const systems = new Systems();
      const database = openTestDatabase();
      let session = startSession(systems, database);
      const plan = await session.plan(miniflux);
      systems.arm(count, fault);
      await session.run("/api/install/start", { ...miniflux, plan: plan.id });
      if (!systems.hasFailed) break;
      systems.disarm();
      expectRecorded(systems, session);
      session.stop();

      session = startSession(systems, database);
      const left = session.install(id);
      if (left) {
        expect(left.state).toBe("unfinished");
        expect(left.template).toBe("miniflux");
        const answers = left.needs && { admin_password: password };
        const again = await session.run("/api/install/continue", {
          id,
          answers,
        });
        expect(again.status).toBe("succeeded");
      } else if (session.context.records.get(id)?.stage !== "installed") {
        expect((await install(session)).status).toBe("succeeded");
      }
      expect(session.install(id)).toBeUndefined();
      expect(session.app(id)?.state).toBe("running");
      expect(systems.commits).toHaveLength(2);
      expect(systems.secrets.size).toBe(2);
      expect(systems.datasets.size).toBe(1);
      expect(systems.secrets.get("MINIFLUX_ADMIN_PASSWORD")!.value).toBe(
        password,
      );
      expect(systems.crimes).toEqual([]);

      const everything = [
        dump(database),
        JSON.stringify(session.den.state.read()),
        log.mock.calls.join(),
      ].join();
      for (const { value } of systems.secrets.values()) {
        expect(everything).not.toContain(value);
      }
      session.stop();
    }
    expect(count).toBeGreaterThan(12);
    log.mockRestore();
  });
}

test("an install that stopped can be removed at any stage, and leaves nothing", async () => {
  for (const fault of faults) {
    for (let count = 1; ; count++) {
      const systems = new Systems();
      const database = openTestDatabase();
      let session = startSession(systems, database);
      const plan = await session.plan(miniflux);
      systems.arm(count, fault);
      await session.run("/api/install/start", { ...miniflux, plan: plan.id });
      if (!systems.hasFailed) break;
      systems.disarm();
      session.stop();
      session = startSession(systems, database);
      if (session.install(id)) {
        const seen = await session.get("/api/apps/removal", { id });
        const done = await session.run("/api/apps/remove", {
          id,
          seen: seen.id,
          deleteData: true,
        });
        expect(done.status).toBe("succeeded");
        expect(systems.secrets.size).toBe(0);
        expect(systems.datasets.size).toBe(0);
        expect(systems.files.size).toBe(0);
        expect(systems.apps.size).toBe(0);
        expect(session.context.records.get(id)).toBeUndefined();
      }
      expect(systems.crimes).toEqual([]);
      session.stop();
    }
  }
});

test("what to do first stays until it's done, also after a restart and with kept data", async () => {
  const systems = new Systems();
  const database = openTestDatabase();
  let session = startSession(systems, database);
  const vaultwarden = {
    machine: "home",
    name: "vaultwarden",
    template: "vaultwarden",
    answers: {},
    address: "vault.example.com",
    place: "tank/apps",
  };
  const app = { id: "home/vaultwarden" };
  const done = () => session.post("/api/install/first-step-done", app);
  const remove = async (deleteData: boolean) => {
    const seen = await session.get("/api/apps/removal", app);
    const body = { ...app, seen: seen.id, deleteData };
    const removed = await session.run("/api/apps/remove", body);
    expect(removed.status).toBe("succeeded");
  };
  expect((await done()).code).toBe(404);
  await install(session, vaultwarden);
  const important = {
    firstStep: expect.stringContaining("SIGNUPS_ALLOWED"),
    firstStepIsImportant: true,
  };
  expect(session.app(app.id)).toMatchObject(important);
  session.stop();

  session = startSession(systems, database);
  expect(session.app(app.id)).toMatchObject(important);
  await done();
  expect(session.app(app.id)).not.toHaveProperty("firstStep");
  expect(session.app(app.id)).not.toHaveProperty("firstStepIsImportant");
  session.stop();

  // The account is in the data, so nothing has to be done again as long as that is there.
  session = startSession(systems, database);
  expect(session.app(app.id)).not.toHaveProperty("firstStep");
  await remove(false);
  await install(session, vaultwarden);
  expect(session.app(app.id)).not.toHaveProperty("firstStep");
  await remove(true);
  await install(session, vaultwarden);
  expect(session.app(app.id)).toMatchObject(important);
  session.stop();
});

test("nobody installs another plan than the one they saw", async () => {
  const systems = new Systems();
  const session = startSession(systems);
  const plan = await session.plan(miniflux);
  const other = await session.run("/api/install/start", {
    ...miniflux,
    address: "other.example.com",
    plan: plan.id,
  });
  expect(other.code).toBe(409);
  systems.files.set(file("miniflux/app.toml"), "something new");
  const stale = await session.run("/api/install/start", {
    ...miniflux,
    plan: plan.id,
  });
  expect(stale.code).toBe(409);
  expect(systems.secrets.size).toBe(0);
  expect(session.den.state.read().installs).toEqual([]);
  session.stop();
});

test("only one of two installs with the same name begins", async () => {
  const systems = new Systems();
  const session = startSession(systems);
  const plan = await session.plan(miniflux);
  const body = { ...miniflux, plan: plan.id };
  const both = await Promise.all([
    session.run("/api/install/start", body),
    session.run("/api/install/start", body),
  ]);
  expect(both.filter(({ status }) => status === "succeeded")).toHaveLength(1);
  expect(systems.commits).toHaveLength(2);
  session.stop();
});

test("a password that belongs to something else is never used or removed", async () => {
  const systems = new Systems();
  const session = startSession(systems);
  const foreign = { value: "foreign value", mark: "someone else" };
  systems.secrets.set("MINIFLUX_DB_PASSWORD", foreign);
  const plan = await session.plan(miniflux);
  expect(plan.mistakes[0]!.field).toBe("name");

  // It can also appear between the plan and the step that saves the others.
  systems.secrets.clear();
  const good = await session.plan(miniflux);
  systems.broken.set("addSecrets", new Problem("Not now."));
  await session.run("/api/install/start", { ...miniflux, plan: good.id });
  systems.broken.clear();
  systems.secrets.set("MINIFLUX_DB_PASSWORD", foreign);
  const again = await session.run("/api/install/continue", {
    id,
    answers: { admin_password: password },
  });
  expect(again.status).toBe("failed");
  expect(again.problem).toContain("MINIFLUX_DB_PASSWORD");
  const seen = await session.get("/api/apps/removal", { id });
  expect(seen.secrets).toBe(0);
  await session.run("/api/apps/remove", {
    id,
    seen: seen.id,
    deleteData: false,
  });
  expect(systems.secrets.get("MINIFLUX_DB_PASSWORD")).toBe(foreign);
  expect(session.install(id)).toBeUndefined();
  session.stop();
});

test("a system that repeats a password in its answer doesn't bring it on screen", async () => {
  const systems = new Systems();
  const session = startSession(systems);
  systems.broken.set("addSecrets", new Problem(`"${password}" is too short.`));
  const failed = await install(session);
  expect(failed.status).toBe("failed");
  expect(JSON.stringify(failed)).not.toContain(password);
  expect(session.install(id)?.needs).toEqual([
    { id: "admin_password", label: "Your password" },
  ]);
  // Without the password, nothing goes on.
  systems.broken.clear();
  const missing = await session.post("/api/install/continue", { id });
  expect(missing.mistakes).toEqual([
    { field: "admin_password", text: "This can't be empty." },
  ]);
  session.stop();
});

test("an address that doesn't answer yet doesn't undo the install", async () => {
  const systems = new Systems();
  const session = startSession(systems);
  session.context.ask = async () => 404;
  const done = await install(session);
  expect(done.status).toBe("failed");
  expect(done.problem).toBe(
    "Miniflux runs, but nothing answers at news.example.com yet. Check that the name leads to Home server.",
  );
  expect(session.install(id)).toBeUndefined();
  expect(session.context.records.get(id)?.stage).toBe("installed");
  session.stop();
});

test("a folder elsewhere works without a storage system", async () => {
  const systems = new Systems({ storage: false });
  const session = startSession(systems);
  const form = await session.get("/api/install/site", { machine: "home" });
  expect(form.places).toEqual([{ id: "/srv/apps", path: "/srv/apps" }]);
  const done = await install(session, { ...miniflux, place: "/srv/apps" });
  expect(done.status).toBe("succeeded");
  expect([...systems.folders.keys()]).toEqual(["/srv/apps/miniflux"]);
  session.stop();
});

test("without a system that installs apps, everything is as before", async () => {
  const systems = new Systems({ installs: false });
  systems.files.set(
    file("miniflux/compose.yaml"),
    "services:\n  miniflux:\n    image: miniflux/miniflux:2.3.6\n",
  );
  systems.start(id);
  const session = startSession(systems);
  expect(session.app(id)).not.toHaveProperty("removable");
  expect(session.app(id)).not.toHaveProperty("undo");
  const form = await session.get("/api/install/site", { machine: "home" });
  expect(form.code).toBe(409);
  const removal = await session.get("/api/apps/removal", { id });
  expect(removal.code).toBe(409);
  systems.calls = [];
  const done = await session.run("/api/apps/action", { id, action: "update" });
  expect(done.status).toBe("succeeded");
  expect(systems.calls).toEqual(["update"]);
  session.stop();
});

test("requests of another shape are refused", async () => {
  const session = startSession(new Systems());
  const bad = [
    { ...miniflux, machine: 1 },
    { ...miniflux, answers: [] },
    { ...miniflux, answers: { admin_user: 1 } },
    { ...miniflux, number: "80" },
    { ...miniflux, compose: "services: {}" },
    { ...miniflux, template: undefined },
  ];
  for (const body of bad) {
    const answer = await session.plan(body);
    expect(answer.code).toBe(400);
  }
  const path = await session.plan({
    ...miniflux,
    template: "../miniflux",
  });
  expect(path.code).toBe(404);
  const name = await session.plan({
    ...miniflux,
    name: "../etc",
  });
  expect(name.mistakes[0]!.field).toBe("name");
  const choice = await session.post("/api/apps/remove", {
    id,
    seen: "x",
    deleteData: "no",
  });
  expect(choice.code).toBe(400);
  session.stop();
});
