import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  type BuiltVersion,
  type DriverUpdate,
  gitFile,
  type ProposedUpdate,
} from "../../core/drivers.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import { fakeGithub, token } from "./fake-github.ts";
import { githubDriver } from "./index.ts";

const repo = "Example/homelab";
const compose = (image: string) =>
  `services:\n  app:\n    image: ${image}\n    restart: always\n`;
const films = "films/compose.yaml";
const photos = "photos/compose.yaml";

let github: Awaited<ReturnType<typeof fakeGithub>>;
let database: Database;
let stops: (() => Promise<void>)[];

beforeEach(async () => {
  stops = [];
  database = openTestDatabase();
  github = await fakeGithub(repo, {
    [films]: compose("jellyfin/jellyfin:10.11.4"),
    [photos]: compose("example/photos:v2.4.1"),
    "README.md": "Homelab\n",
  });
});

afterEach(async () => {
  for (const stop of stops) await stop();
  await github.stop();
});

/** Starts a den's driver. A second one with the same database is the den after a restart. */
function startDriver(
  options: { token?: string; machinesToken?: string; bot?: string } = {},
  readEvery?: number,
) {
  const driver = githubDriver(
    {
      repo,
      token,
      bot: "renovate[bot]",
      database,
      api: github.api,
      ...options,
    },
    5,
    readEvery,
  );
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
  const until = async (check: (updates: ProposedUpdate[]) => boolean) => {
    const limit = Date.now() + 4000;
    while (!check(state.updates ?? []) || !state.connection) {
      if (Date.now() > limit) {
        throw new Error(`Still ${JSON.stringify(state, null, 2)}`);
      }
      await Bun.sleep(5);
    }
    return state.updates ?? [];
  };
  const steps: string[] = [];
  return {
    driver,
    state,
    until,
    steps,
    end,
    connection: async () => {
      while (!state.connection) await Bun.sleep(5);
      return state.connection;
    },
    accept: (
      id: string,
      commit: string,
      files = state.updates?.find((one) => one.id === id)?.files ?? [],
    ) =>
      driver.acceptUpdate(
        { id, commit, files },
        { step: (title) => steps.push(title) },
      ),
  };
}

const proposeFilms = (version = "10.11.5", more = {}) =>
  github.propose(12, {
    files: { [films]: compose(`jellyfin/jellyfin:${version}`) },
    ...more,
  });
const id = `${repo}#12`;

test("a proposal is described by its files, whatever it says about itself", async () => {
  const commit = await proposeFilms("11.0.0", {
    title: "Update example/photos to v3",
    body: "### Release Notes\n\n### v11\n\n- New look\n",
  });
  const den = startDriver();
  const [update] = await den.until((all) => all.length > 0);
  expect(update).toEqual({
    id,
    commit,
    url: "https://github.com/Example/homelab/pull/12",
    changes: [{ service: "app", from: "10.11.4", to: "11.0.0" }],
    major: true,
    hasNotes: true,
    files: ["example/homelab@main:films/compose.yaml"],
    images: { app: "jellyfin/jellyfin:11.0.0" },
  });
  expect(den.driver.updateNotes(id)).toBe("v11\n\n- New look");
});

test("only the bot can propose, and only in the repository itself", async () => {
  await proposeFilms("10.11.5", { author: "someone" });
  await github.propose(13, {
    files: { [photos]: compose("example/photos:v2.4.2") },
    from: "someone/homelab",
  });
  // Also from the bot, but not about the version of an app.
  await github.propose(14, { files: { "README.md": "Home\n" } });
  const den = startDriver();
  expect(await den.connection()).toEqual({ state: "connected" });
  expect(den.state.updates).toEqual([]);
});

test("a repository that got a new name on GitHub still has its versions", async () => {
  github.rename("Example/servers");
  const commit = await proposeFilms();
  const den = startDriver();
  await den.until((all) => all.length > 0);
  await den.accept(id, commit);
  expect(await github.file(films)).toContain("10.11.5");
});

