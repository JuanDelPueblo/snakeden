import { expect, spyOn, test } from "bun:test";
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

async function installed() {
  const systems = new Systems();
  const database = openTestDatabase();
  const session = startSession(systems, database);
  const plan = await session.plan(miniflux);
  const done = await session.run("/api/install/start", {
    ...miniflux,
    plan: plan.id,
  });
  expect(done.status).toBe("succeeded");
  return { systems, database, session };
}

/** Accepts the proposed version, as the page of the app does. */
function update(session: Session) {
  const seen = session.app(id)?.updates?.[0];
  return session.run("/api/apps/action", {
    id,
    action: "update",
    ...(seen && { update: { id: seen.id, commit: seen.commit } }),
  });
}

async function updated(managed: string[] = []) {
  const all = await installed();
  all.systems.managed = managed;
  all.systems.propose(id, "miniflux", newImage);
  expect((await update(all.session)).status).toBe("succeeded");
  return all;
}

const undo = (session: Session, more: object = {}) =>
  session.run("/api/apps/undo", {
    id,
    undo: session.app(id)?.undo?.id ?? "none",
    ...more,
  });

test("an update keeps a copy of the data right before the version is accepted", async () => {
  const { systems, session } = await installed();
  const before = dataOf(systems).content;
  systems.propose(id, "miniflux", newImage);
  systems.calls = [];
  const done = await update(session);
  expect(done.steps[0]!.title).toBe("Keeping a copy of its data");
  expect(
    systems.calls.filter((one) => /takeSnapshot|acceptUpdate|update/.test(one)),
  ).toEqual(["takeSnapshot", "acceptUpdate", "update"]);
  expect([...dataOf(systems).copies.values()]).toEqual([before]);
  expect(session.app(id)?.undo).toMatchObject({
    version: "2.3.6",
    from: "2.4.0",
    restoresData: true,
  });
  session.stop();
});

test("an update doesn't happen without its copy", async () => {
  const { systems, session } = await installed();
  systems.propose(id, "miniflux", newImage);
  systems.broken.set("takeSnapshot", new Problem("The storage is full."));
  const failed = await update(session);
  expect(failed.problem).toBe("The storage is full.");
  expect(systems.calls).not.toContain("acceptUpdate");
  expect(systems.files.get(composeFile)).toContain(oldImage);
  expect(session.app(id)?.undo).toBeUndefined();

  // The same for an update that installs whatever Git has.
  systems.updates.clear();
  systems.changed();
  expect((await update(session)).status).toBe("failed");
  expect(systems.calls).not.toContain("update");
  session.stop();
});

test("an update that goes on takes a new copy only while the old version runs", async () => {
  const { systems, session } = await installed();
  systems.propose(id, "miniflux", newImage);
  systems.broken.set("update", new Problem("The download failed."));
  expect((await update(session)).status).toBe("failed");
  expect(session.app(id)?.undo?.version).toBe("2.3.6");
  dataOf(systems).content += "+more";
  const before = dataOf(systems).content;
  expect((await update(session)).status).toBe("failed");
  expect(dataOf(systems).copies.size).toBe(2);

  // Now the new version ran once and wasn't healthy.
  systems.start(id);
  systems.broken.clear();
  await update(session);
  // Only the last one from before the new version is left.
  expect([...dataOf(systems).copies.values()]).toEqual([before]);
  session.stop();
});

test("an update that worked deletes the copies of the ones before", async () => {
  const { systems, session } = await updated();
  const [first] = dataOf(systems).copies.keys();
  systems.propose(id, "miniflux", "miniflux/miniflux:2.5.0", "me/homelab#2");
  expect((await update(session)).status).toBe("succeeded");
  expect(dataOf(systems).copies.size).toBe(1);
  expect(dataOf(systems).copies.has(first!)).toBe(false);
  expect(session.app(id)?.undo).toMatchObject({
    version: "2.4.0",
    from: "2.5.0",
  });
  session.stop();
});

test("a copy that the den didn't take is never deleted", async () => {
  const { systems, session } = await installed();
  dataOf(systems).copies.set("daily", "x");
  systems.propose(id, "miniflux", newImage);
  await update(session);
  systems.propose(id, "miniflux", "miniflux/miniflux:2.5.0", "me/homelab#2");
  await update(session);
  expect(dataOf(systems).copies.has("daily")).toBe(true);
  session.stop();
});

