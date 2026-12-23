import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { contentId } from "../../core/content-id.ts";
import type { DriverUpdate, ProposedUpdate } from "../../core/drivers.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import { fakeGithub, token } from "./fake-github.ts";
import { githubDriver } from "./index.ts";

const repo = "Example/homelab";
const [films, more] = ["films/compose.yaml", "films/more über.yaml"];
const nameOf = (path: string) => `example/homelab@main:${path}`;
// With marks that a careless reader would lose: at the start, in the middle and at the end.
const before = "\ufeffservices:\r\n  app: { image: é }";
const after = `${before}\r\n# a secret: hunter2`;

let github: Awaited<ReturnType<typeof fakeGithub>>;
let database: Database;
let stops: (() => Promise<void>)[];

beforeEach(async () => {
  stops = [];
  database = openTestDatabase();
  github = await fakeGithub(repo, { [films]: before, [more]: "a: 1\n" });
});

afterEach(async () => {
  for (const stop of stops) await stop();
  await github.stop();
});

/** Starts a den's driver. A second one with the same database is the den after a restart. */
function startDriver() {
  const driver = githubDriver({ repo, token, database, api: github.api }, 5);
  const state: DriverUpdate = {};
  const stop = new AbortController();
  const done = driver.run((update) => {
    Object.assign(state, update);
  }, stop.signal);
  const end = async () => {
    stop.abort();
    await done;
  };
  stops.push(end);
  return {
    driver,
    end,
    until: async (check: (updates: ProposedUpdate[]) => boolean) => {
      const limit = Date.now() + 4000;
      while (!state.updates || !check(state.updates)) {
        if (Date.now() > limit) throw new Error(JSON.stringify(state));
        await Bun.sleep(5);
      }
      return state.updates;
    },
    /** Waits for the end of the first look at GitHub. */
    connected: async () => {
      const limit = Date.now() + 4000;
      while (state.connection?.state !== "connected") {
        if (Date.now() > limit) throw new Error(JSON.stringify(state));
        await Bun.sleep(5);
      }
    },
    /** Saves files in the way of a person who has just read them. */
    save: async (texts: Record<string, string>, images = {}) => {
      const files = await driver.readFiles(Object.keys(texts).map(nameOf));
      return driver.saveSettings(
        {
          files: files.map(({ file, version }, i) => ({
            file,
            seen: version,
            text: Object.values(texts)[i]!,
          })),
          message: "Change the settings of Films",
          images,
          replaces: "1234567",
        },
        { step: () => {} },
      );
    },
  };
}

const saves = () =>
  github.requests.filter((name) => name.startsWith("PUT")).length;

test("a file goes to Git byte for byte, and only its id stays in the den", async () => {
  const { driver, save, until } = startDriver();
  expect(await driver.readFiles([nameOf(films)])).toEqual([
    { file: nameOf(films), version: contentId(before), text: before },
  ]);
  const id = await save({ [films]: after });
  expect(await github.file(films)).toBe(after);
  expect((await github.log())[0]).toBe("Change the settings of Films");
  const [update] = await until((all) => all.length === 1);
  expect(update).toMatchObject({
    id,
    accepted: true,
    settings: true,
    changes: [],
    files: [nameOf(films)],
    contents: { [nameOf(films)]: contentId(after) },
    replaces: "1234567",
    url: "https://github.com/Example/homelab/commits/main/films/compose.yaml",
  });
  expect(JSON.stringify(database.query("SELECT * FROM accepted_updates").all())) //
    .not.toContain("hunter2");

  // An exact commit, one that builds on it, and one from before.
  const { commit } = update!;
  expect(await driver.findSettings(id, commit.slice(0, 7))).toBe("exact");
  const next = await github.push("main", { "other.yaml": "a" });
  expect(await driver.findSettings(id, next.slice(0, 7))).toBe("older");
  expect(await driver.findSettings(id, "")).toBeUndefined();
  expect(await driver.findSettings(id, "0000000")).toBeUndefined();

  driver.updateArrived(id);
  expect(await until((all) => all.length === 0)).toEqual([]);
});

test("a file that somebody else has changed is left alone, also at the last moment", async () => {
  const { driver, save } = startDriver();
  const [file] = await driver.readFiles([nameOf(films)]);
  const change = {
    files: [{ file: file!.file, seen: file!.version, text: after }],
    message: "Change",
    images: {},
  };
  const progress = { step: () => {} };
  await github.push("main", { [films]: "theirs" });
  await expect(driver.saveSettings(change, progress)).rejects.toThrow(
    "has changed since you opened it",
  );
  expect(saves()).toBe(0);

  let isPushed = false;
  github.intercept((name, go) => {
    if (!name.startsWith("PUT") || isPushed) return undefined;
    isPushed = true;
    return github.push("main", { [films]: "newer" }).then(go);
  });
  await expect(save({ [films]: after })).rejects.toThrow(
    "has changed since you opened it",
  );
  expect(await github.file(films)).toBe("newer");
  await startDriver().until((all) => all.length === 0);
});