test("what speaks against a proposal is said before anyone tries, and refused again", async () => {
  const completed = { workflow_id: 1, event: "push", status: "completed" };
  const cases: [string, () => Promise<string>][] = [
    [
      "One of its checks failed.",
      async () => {
        const commit = await proposeFilms();
        github.setRuns(commit, [
          { ...completed, run_number: 1, conclusion: "success" },
          { ...completed, run_number: 2, conclusion: "failure" },
        ]);
        return commit;
      },
    ],
    [
      "One of its checks failed.",
      async () => {
        const commit = await proposeFilms();
        github.setStatuses(commit, [{ context: "ci", state: "error" }]);
        return commit;
      },
    ],
    [
      "Its checks are still running.",
      async () => {
        const commit = await proposeFilms();
        github.setStatuses(commit, [
          { context: "renovate/stability-days", state: "pending" },
        ]);
        return commit;
      },
    ],
    [
      "It conflicts with a newer change in Git.",
      async () => {
        const commit = await proposeFilms();
        await github.push("main", {
          [films]: compose("jellyfin/jellyfin:10.12.0"),
        });
        return commit;
      },
    ],
    ["It's still a draft.", () => proposeFilms("10.11.5", { draft: true })],
    [
      "It changes more than versions",
      () =>
        proposeFilms("10.11.5", {
          files: {
            [films]: compose("jellyfin/jellyfin:10.11.5"),
            "films/setup.sh": "rm -rf /\n",
          },
        }),
    ],
  ];
  for (const [problem, propose] of cases) {
    const commit = await propose();
    const den = startDriver();
    const [update] = await den.until((all) => all.length > 0);
    expect(update?.problem).toStartWith(problem);
    await expect(den.accept(id, commit)).rejects.toThrow(problem);
    expect(github.mergeBodies).toEqual([]);
    await den.end();
    await github.stop();
    github = await fakeGithub(repo, {
      [films]: compose("jellyfin/jellyfin:10.11.4"),
    });
  }
}, 20_000);

test("a new version with another change in the same file is shown, but not accepted", async () => {
  const commit = await proposeFilms("10.11.5", {
    files: {
      [films]: `${compose("jellyfin/jellyfin:10.11.5")}    privileged: true\n`,
    },
  });
  await github.propose(13, {
    files: { [photos]: compose("elsewhere/photos:v2.4.1") },
  });
  const den = startDriver();
  const updates = await den.until((all) => all.length === 2);
  const problem = "It changes more than versions, so look at it first.";
  expect(updates).toMatchObject([
    { problem, changes: [{ service: "app", from: "10.11.4", to: "10.11.5" }] },
    {
      problem,
      changes: [
        { from: "example/photos:v2.4.1", to: "elsewhere/photos:v2.4.1" },
      ],
    },
  ]);
  await expect(den.accept(id, commit)).rejects.toThrow(problem);
  expect(github.mergeBodies).toEqual([]);
});

test("a text names Renovate only where Renovate is the bot", async () => {
  await proposeFilms("10.11.5", { author: "my-bot" });
  await github.push("main", { [films]: compose("jellyfin/jellyfin:10.12.0") });
  const den = startDriver({ bot: "my-bot" });
  const [update] = await den.until((all) => all.length > 0);
  expect(update?.problem).toEndWith("Wait until the bot has renewed it.");
});

test("a new commit without checks waits, because its checks may not have begun", async () => {
  const problem = "Its checks are still running.";
  github.setTime(Date.now() - 60_000);
  const young = await proposeFilms();
  github.setTime(Date.now() - 180_000);
  await github.propose(13, {
    files: { [photos]: compose("example/photos:v2.4.2") },
  });
  const den = startDriver();
  const updates = await den.until((all) => all.length === 2);
  const find = (number: number) =>
    updates.find((one) => one.id === `${repo}#${number}`);
  expect(find(12)).toMatchObject({ problem, waiting: true });
  expect(find(13)?.problem).toBeUndefined();
  await expect(den.accept(id, young)).rejects.toThrow(problem);

  github.setStatuses(young, [{ context: "ci", state: "success" }]);
  await den.accept(id, young);
});