test("going back brings the version and the data back and blocks the new one", async () => {
  const { systems, session } = await installed();
  const before = dataOf(systems).content;
  const text = systems.files.get(composeFile)!;
  systems.propose(id, "miniflux", newImage);
  await update(session);
  const later = dataOf(systems).content;
  systems.calls = [];
  const done = await undo(session);
  expect(done.status).toBe("succeeded");
  expect(done.title).toBe("Take miniflux back to 2.3.6");
  const order = [
    ...["withdraw", "hasSnapshot", "fetchImages", "takeDown", "takeSnapshot"],
    ...["openSnapshot", "copy-back", "closeSnapshot", "commit", "withdraw"],
    ...["add", "start"],
  ];
  expect(systems.calls.filter((one) => order.includes(one))).toEqual(order);
  expect(systems.files.get(composeFile)).toBe(text);
  expect(dataOf(systems).content).toBe(`${before}+${oldImage}`);
  // Nothing is lost for good.
  expect([...dataOf(systems).copies.values()]).toContain(later);
  expect(session.app(id)?.undo).toBeUndefined();

  systems.propose(id, "miniflux", newImage, "me/homelab#2");
  expect(session.app(id)?.updates?.[0]).toMatchObject({ blocked: true });
  session.stop();
});

test("settings that were changed since the update stay", async () => {
  const { systems, session } = await updated();
  const text = systems.files.get(composeFile)!;
  systems.files.set(composeFile, `${text}# A comment from later\n`);
  expect((await undo(session)).status).toBe("succeeded");
  expect(systems.files.get(composeFile)).toBe(
    `${text.replace(newImage, oldImage)}# A comment from later\n`,
  );
  session.stop();
});

for (const managed of [[], ["cache"]]) {
  for (const fault of faults) {
    test(`going back goes on after any step (${managed.length > 0 ? "only the version" : "with data"}, ${fault})`, async () => {
      const log = spyOn(console, "error").mockImplementation(() => {});
      let count = 1;
      for (; ; count++) {
        const { systems, database, session: first } = await updated(managed);
        const commits = systems.commits.length;
        const old = [...dataOf(systems).copies.values()][0]!;
        const wanted = managed.length > 0 ? dataOf(systems).content : old;
        systems.arm(count, fault);
        const tried = await undo(first);
        const hasFailed = systems.hasFailed;
        systems.disarm();
        first.stop();

        const session = startSession(systems, database);
        if (tried.status !== "succeeded" && session.app(id)?.undo) {
          const isDown = session.context.records.notes(id)[0]!.undo?.isDown;
          if (isDown) {
            const start = await session.post("/api/apps/action", {
              id,
              action: "start",
            });
            expect(start.code).toBe(409);
            const apply = await session.post("/api/config/apply", {
              id: "sync",
              seen: [{ id: "a", kind: "change" }],
            });
            expect(apply.code).toBe(409);
          }
          expect((await undo(session)).status).toBe("succeeded");
        }
        expect(systems.crimes).toEqual([]);
        expect(systems.files.get(composeFile)).toContain(oldImage);
        expect(systems.commits).toHaveLength(commits + 1);
        expect(systems.apps.get(id)).toMatchObject({
          isDown: false,
          images: { miniflux: oldImage },
        });
        // A start can have happened twice, but the data was put back once at most.
        expect(dataOf(systems).content.replaceAll(`+${oldImage}`, "")).toBe(
          wanted.replaceAll(`+${oldImage}`, ""),
        );
        expect(systems.notes).toHaveLength(managed.length > 0 ? 0 : 1);
        expect(session.app(id)?.undo).toBeUndefined();
        session.stop();
        if (!hasFailed) break;
      }
      expect(count).toBeGreaterThan(managed.length > 0 ? 8 : 16);
      log.mockRestore();
    });
  }
}

test("a second try never copies again once the data is back", async () => {
  const { systems, session } = await updated();
  systems.broken.set("commit", new Problem("GitHub is away."));
  expect((await undo(session)).status).toBe("failed");
  expect(session.app(id)?.undo?.unfinished).toBe(true);
  // People may use the app by now.
  systems.start(id);
  dataOf(systems).content += "+new work";
  systems.broken.clear();
  systems.calls = [];
  expect((await undo(session)).status).toBe("succeeded");
  expect(systems.calls).not.toContain("copy-back");
  expect(systems.calls).not.toContain("takeDown");
  expect(dataOf(systems).content).toContain("+new work");
  session.stop();
});

test("a merge that comes late is taken out of Git again", async () => {
  const { systems, session } = await updated();
  const { git } = session.den.state.findInstaller("home")!;
  const { withdraw } = git;
  let calls = 0;
  git.withdraw = async (files, images) => {
    await withdraw(files, images);
    calls += 1;
    if (calls !== 2) return;
    const text = systems.files.get(composeFile)!;
    systems.files.set(composeFile, text.replace(oldImage, newImage));
    throw new Problem("It got into Git only now.", 409);
  };
  expect((await undo(session)).status).toBe("succeeded");
  expect(calls).toBe(3);
  expect(systems.files.get(composeFile)).toContain(oldImage);
  session.stop();
});