test("a protected branch and a token without the right are named as the reason", async () => {
  const { save, until } = startDriver();
  for (const rule of [
    "Repository rule violations found\n\nChanges must be made through a pull request.\n\n",
    "Could not update file: At least 1 approving review is required by reviewers with write access.",
  ]) {
    github.protect(rule);
    await expect(save({ [films]: after })).rejects.toThrow(
      "The rules of the repository don't let SnakeDen change the branch main.",
    );
  }
  // Whoever allows this for the token would publish a password.
  github.protect(
    "Repository rule violations found\n\nSecret detected in content\n\n",
  );
  await expect(save({ [films]: after })).rejects.toThrow(
    "GitHub found a password or key in the new settings",
  );
  github.intercept((name) =>
    name.startsWith("PUT")
      ? Promise.resolve(
          Response.json(
            { message: "Resource not accessible by personal access token" },
            { status: 403 },
          ),
        )
      : undefined,
  );
  await expect(save({ [films]: after })).rejects.toThrow(
    "Give it Contents (read and write)",
  );
  expect(await github.file(films)).toBe(before);
  expect(await until(() => true)).toEqual([]);
});

test("settings whose answer got lost count, and a new den knows of them", async () => {
  const { save, until, end } = startDriver();
  github.intercept((name, go) =>
    name.startsWith("PUT")
      ? go().then(() => new Response("Bad gateway", { status: 502 }))
      : undefined,
  );
  const id = await save({ [films]: after });
  const [{ commit }] = (await until((all) => all.length === 1)) as [
    ProposedUpdate,
  ];
  await end();

  // Trying again saves nothing, so it has to work without GitHub.
  github.intercept(() => Promise.resolve(new Response("", { status: 503 })));
  const next = startDriver();
  await next.until((all) => all[0]?.id === id);
  await next.driver.acceptUpdate(
    { id, commit, files: [nameOf(films)] },
    { step: () => {} },
  );
  expect(await next.driver.findSettings(id, commit)).toBe("exact");
  expect(saves()).toBe(1);
});

test("a save that GitHub puts off promises no retry, because none comes", async () => {
  const { save } = startDriver();
  github.intercept((name) =>
    name.startsWith("PUT")
      ? Promise.resolve(
          Response.json(
            { message: "You have exceeded a secondary rate limit." },
            { status: 403 },
          ),
        )
      : undefined,
  );
  await expect(save({ [films]: after })).rejects.toThrow(
    "GitHub wants fewer requests. Try again in a few minutes.",
  );
  await Bun.sleep(100);
  expect(saves()).toBe(1);
});

test("an answer that breaks off after the save counts as lost, not as a failure", async () => {
  const { save, until } = startDriver();
  github.intercept((name, go) =>
    name.startsWith("PUT")
      ? go().then(() => new Response('{ "commit": { "sh', { status: 200 }))
      : undefined,
  );
  await save({ [films]: after });
  expect((await until((all) => all.length === 1))[0]!.commit).toHaveLength(40);
});

test("a den that ended while it saved finds out how that went", async () => {
  const { save, end } = startDriver();
  // The connection breaks for good, and GitHub has done it all the same.
  let isDown = false;
  github.intercept((name, go) => {
    if (isDown) return Promise.resolve(new Response("", { status: 503 }));
    if (!name.startsWith("PUT")) return undefined;
    isDown = true;
    return go().then(() => new Response("", { status: 502 }));
  });
  await expect(save({ [films]: after })).rejects.toThrow(
    "nobody can tell yet if it has the new settings",
  );
  await end();
  github.intercept(() => undefined);
  const [update] = await startDriver().until((all) => all.length === 1);
  expect(update).toMatchObject({ settings: true, files: [nameOf(films)] });
  expect(update!.commit).toHaveLength(40);
});