test("a check that no list shows still keeps a version out", async () => {
  const commit = await proposeFilms();
  const den = startDriver();
  await den.until((all) => all.length > 0);
  github.intercept((name, go) => {
    if (name !== "GET /pulls/12") return undefined;
    return go().then(async (response) =>
      Response.json({
        ...((await response.json()) as object),
        mergeable: true,
        mergeable_state: "unstable",
      }),
    );
  });
  await expect(den.accept(id, commit)).rejects.toThrow("hasn't passed");
  expect(github.mergeBodies).toEqual([]);
});

test("accepting merges exactly the commit that the person saw", async () => {
  const commit = await proposeFilms();
  const den = startDriver();
  await den.until((all) => all.length > 0);
  await den.accept(id, commit);
  expect(den.steps).toEqual([
    "Checking the new version",
    "Accepting the new version",
  ]);
  expect(github.mergeBodies).toEqual([{ sha: commit, merge_method: "squash" }]);
  expect(await github.file(films)).toContain("10.11.5");
  expect(den.state.updates).toMatchObject([{ id, accepted: true }]);

  den.driver.updateArrived(id);
  expect(den.state.updates).toEqual([]);
  // The next look at GitHub must not bring it back.
  const looks = () => github.requests.filter((one) => one === "GET /pulls");
  while (looks().length < 2) await Bun.sleep(5);
  await Bun.sleep(100);
  expect(den.state.updates).toEqual([]);
});

test("a version is on the disk before GitHub hears of it", async () => {
  const commit = await proposeFilms();
  const den = startDriver();
  await den.until((all) => all.length > 0);
  database.run("PRAGMA synchronous = NORMAL");
  database.run("CREATE TEMP TABLE levels (level INTEGER)");
  database.run(
    `CREATE TEMP TRIGGER watch AFTER INSERT ON accepted_updates
    BEGIN INSERT INTO levels SELECT synchronous FROM pragma_synchronous; END`,
  );
  await den.accept(id, commit);
  // 2 is FULL, the first level that waits for the disk.
  expect(database.query("SELECT level FROM levels").all()).toEqual([
    { level: 2 },
  ]);
  expect(database.query("PRAGMA synchronous").get()).toEqual({
    synchronous: 1,
  });
});

test("a full disk doesn't turn an update that worked into a failure", async () => {
  const commit = await proposeFilms();
  const den = startDriver();
  await den.until((all) => all.length > 0);
  await den.accept(id, commit);
  database.run(
    `CREATE TEMP TRIGGER full BEFORE DELETE ON accepted_updates
    BEGIN SELECT RAISE(ABORT, 'full'); END`,
  );
  const log = spyOn(console, "error").mockImplementation(() => {});
  den.driver.updateArrived(id);
  expect(log).toHaveBeenCalledTimes(1);
  log.mockRestore();
});

test("a commit that came after the person looked isn't accepted", async () => {
  const seen = await proposeFilms();
  const den = startDriver();
  await den.until((all) => all.length > 0);
  const next = { [films]: compose("jellyfin/jellyfin:10.11.6") };
  await github.push(12, next);
  await expect(den.accept(id, seen)).rejects.toThrow("has changed since");

  const [now] = await den.until(([one]) => one?.commit !== seen);
  const elsewhere = [gitFile(repo, "test", films)];
  await expect(den.accept(id, now!.commit, elsewhere)).rejects.toThrow(
    "has changed since",
  );

  // It can also arrive after the last look and before the merge. Then GitHub refuses.
  let pushed = false;
  github.intercept((name, go) => {
    if (!name.startsWith("PUT") || pushed) return undefined;
    pushed = true;
    return github
      .push(12, { [films]: compose("jellyfin/jellyfin:10.11.7") })
      .then(go);
  });
  await expect(den.accept(id, now!.commit)).rejects.toThrow(
    "has changed since",
  );
  expect(await github.file(films)).toContain("10.11.4");
  await den.until((all) => all.every(({ accepted }) => !accepted));
});

