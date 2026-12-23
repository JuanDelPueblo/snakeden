import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  type DriverUpdate,
  type FoundVersion,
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
const notes = "notes/compose.yaml";

let github: Awaited<ReturnType<typeof fakeGithub>>;
let database: Database;
let stops: (() => Promise<void>)[];

beforeEach(async () => {
  stops = [];
  database = openTestDatabase();
  github = await fakeGithub(repo, {
    [films]: compose("jellyfin/jellyfin:10.11.4"),
    [photos]: compose("example/photos:v2.4.1"),
    [notes]: `# Mine\n${compose("local/notes:v1.0.0")}`,
    "README.md": "Homelab\n",
  });
});

afterEach(async () => {
  for (const stop of stops) await stop();
  await github.stop();
});

/** Starts a den's driver. A second one with the same database is the den after a restart. */
function startDriver(
  options: { token?: string; machinesToken?: string } = {},
  readEvery?: number,
) {
  const driver = githubDriver(
    {
      repo,
      token,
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
  /** Answers with the version as the den shows it. */
  const offer = async (...versions: FoundVersion[]) => {
    driver.offerVersions!(versions);
    return await until((all) => all.length >= versions.length);
  };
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
    offer,
    accept: ({ id, commit, files }: ProposedUpdate) =>
      driver.acceptUpdate(
        { id, commit, files },
        { step: (title) => steps.push(title) },
      ),
  };
}

const source = "https://github.com/jellyfin/jellyfin";
const film = (
  version = "10.11.5",
  before = "10.11.4",
  more: Partial<FoundVersion> = {},
): FoundVersion => ({
  ...{ app: "films", file: gitFile(repo, "main", films), url: source },
  major: false,
  images: [
    {
      ...{ service: "app", source },
      before: `jellyfin/jellyfin:${before}`,
      image: `jellyfin/jellyfin:${version}`,
    },
  ],
  ...more,
});
const photo: FoundVersion = {
  ...{ app: "photos", file: gitFile(repo, "main", photos), major: false },
  url: "https://hub.docker.com/r/example/photos",
  images: [
    {
      service: "app",
      before: "example/photos:v2.4.1",
      image: "example/photos:v2.4.2",
    },
  ],
};
/** One that a machine has built itself. */
const built = (tag: string, before = "v1.0.0"): FoundVersion => ({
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
const isWrite = (name: string) => name.startsWith("PATCH /git/refs");

test("what a machine has found waits for somebody, with its versions", async () => {
  const den = startDriver();
  const [update] = await den.offer(film("11.0.0", undefined, { major: true }));
  expect(update).toEqual({
    id: expect.stringMatching(/^Example\/homelab#new-[0-9a-f]{16}$/),
    commit: expect.stringMatching(/^[0-9a-f]{64}$/),
    url: source,
    changes: [{ service: "app", from: "10.11.4", to: "11.0.0" }],
    major: true,
    hasNotes: false,
    files: ["example/homelab@main:films/compose.yaml"],
    images: { app: "jellyfin/jellyfin:11.0.0" },
  });
  // Once Git has it, the machine doesn't name it anymore.
  den.driver.offerVersions!([]);
  expect(den.state.updates).toEqual([]);
});

test("the digest is only named when nothing else tells two versions apart", async () => {
  const den = startDriver();
  const [a, b] = ["a", "b"].map((letter) => `sha256:${letter.repeat(64)}`);
  const step = (before: string, image: string) =>
    film(undefined, undefined, {
      images: [{ service: "app", before: `x:${before}`, image: `x:${image}` }],
    });
  const [first] = await den.offer(step(`1.0@${a}`, `1.1@${b}`));
  expect(first!.changes).toMatchObject([{ from: "1.0", to: "1.1" }]);
  den.driver.offerVersions!([step(`1.0@${a}`, `1.0@${b}`)]);
  expect(den.state.updates![0]!.changes).toMatchObject([
    { from: "1.0 (aaaaaaa)", to: "1.0 (bbbbbbb)" },
  ]);
});

test("accepting changes only the version in the file", async () => {
  await github.push("main", {
    [films]: `# Films\n${compose('"jellyfin/jellyfin:10.11.4" # keep')}`,
  });
  const den = startDriver();
  const [update] = await den.offer(film());
  await den.accept(update!);
  expect(den.steps).toEqual(["Accepting the new version"]);
  expect(await github.file(films)).toBe(
    `# Films\n${compose('"jellyfin/jellyfin:10.11.5" # keep')}`,
  );
  expect((await github.log())[0]).toBe("Update films to 10.11.5");
  expect(den.state.updates).toMatchObject([{ id: update!.id, accepted: true }]);
  den.driver.offerVersions!([]);
  expect(den.state.updates).toHaveLength(1);
  den.driver.updateArrived(update!.id);
  expect(den.state.updates).toEqual([]);
});

test("a version is on the disk before GitHub hears of it", async () => {
  const den = startDriver();
  const [update] = await den.offer(film());
  database.run("PRAGMA synchronous = NORMAL");
  database.run("CREATE TEMP TABLE levels (level INTEGER)");
  database.run(
    `CREATE TEMP TRIGGER watch AFTER INSERT ON accepted_updates
    BEGIN INSERT INTO levels SELECT synchronous FROM pragma_synchronous; END`,
  );
  await den.accept(update!);
  // 2 is FULL, the first level that waits for the disk.
  expect(database.query("SELECT level FROM levels").all()).toEqual([
    { level: 2 },
  ]);
  expect(database.query("PRAGMA synchronous").get()).toEqual({
    synchronous: 1,
  });
});

test("a full disk doesn't turn an update that worked into a failure", async () => {
  const den = startDriver();
  const [update] = await den.offer(film());
  await den.accept(update!);
  database.run(
    `CREATE TEMP TRIGGER full BEFORE DELETE ON accepted_updates
    BEGIN SELECT RAISE(ABORT, 'full'); END`,
  );
  const log = spyOn(console, "error").mockImplementation(() => {});
  den.driver.updateArrived(update!.id);
  expect(log).toHaveBeenCalledTimes(1);
  log.mockRestore();
});

test("a write whose answer got lost counts, and a new den knows of it", async () => {
  const den = startDriver();
  const [update] = await den.offer(film());
  github.intercept((name, go) =>
    isWrite(name)
      ? go().then(() => new Response("Bad gateway", { status: 502 }))
      : undefined,
  );
  await den.accept(update!);
  expect(den.state.updates).toMatchObject([{ id: update!.id, accepted: true }]);
  await den.end();

  // Trying again must work without GitHub, because everything it has to do is done.
  github.intercept(() => Promise.resolve(new Response("", { status: 503 })));
  const next = startDriver();
  const [found] = await next.until((all) => all.length > 0);
  expect(found).toMatchObject({
    accepted: true,
    images: { app: "jellyfin/jellyfin:10.11.5" },
  });
  await next.accept(update!);
  expect((await github.log())[0]).toBe("Update films to 10.11.5");
});

test("an answer that breaks off in the middle is no answer", async () => {
  const half = () => new Response('{"object": tr');
  const den = startDriver();
  const [update] = await den.offer(film());
  github.intercept((name, go) => (isWrite(name) ? go().then(half) : undefined));
  await den.accept(update!);
  expect(den.state.updates).toMatchObject([{ id: update!.id, accepted: true }]);
  await den.end();

  github.intercept(() => Promise.resolve(half()));
  expect((await startDriver().connection())?.problem).toContain(
    "GitHub doesn't answer.",
  );
});

test("GitHub that goes silent after the write is asked again later", async () => {
  const den = startDriver();
  const [update] = await den.offer(film());
  let isSilent = false;
  github.intercept((name, go) => {
    const silence = () => new Response("", { status: 503 });
    if (isWrite(name)) {
      isSilent = true;
      return go().then(silence);
    }
    return isSilent ? Promise.resolve(silence()) : undefined;
  });
  await expect(den.accept(update!)).rejects.toThrow("problem of its own");
  await den.end();
  isSilent = false;
  const next = startDriver();
  await next.until(([one]) => one?.accepted === true);
});

test("a version that never ran stops waiting once a newer one is accepted", async () => {
  const den = startDriver();
  const [first] = await den.offer(film());
  await den.accept(first!);
  // Its image doesn't start, for example, and the next one comes soon.
  const newer = film("10.11.6", "10.11.5");
  const next = startDriver();
  const [, , third] = await next
    .offer(newer, photo)
    .then(() => next.until((all) => all.length === 3))
    .then((all) =>
      all.toSorted((a, b) => Number(!!b.accepted) - Number(!!a.accepted)),
    );
  await next.accept(third!);
  expect(next.state.updates).toHaveLength(3);
  const second = next.state.updates!.find(
    ({ images }) => images.app === "jellyfin/jellyfin:10.11.6",
  )!;
  await next.accept(second);
  expect(next.state.updates!.map(({ id }) => id).toSorted()).toEqual(
    [second.id, third!.id].toSorted(),
  );
  // The app still runs what it ran before both, so that is what comes back.
  await next.driver.takeBackUpdate(second.id, "Go back");
  expect(await github.file(films)).toBe(compose("jellyfin/jellyfin:10.11.4"));
});

test("a version that Git doesn't have anymore stops waiting", async () => {
  const den = startDriver();
  const [update] = await den.offer(film());
  await den.accept(update!);
  await den.end();
  await github.push("main", { [films]: compose("jellyfin/jellyfin:10.11.4") });
  database.run("UPDATE accepted_updates SET merged_at = 1");
  const next = startDriver();
  await next.until(
    (all) => all.length === 0 && next.state.updates !== undefined,
  );
});

test("two versions for one repository can be accepted at the same time", async () => {
  const den = startDriver();
  const updates = await den.offer(film(), photo);
  await Promise.all(updates.map((update) => den.accept(update)));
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

test("nothing is taken back when somebody has changed the same line since", async () => {
  const den = startDriver();
  const [update] = await den.offer(film());
  await den.accept(update!);
  const newer = compose("jellyfin/jellyfin:10.11.9");
  await github.push("main", { [films]: newer });
  await expect(
    den.driver.takeBackUpdate(update!.id, "Go back"),
  ).rejects.toThrow("Somebody has changed the same lines");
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

test("what a machine has built gets into Git when somebody accepts it, and out of it again when it doesn't work", async () => {
  const den = startDriver();
  const [update] = await den.offer(built("v1.1.0"));
  expect(update).toMatchObject({
    changes: [{ service: "app", from: "v1.0.0", to: "v1.1.0" }],
    images: { app: "local/notes:v1.1.0" },
    hasNotes: false,
  });
  await den.accept(update!);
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
  next.driver.offerVersions!([built("v1.1.0")]);
  await next.until(([one]) => one?.failedBefore === true);
});

test("a version is only accepted as the person saw it, and where Git still has the one before", async () => {
  const den = startDriver();
  const [update] = await den.offer(built("v1.1.0"));
  await expect(
    den.accept({ ...update!, commit: "f".repeat(40) }),
  ).rejects.toThrow("has changed since you looked");
  await github.push("main", { [notes]: compose("local/notes:v1.0.5") });
  await expect(den.accept(update!)).rejects.toThrow(
    "Git names another version by now",
  );
  expect(await github.file(notes)).toBe(compose("local/notes:v1.0.5"));
  expect(den.state.updates).toHaveLength(1);
  // A newer one takes its place.
  den.driver.offerVersions!([built("v1.2.0")]);
  await den.until(([one]) => one?.changes[0]?.to === "v1.2.0");
  await expect(den.accept(update!)).rejects.toThrow(
    "has changed since you looked",
  );
});

test("a new build of the database doesn't bring back the version that went wrong", async () => {
  const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
  const both = (app: string, database: string) =>
    `services:\n  app:\n    image: jellyfin/jellyfin:${app}\n  database:\n    image: postgres:18@${digest(database)}\n`;
  await github.push("main", { [films]: both("10.11.4", "a") });
  const version = (app: string, database: string) =>
    film(app, "10.11.4", {
      images: [
        film(app).images[0]!,
        {
          service: "database",
          before: `postgres:18@${digest("a")}`,
          image: `postgres:18@${digest(database)}`,
        },
      ],
    });
  const den = startDriver();
  const [update] = await den.offer(version("10.11.5", "b"));
  await den.accept(update!);
  await den.driver.takeBackUpdate(update!.id, "Go back");
  expect(await github.file(films)).toBe(both("10.11.4", "a"));
  const hasFailed = (...offered: Parameters<typeof version>) => {
    den.driver.offerVersions!([version(...offered)]);
    return den.state.updates![0]!.failedBefore === true;
  };
  expect(hasFailed("10.11.5", "b")).toBeTrue();
  expect(hasFailed("10.11.5", "c")).toBeTrue();
  // Nothing says that the database was the cause.
  expect(hasFailed("10.11.6", "b")).toBeFalse();
});

test("a version that can't be written says what to do", async () => {
  await github.push("main", {
    [films]: `x: &i jellyfin/jellyfin:10.11.4\n${compose("*i")}`,
  });
  const den = startDriver();
  const [update] = await den.offer(film());
  await expect(den.accept(update!)).rejects.toThrow(
    "SnakeDen can't change the version in compose.yaml. Write jellyfin/jellyfin:10.11.5 there yourself.",
  );
});

test("a den that ended while it wrote a version into Git finds out how it went", async () => {
  const den = startDriver();
  const [update] = await den.offer(built("v1.1.0"));
  // The commit gets through, but the den never hears of it.
  github.intercept((name, go) =>
    name.startsWith("PATCH /git/refs")
      ? go().then(() => new Promise<Response>(() => {}))
      : undefined,
  );
  void den.accept(update!).catch(() => {});
  while (!(await github.file(notes)).includes("v1.1.0")) await Bun.sleep(5);
  github.intercept(() => undefined);
  const next = startDriver();
  await next.until(([one]) => one?.accepted === true);
});

test("a look at GitHub in the middle doesn't make the den forget what it writes", async () => {
  const den = startDriver({}, 1);
  const [update] = await den.offer(built("v1.1.0"));
  github.intercept((name, go) =>
    name.startsWith("PATCH /git/refs") ? Bun.sleep(100).then(go) : undefined,
  );
  await den.accept(update!);
  expect(den.state.updates).toMatchObject([{ accepted: true }]);
  await den.driver.takeBackUpdate(update!.id, "Go back");
  expect(await github.file(notes)).toContain("local/notes:v1.0.0");
});

test("versions that a den from before had merged still end", async () => {
  const before = "jellyfin/jellyfin:10.11.4";
  const image = "jellyfin/jellyfin:10.11.5";
  for (const [number, version, mergedAt] of [
    [12, image, 1],
    [13, "jellyfin/jellyfin:10.11.6", null],
  ] as const) {
    const id = `${repo}#${number}`;
    const update = {
      ...{ id, commit: "a".repeat(40), url: `https://github.com/${id}` },
      ...{ changes: [], major: false, hasNotes: false },
      files: [gitFile(repo, "main", films)],
      images: { app: version },
    };
    const images = [{ service: "app", before, image: version }];
    database.run(
      "INSERT INTO accepted_updates (id, merged_at, content) VALUES (?, ?, ?)",
      [id, mergedAt, JSON.stringify({ update, images })],
    );
  }
  await github.push("main", { [films]: compose(image) });
  const den = startDriver();
  await den.connection();
  await den.until((all) => all.length === 1);
  expect(den.state.updates).toMatchObject([
    { id: `${repo}#12`, accepted: true },
  ]);
});

const release = (tag_name: string, body: string, more = {}) => ({
  ...{ tag_name, body, name: null, draft: false, prerelease: false },
  html_url: `${source}/releases/tag/${tag_name}`,
  ...more,
});

test("the release notes come from the repo that the image names", async () => {
  github.releases.set("jellyfin/jellyfin", [
    release("v10.11.6", "Later"),
    release("v10.11.5", "* Fix <b>subtitles</b>"),
    release("v10.11.4", "Before"),
  ]);
  const den = startDriver();
  await den.offer(film());
  const [update] = await den.until(([one]) => one?.hasNotes === true);
  expect(update!.url).toBe(`${source}/releases/tag/v10.11.5`);
  expect(den.driver.updateNotes(update!.id)).toBe(
    "v10.11.5\n\n- Fix subtitles",
  );
  // They are still there after GitHub has the version, and nobody asks twice.
  await den.accept(update!);
  expect(den.driver.updateNotes(update!.id)).toContain("subtitles");
  den.driver.offerVersions!([film(), photo]);
  await den.until((all) => all.length === 2);
  await Bun.sleep(30);
  const asked = github.requests.filter((name) => name.includes("/releases"));
  expect(asked).toEqual(["GET /repos/jellyfin/jellyfin/releases"]);
});

test("a repo that is gone or somewhere else costs nothing but its notes", async () => {
  const den = startDriver();
  const from = (source: string) =>
    film(undefined, undefined, {
      images: [{ ...film().images[0]!, source }],
    });
  for (const page of [
    "https://github.com/gone/gone",
    "https://github.com/../../user",
    "https://github.com/a/..",
    "https://github.com.example.org/a/b",
    "https://example.org/a/b",
  ]) {
    den.driver.offerVersions!([]);
    await den.offer(from(page));
    await Bun.sleep(5);
  }
  expect(github.requests.filter((name) => /releases|user/.test(name))).toEqual([
    "GET /repos/gone/gone/releases",
  ]);
  const [update] = den.state.updates!;
  expect(update!.hasNotes).toBeFalse();
  await den.accept(update!);
  expect(await github.file(films)).toContain("10.11.5");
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