test("settings wait on when the app was started from an older commit in the meantime", async () => {
  const { driver, save, until } = startDriver();
  const older = await github.push("main", { "other.yaml": "a" });
  const id = await save({ [films]: after });
  const newer = await github.push("main", { "other.yaml": "b" });
  await until((all) => all.length === 1);

  await driver.checkSettings(id, newer.slice(0, 7));
  await driver.checkSettings(id, "0000000");
  expect((await until(() => true))[0]!.replaces).toBe("1234567");
  await driver.checkSettings(id, older.slice(0, 7));
  const [update] = await until((all) => all[0]?.replaces !== "1234567");
  expect(update).toMatchObject({ id, replaces: older.slice(0, 7) });
  expect(update!.accepted).toBe(true);

  // Nobody can tell without GitHub, so the den has to ask again.
  github.intercept(() => Promise.resolve(new Response("", { status: 503 })));
  await expect(driver.checkSettings(id, newer)).rejects.toThrow();
  driver.updateArrived(id);
  await driver.checkSettings(id, older);
  expect(await until((all) => all.length === 0)).toEqual([]);
});

test("settings that someone has taken back in Git stop waiting, and can't be used anymore", async () => {
  const { driver, save, until } = startDriver();
  const id = await save({ [films]: after });
  const [{ commit }] = (await until((all) => all.length === 1)) as [
    ProposedUpdate,
  ];
  const use = () =>
    driver.acceptUpdate(
      { id, commit, files: [nameOf(films)] },
      { step: () => {} },
    );
  // Other changes on top of them take nothing back.
  await github.push("main", { [films]: `${after}\r\n# more`, "b.yaml": "b" });
  await use();
  expect(await until((all) => all.length === 1)).toHaveLength(1);
  await github.push("main", { [films]: before });
  await expect(use()).rejects.toThrow(
    "Git doesn't have these settings anymore",
  );
  expect(await until((all) => all.length === 0)).toEqual([]);
});

/** Moves the time of everything that was saved back by an hour. */
function passAnHour() {
  for (const { id, content } of database
    .query<{ id: string; content: string }, []>(
      "SELECT id, content FROM accepted_updates",
    )
    .all()) {
    const proposal = JSON.parse(content) as { savedAt: number };
    proposal.savedAt -= 60 * 60_000;
    database
      .query("UPDATE accepted_updates SET content = ? WHERE id = ?")
      .run(JSON.stringify(proposal), id);
  }
}

test("settings that Git has lost stop waiting, unless it has them in another commit", async () => {
  const first = startDriver();
  await first.save({ [films]: after });
  const [{ commit }] = (await first.until((all) => all.length === 1)) as [
    ProposedUpdate,
  ];
  await first.end();
  // GitHub can show the branch as it was for a moment after a commit.
  await github.dropCommit();
  const second = startDriver();
  await second.connected();
  expect(await second.until(() => true)).toHaveLength(1);
  await second.end();

  await github.push("main", { [films]: after });
  passAnHour();
  const third = startDriver();
  const [update] = await third.until(
    ([one]) => one !== undefined && one.commit !== commit,
  );
  expect(await third.driver.findSettings(update!.id, update!.commit)).toBe(
    "exact",
  );
  await third.end();

  await github.dropCommit();
  await github.push("main", { "other.yaml": "a" });
  const fourth = startDriver();
  await fourth.until((all) => all.length === 0);
});

test("settings with an image stop waiting when Git has another version by now", async () => {
  const text = (version: string) =>
    `services:\n  app: { image: "x:${version}" }`;
  const { save, end } = startDriver();
  await save({ [films]: text("2") }, { app: "x:2" });
  await end();
  await github.push("main", { [films]: `${text("2")}\n# more` });
  const same = startDriver();
  await same.connected();
  expect(await same.until(() => true)).toHaveLength(1);
  await same.end();
  await github.push("main", { [films]: text("3") });
  await startDriver().until((all) => all.length === 0);
});

test("settings wait on when their image is named in a file that wasn't changed", async () => {
  // Without the image in the second file, the one in the first counts.
  const { driver, save, until } = startDriver();
  await github.push("main", {
    [films]: `services:\n  app: { image: "x:1" }`,
    [more]: `services:\n  app: { image: "x:2" }`,
  });
  const id = await save(
    { [more]: `services:\n  app: { restart: always }` },
    { app: "x:1" },
  );
  const [update] = await until((all) => all.length === 1);
  await driver.acceptUpdate(update!, { step: () => {} });
  expect(await driver.findSettings(id, update!.commit)).toBe("exact");
});

test("settings on a branch that is gone don't keep new versions away", async () => {
  const first = startDriver();
  await first.save({ [films]: after });
  await first.until((all) => all.length === 1);
  await first.end();
  github.intercept((name) =>
    name === "GET /commits"
      ? Promise.resolve(
          Response.json({ message: "Not Found" }, { status: 404 }),
        )
      : undefined,
  );
  const second = startDriver();
  await second.connected();
  expect(await second.until(() => true)).toHaveLength(1);
});