test("a change that was taken back from Git doesn't return with a version", async () => {
  const both = (app: string, database: string) =>
    `${compose(`jellyfin/jellyfin:${app}`)}  database:\n    image: postgres:${database}\n`;
  await github.push("main", { [films]: both("10.11.4", "17.1") });
  // The bot starts from the newest commit, and then someone takes that commit back.
  await github.push("main", {
    [photos]: `${compose("example/photos:v2.4.1")}    privileged: true\n`,
  });
  const first = await github.propose(12, {
    files: { [films]: both("10.11.5", "17.1") },
  });
  const den = startDriver();
  await den.until(([one]) => one !== undefined && !one.problem);
  await github.dropCommit();
  await expect(den.accept(id, first)).rejects.toThrow("Look at it");
  await den.until(([one]) => one?.problem !== undefined);

  await github.push("main", { [films]: both("10.11.4", "17.2") });
  const second = await github.propose(13, {
    files: { [films]: both("10.11.5", "17.2") },
  });
  const other = `${repo}#13`;
  const find = (all: ProposedUpdate[]) => all.find((one) => one.id === other);
  const next = startDriver();
  expect(find(await next.until((all) => Boolean(find(all))))?.changes) //
    .toHaveLength(1);
  await github.dropCommit();
  await expect(next.accept(other, second)).rejects.toThrow("has changed since");
  await next.until((all) => find(all)?.changes.length === 2);
  expect(github.mergeBodies).toEqual([]);
});

test("a merge whose answer got lost counts, and a new den knows of it", async () => {
  const commit = await proposeFilms();
  const den = startDriver();
  await den.until((all) => all.length > 0);
  github.intercept((name, go) =>
    name.startsWith("PUT")
      ? go().then(() => new Response("Bad gateway", { status: 502 }))
      : undefined,
  );
  await den.accept(id, commit);
  expect(den.state.updates).toMatchObject([{ id, accepted: true }]);
  await den.end();

  // Trying again must work without GitHub, because everything it has to do is done.
  github.intercept(() => Promise.resolve(new Response("", { status: 503 })));
  const next = startDriver();
  const [update] = await next.until((all) => all.length > 0);
  expect(update).toMatchObject({
    accepted: true,
    images: { app: "jellyfin/jellyfin:10.11.5" },
  });
  await next.accept(id, commit);
  expect(github.mergeBodies).toHaveLength(1);
});

test("an answer that breaks off in the middle is no answer", async () => {
  const half = () => new Response('{"merged": tr');
  const commit = await proposeFilms();
  const den = startDriver();
  await den.until((all) => all.length > 0);
  github.intercept((name, go) =>
    name.startsWith("PUT") ? go().then(half) : undefined,
  );
  await den.accept(id, commit);
  expect(den.state.updates).toMatchObject([{ id, accepted: true }]);
  await den.end();

  github.intercept(() => Promise.resolve(half()));
  expect((await startDriver().connection())?.problem).toContain(
    "GitHub doesn't answer.",
  );
});

test("GitHub that goes silent after the merge is asked again later", async () => {
  const commit = await proposeFilms();
  const den = startDriver();
  await den.until((all) => all.length > 0);
  let isSilent = false;
  github.intercept((name, go) => {
    const silence = () => new Response("", { status: 503 });
    if (name.startsWith("PUT")) {
      isSilent = true;
      return go().then(silence);
    }
    return isSilent ? Promise.resolve(silence()) : undefined;
  });
  await expect(den.accept(id, commit)).rejects.toThrow("Check the result");
  await den.end();
  isSilent = false;
  const next = startDriver();
  await next.until(([update]) => update?.accepted === true);
});