test("the offer ends when another version was installed elsewhere", async () => {
  const { systems, session } = await updated();
  const seen = session.app(id)!.undo!.id;
  const text = systems.files.get(composeFile)!;
  const other = text.replace(newImage, "miniflux/miniflux:9.9.9");
  systems.files.set(composeFile, other);
  // Git has it, and nothing runs it yet.
  const refused = await session.run("/api/apps/undo", { id, undo: seen });
  expect(refused.problem).toContain("Git has another version");
  expect(systems.apps.get(id)?.isDown).toBe(false);
  expect(session.app(id)?.undo).toBeUndefined();
  session.stop();

  const second = await updated();
  second.systems.files.set(composeFile, other);
  second.systems.start(id);
  await Bun.sleep(150);
  expect(second.session.app(id)?.undo).toBeUndefined();
  // Coming back to the version doesn't bring the offer back, because the data has moved on.
  second.systems.files.set(composeFile, text);
  second.systems.start(id);
  await Bun.sleep(150);
  expect(second.session.app(id)?.undo).toBeUndefined();
  second.session.stop();
});

test("nothing is stopped when going back can't work", async () => {
  for (const spoil of [
    (systems: Systems) => dataOf(systems).copies.clear(),
    (systems: Systems) => (dataOf(systems).stamp = "made anew"),
    (systems: Systems) => (systems.freeBytes = 10),
    (systems: Systems) => systems.managed.push("cache"),
    (systems: Systems) =>
      systems.broken.set("fetchImages", new Problem("No download.")),
    (systems: Systems) =>
      systems.broken.set("withdraw", new Problem("GitHub hasn't said.", 409)),
  ]) {
    const { systems, session } = await updated();
    spoil(systems);
    const failed = await undo(session);
    expect(failed.status).toBe("failed");
    expect(systems.calls).not.toContain("takeDown");
    expect(systems.apps.get(id)?.isDown).toBe(false);
    expect(session.context.den.state.hasBlocked(id)).toBe(false);
    expect(session.app(id)?.undo?.unfinished).toBeUndefined();
    session.stop();
  }
});

test("other changes in Git have to be seen first", async () => {
  const { systems, session } = await updated();
  systems.undeployed = { id: "other" };
  systems.changed();
  expect((await undo(session)).code).toBe(409);
  const done = await undo(session, { otherChanges: "other" });
  expect(done.status).toBe("succeeded");
  session.stop();
});

test("a version that was taken back doesn't return on any way", async () => {
  const { systems, session } = await updated();
  expect((await undo(session)).status).toBe("succeeded");
  const says = "that you went back from";

  systems.propose(id, "miniflux", newImage, "me/homelab#2");
  expect((await update(session)).problem).toContain(says);

  // Settings, whether the image is new in them or was in Git before.
  const text = systems.files.get(composeFile)!;
  const save = async (next: string) => {
    const { files } = await session.get("/api/apps/settings", { id });
    const { file: name, version } = files[0]!;
    return session.run("/api/apps/settings", {
      id,
      files: [{ file: name, seen: version, text: next }],
    });
  };
  const blocked = text.replace(oldImage, newImage);
  // Whoever is told to allow it must find it on the page of the app.
  const button = "Allow that version on the page";
  expect((await save(blocked)).problem).toContain(button);
  expect(session.app(id)?.updates).toMatchObject([{ blocked: true }]);
  systems.updates.clear();
  systems.changed();
  const nowhere = (await save(blocked)).problem;
  expect(nowhere).toContain(says);
  expect(nowhere).not.toContain("Allow");
  expect(session.app(id)?.blocked).toBeUndefined();

  systems.files.set(composeFile, blocked);
  expect((await save(`${blocked}# More\n`)).problem).toContain(button);
  expect(session.app(id)?.blocked).toMatchObject([{ version: "2.4.0" }]);

  // An update without a version, after someone merged it elsewhere.
  expect((await update(session)).problem).toContain(button);
  expect(systems.apps.get(id)?.images.miniflux).toBe(oldImage);

  systems.files.set(composeFile, text);
  systems.propose(id, "miniflux", newImage, "me/homelab#3");
  const allowed = await session.post("/api/apps/allow", {
    id,
    update: "me/homelab#3",
  });
  expect(allowed.problem).toBeUndefined();
  expect((await update(session)).status).toBe("succeeded");
  session.stop();
});

test("removing an app in the middle of going back also closes the open copy", async () => {
  const { systems, session } = await updated();
  systems.broken.set("copy-back", new Problem("The job ended."));
  expect((await undo(session)).status).toBe("failed");
  expect(dataOf(systems).opened.size).toBe(1);
  const seen = await session.get("/api/apps/removal", { id });
  const done = await session.run("/api/apps/remove", {
    id,
    seen: seen.id,
    deleteData: true,
  });
  expect(done.status).toBe("succeeded");
  expect(systems.datasets.size).toBe(0);
  expect(session.context.records.notes(id)).toEqual([]);
  session.stop();
});