test("a question that GitHub refuses isn't taken for a missing commit", async () => {
  const { driver, save, until } = startDriver();
  const id = await save({ [films]: after });
  await until((all) => all.length === 1);
  let isDown = true;
  const refuse = (status: number) =>
    github.intercept(() =>
      isDown ? Promise.resolve(Response.json({}, { status })) : undefined,
    );
  // The regular look mustn't see the new commit before the question.
  refuse(401);
  const next = await github.push("main", { "other.yaml": "a" });
  await expect(driver.findSettings(id, next)).rejects.toThrow("GITHUB_TOKEN");
  refuse(502);
  await expect(driver.findSettings(id, next)).rejects.toThrow(
    "GitHub has a problem of its own",
  );
  // A short one doesn't matter.
  const answer = driver.findSettings(id, next);
  isDown = false;
  expect(await answer).toBe("older");
});

test("when only one of two files got through, it says which", async () => {
  const { save, until } = startDriver();
  github.intercept((name) =>
    name.startsWith("PUT") && saves() === 2
      ? Promise.resolve(Response.json({ message: "No" }, { status: 400 }))
      : undefined,
  );
  await expect(
    save({ [films]: after, [more]: "a: 2\n" }, { app: "app:2" }),
  ).rejects.toThrow(
    `Git has the new ${films}, but not ${more}. GitHub refused this: No`,
  );
  const [update] = await until((all) => all.length === 1);
  expect(update!.files).toEqual([nameOf(films)]);
  // The image is in the other file, so nothing would ever run it.
  expect(update!.images).toEqual({});
  github.intercept(() => undefined);

  // Both this time. The first change can't come alone anymore.
  await save({ [films]: before, [more]: "a: 2\n" });
  expect(await github.file(more)).toBe("a: 2\n");
  expect(await until((all) => all[0]?.files.length === 2)).toHaveLength(1);
});

test("a file that isn't there or isn't text says so", async () => {
  await github.push("main", { [more]: "\u0000" });
  const { driver } = startDriver();
  await expect(driver.readFiles([nameOf("gone.yaml")])).rejects.toThrow(
    "Git has no file gone.yaml on the branch main",
  );
  github.intercept(() =>
    Promise.resolve(
      Response.json({ encoding: "base64", content: "/w==", sha: "a" }),
    ),
  );
  await expect(driver.readFiles([nameOf(films)])).rejects.toThrow(
    "isn't a text file",
  );
});

test("several files are changed in one commit, on top of what others push meanwhile", async () => {
  const { driver, connected } = startDriver();
  await connected();
  let pushed = false;
  github.intercept((name, go) => {
    if (!name.startsWith("PATCH") || pushed) return undefined;
    pushed = true;
    return github.push("main", { "other.txt": "theirs" }).then(go);
  });
  const change = [
    { file: nameOf(films), change: (text: string) => `${text}\n# more` },
    { file: nameOf("new/machine.toml"), change: (text: string) => text || "#" },
    { file: nameOf(more), change: (text: string) => text },
  ];
  await driver.changeFiles(change, "Change two");
  expect(await github.log()).toEqual(["Change two", "Another change", "Start"]);
  expect(await github.file(films)).toBe(`${before}\n# more`);
  expect(await github.file("new/machine.toml")).toBe("#");
  expect(await github.file(more)).toBe("a: 1\n");
  expect(await github.file("other.txt")).toBe("theirs");

  // Nothing to change makes no commit.
  await driver.changeFiles(change.slice(1), "Nothing");
  expect(await github.log()).toHaveLength(3);
});

test("a change of several files whose answer got lost isn't made twice", async () => {
  const { driver, connected } = startDriver();
  await connected();
  github.intercept((name, go) =>
    name.startsWith("PATCH")
      ? go().then(() => new Response("", { status: 502 }))
      : undefined,
  );
  const change = (text: string) => `${text}# more\n`;
  await driver.changeFiles([{ file: nameOf(more), change }], "Once");
  expect(await github.log()).toEqual(["Once", "Start"]);
  expect(await github.file(more)).toBe("a: 1\n# more\n");
});

test("a protected branch refuses several files too, and says why", async () => {
  const { driver, connected } = startDriver();
  await connected();
  github.protect("Repository rule violations found\n\nChanges must be made");
  const change = () => "b: 2\n";
  const saving = driver.changeFiles([{ file: nameOf(more), change }], "No");
  await expect(saving).rejects.toThrow(
    "don't let SnakeDen change the branch main",
  );
  expect(await github.file(more)).toBe("a: 1\n");
});