test("a den that ended during the merge finds out how it went", async () => {
  const commit = await proposeFilms();
  await github.propose(13, {
    files: { [photos]: compose("example/photos:v2.4.2") },
  });
  const den = startDriver();
  const updates = await den.until((all) => all.length === 2);
  await den.end();
  // What the den had written when it ended: GitHub merged one, and never heard of the other.
  for (const update of updates) {
    database.run("INSERT INTO accepted_updates (id, content) VALUES (?, ?)", [
      update.id,
      JSON.stringify({ update }),
    ]);
  }
  await fetch(`${github.api}/repos/${repo}/pulls/12/merge`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ sha: commit }),
  });
  const next = startDriver();
  const now = await next.until((all) => all.length === 2);
  expect(now.find((one) => one.id === id)?.accepted).toBe(true);
  expect(now.find((one) => one.id !== id)?.accepted).toBeUndefined();
});

test("a version that never ran stops waiting once a newer one is accepted", async () => {
  const first = await proposeFilms();
  const den = startDriver();
  await den.until((all) => all.length > 0);
  await den.accept(id, first);
  // Its image doesn't exist, for example, and the next one comes soon.
  const second = await github.propose(13, {
    files: { [films]: compose("jellyfin/jellyfin:10.11.6") },
  });
  const third = await github.propose(14, {
    files: { [photos]: compose("example/photos:v2.4.2") },
  });
  const next = startDriver();
  await next.until((all) => all.length === 3);
  await next.accept(`${repo}#14`, third);
  expect(next.state.updates).toHaveLength(3);
  await next.accept(`${repo}#13`, second);
  expect(next.state.updates?.map((one) => one.id).toSorted()).toEqual([
    `${repo}#13`,
    `${repo}#14`,
  ]);
});

test("a version that Git doesn't have anymore stops waiting", async () => {
  const commit = await proposeFilms();
  const den = startDriver();
  await den.until((all) => all.length > 0);
  await den.accept(id, commit);
  await den.end();
  await github.push("main", { [films]: compose("jellyfin/jellyfin:10.11.4") });
  database.run("UPDATE accepted_updates SET merged_at = 1");
  const next = startDriver();
  await next.until(
    (all) => all.length === 0 && next.state.updates !== undefined,
  );
});

test("two versions for one repository can be accepted at the same time", async () => {
  const first = await proposeFilms();
  const second = await github.propose(13, {
    files: { [photos]: compose("example/photos:v2.4.2") },
  });
  const den = startDriver();
  await den.until((all) => all.length === 2);
  let refused = false;
  github.intercept((name) => {
    if (!name.startsWith("PUT") || refused) return undefined;
    refused = true;
    return Promise.resolve(
      Response.json(
        {
          message: "Base branch was modified. Review and try the merge again.",
        },
        { status: 405 },
      ),
    );
  });
  await Promise.all([den.accept(id, first), den.accept(`${repo}#13`, second)]);
  expect(await github.file(films)).toContain("10.11.5");
  expect(await github.file(photos)).toContain("v2.4.2");
});

test("a wrong token, missing rights and a missing repository are explained", async () => {
  const wrong = startDriver({ token: "wrong" });
  expect((await wrong.connection())?.problem).toContain("GITHUB_TOKEN");

  for (const [status, text] of [
    [403, "Contents (read and write)"],
    [404, `can't see ${repo}`],
    [500, "problem of its own"],
  ] as const) {
    github.intercept(() =>
      Promise.resolve(Response.json({ message: "No" }, { status })),
    );
    const den = startDriver();
    expect((await den.connection())?.problem).toContain(text);
  }

  github.intercept(() =>
    Promise.resolve(
      Response.json(
        { message: "API rate limit exceeded" },
        { status: 403, headers: { "x-ratelimit-remaining": "0" } },
      ),
    ),
  );
  expect((await startDriver().connection())?.problem).toContain(
    "SnakeDen asks again in a few minutes",
  );
  // The second limit has no such header, only its text.
  github.intercept(() =>
    Promise.resolve(
      Response.json(
        { message: "You have exceeded a secondary rate limit." },
        { status: 403, headers: { "x-ratelimit-remaining": "4000" } },
      ),
    ),
  );
  expect((await startDriver().connection())?.problem).toContain(
    "SnakeDen asks again in a few minutes",
  );
});

test("a version that didn't work is taken back, and known when the bot proposes it again", async () => {
  const commit = await proposeFilms();
  const den = startDriver();
  await den.until((all) => all.length > 0);
  await den.accept(id, commit);
  await github.push("main", { [photos]: compose("example/photos:v2.5.0") });

  await den.driver.takeBackUpdate(id, "Go back to the last version of Films");
  expect(await github.file(films)).toBe(compose("jellyfin/jellyfin:10.11.4"));
  expect(await github.file(photos)).toContain("v2.5.0");
  expect((await github.log())[0]).toBe("Go back to the last version of Films");
  await den.until((all) => all.length === 0);
  await den.end();

  await github.propose(15, {
    files: { [films]: compose("jellyfin/jellyfin:10.11.5") },
  });
  await github.propose(16, {
    files: { [films]: compose("jellyfin/jellyfin:10.11.6") },
  });
  const next = startDriver();
  const updates = await next.until((all) => all.length === 2);
  expect(updates.map(({ failedBefore }) => failedBefore)).toEqual([
    true,
    undefined,
  ]);
});

test("nothing is taken back when somebody has changed the same line since", async () => {
  const commit = await proposeFilms();
  const den = startDriver();
  await den.until((all) => all.length > 0);
  await den.accept(id, commit);
  const newer = compose("jellyfin/jellyfin:10.11.9");
  await github.push("main", { [films]: newer });
  await expect(den.driver.takeBackUpdate(id, "Go back")).rejects.toThrow(
    "Somebody has changed the same lines",
  );
  expect(await github.file(films)).toBe(newer);
});

test("a path that leads somewhere else never becomes a request", async () => {
  const den = startDriver();
  await den.connection();
  const before = github.requests.length;
  for (const path of ["films/../../x", "./films/a", "films//a", "/films"]) {
    const file = gitFile(repo, "main", path);
    await expect(den.driver.readFiles([file])).rejects.toThrow(
      "isn't the path",
    );
  }
  expect(
    github.requests.slice(before).filter((one) => /x$|a$/.test(one)),
  ).toEqual([]);
});

const notes = "notes/compose.yaml";
const built = (tag: string, before = "v1.0.0"): BuiltVersion => ({
  ...{ app: "notes", file: gitFile(repo, "main", notes), major: false },
  url: `https://github.com/sam/notes/releases/tag/${tag}`,
  commit: tag.replace(/\D/g, "").padEnd(40, "0"),
  images: [
    {
      service: "app",
      before: `local/notes:${before}`,
      image: `local/notes:${tag}`,
    },
  ],
});
const withNotes = () =>
  github.push("main", { [notes]: `# Mine\n${compose("local/notes:v1.0.0")}` });

test("what a machine has built waits like a proposal, and gets into Git when somebody accepts it", async () => {
  await withNotes();
  const den = startDriver();
  den.driver.offerBuilt!([built("v1.1.0")]);
  const [update] = await den.until((all) => all.length > 0);
  expect(update).toMatchObject({
    changes: [{ service: "app", from: "v1.0.0", to: "v1.1.0" }],
    images: { app: "local/notes:v1.1.0" },
    hasNotes: false,
  });
  await den.accept(update!.id, update!.commit);
  expect(await github.file(notes)).toBe(
    `# Mine\n${compose("local/notes:v1.1.0")}`,
  );
  expect((await github.log())[0]).toBe("Update notes to v1.1.0");
  // Until the app runs it, it isn't over, also for the next den.
  expect(den.state.updates).toMatchObject([{ accepted: true }]);
  await den.end();
  const next = startDriver();
  await next.until(([one]) => one?.accepted === true);

  // It didn't work, so the old one is back.
  await next.driver.takeBackUpdate(update!.id, "Go back");
  expect(await github.file(notes)).toBe(
    `# Mine\n${compose("local/notes:v1.0.0")}`,
  );
  next.driver.offerBuilt!([built("v1.1.0")]);
  await next.until(([one]) => one?.failedBefore === true);
});

test("a build is only accepted as the person saw it, and where Git still has the one before", async () => {
  await withNotes();
  const den = startDriver();
  den.driver.offerBuilt!([built("v1.1.0")]);
  const [update] = await den.until((all) => all.length > 0);
  await expect(den.accept(update!.id, "f".repeat(40))).rejects.toThrow(
    "has changed since you looked",
  );
  await github.push("main", { [notes]: compose("local/notes:v1.0.5") });
  await expect(den.accept(update!.id, update!.commit)).rejects.toThrow(
    "Git names another version by now",
  );
  expect(await github.file(notes)).toBe(compose("local/notes:v1.0.5"));
  expect(den.state.updates).toHaveLength(1);
  // A newer one takes its place.
  den.driver.offerBuilt!([built("v1.2.0")]);
  await den.until(([one]) => one?.changes[0]?.to === "v1.2.0");
  await expect(den.accept(update!.id, update!.commit)).rejects.toThrow(
    "has changed since you looked",
  );
});

test("a den that ended while it wrote a build into Git finds out how it went", async () => {
  await withNotes();
  const den = startDriver();
  den.driver.offerBuilt!([built("v1.1.0")]);
  const [update] = await den.until((all) => all.length > 0);
  // The commit gets through, but the den never hears of it.
  github.intercept((name, go) =>
    name.startsWith("PATCH /git/refs")
      ? go().then(() => new Promise<Response>(() => {}))
      : undefined,
  );
  void den.accept(update!.id, update!.commit).catch(() => {});
  while (!(await github.file(notes)).includes("v1.1.0")) await Bun.sleep(5);
  github.intercept(() => undefined);
  const next = startDriver();
  await next.until(([one]) => one?.accepted === true);
});

test("a look at GitHub in the middle doesn't make the den forget what it writes", async () => {
  await withNotes();
  const den = startDriver({}, 1);
  den.driver.offerBuilt!([built("v1.1.0")]);
  const [update] = await den.until((all) => all.length > 0);
  github.intercept((name, go) =>
    name.startsWith("PATCH /git/refs") ? Bun.sleep(100).then(go) : undefined,
  );
  await den.accept(update!.id, update!.commit);
  expect(den.state.updates).toMatchObject([{ accepted: true }]);
  await den.driver.takeBackUpdate(update!.id, "Go back");
  expect(await github.file(notes)).toContain("local/notes:v1.0.0");
});

test("the den says two weeks before a token ends", async () => {
  const day = 86_400_000;
  const second = Math.floor(Date.now() / 1000) * 1000;
  const ends: Record<string, string> = {
    [token]: new Date(second + 13 * day).toISOString(),
    machines: new Date(second + 100 * day).toISOString(),
  };
  const api = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const own = request.headers.get("authorization")!.slice(7);
      const answer = await fetch(github.api + pathname + search, {
        headers: {
          ...Object.fromEntries(request.headers),
          authorization: `Bearer ${token}`,
        },
      });
      const headers = new Headers(answer.headers);
      headers.delete("content-encoding");
      headers.set(
        "github-authentication-token-expiration",
        `${ends[own]!.slice(0, 19).replace("T", " ")} UTC`,
      );
      return new Response(await answer.arrayBuffer(), {
        status: answer.status,
        headers,
      });
    },
  });
  const real = github.api;
  Object.assign(github, { api: `http://localhost:${api.port}` });
  try {
    const den = startDriver({ machinesToken: "machines" });
    Object.assign(github, { api: real });
    expect(await den.connection()).toEqual({
      state: "connected",
      tokens: [
        { name: "GITHUB_TOKEN", endsAt: ends[token]! },
        { name: "GITHUB_MACHINES_TOKEN", endsAt: ends.machines! },
      ],
    });
    expect(den.state.alerts).toMatchObject([
      {
        ...{ id: "github/token/GITHUB_TOKEN", source: "github" },
        ...{
          level: "warning",
          title: expect.stringMatching(/^GITHUB_TOKEN ends on /),
        },
      },
    ]);
    await den.end();
  } finally {
    await api.stop(true);
  }
});
