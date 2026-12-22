import { afterEach, beforeEach, expect, test } from "bun:test";
import { contentId } from "../../core/content-id.ts";
import { type GitChange, Problem } from "../../core/drivers.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import { fakeGithub, token } from "./fake-github.ts";
import { githubDriver } from "./index.ts";

const repo = "Example/homelab";
const [films, sync, old] = [
  "home/films/compose.yaml",
  "sync/stacks.toml",
  "home/old/compose.yaml",
];
const nameOf = (path: string) => `example/homelab@main:${path}`;
const files = { [films]: "a: 1\n", [sync]: "one\n", [old]: "old\n" };
const added = "home/über films/compose.yaml";
const text = "\ufeffb: é\r\n";
/** Adds, changes and deletes. */
const changes: GitChange[] = [
  { file: nameOf(added), text },
  { file: nameOf(sync), seen: contentId("one\n"), text: "two\n" },
  { file: nameOf(old), seen: contentId("old\n") },
];

let github: Awaited<ReturnType<typeof fakeGithub>>;
let driver: ReturnType<typeof startDriver>;

const startDriver = (name = repo) =>
  githubDriver(
    {
      repo: name,
      token,
      bot: "renovate[bot]",
      database: openTestDatabase(),
      api: github.api,
    },
    5,
  );

beforeEach(async () => {
  github = await fakeGithub(repo, files);
  driver = startDriver();
});
afterEach(() => github.stop());

const problemOf = async (action: Promise<unknown>): Promise<Problem> => {
  const error = await action.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(Problem);
  return error as Problem;
};
const writes = () =>
  github.requests.filter((name) => !name.startsWith("GET")).length;
const commits = async () => (await github.log()).length;

async function expectUntouched() {
  expect(await commits()).toBe(1);
  for (const [path, before] of Object.entries(files)) {
    expect(await github.file(path)).toBe(before);
  }
}

async function expectDone() {
  expect(await github.file(added)).toBe(text);
  expect(await github.file(sync)).toBe("two\n");
  expect(await github.file(films)).toBe("a: 1\n");
  expect(await driver.readFile(nameOf(old))).toBeUndefined();
}

test("one commit adds, changes and deletes, and a second try makes no other one", async () => {
  const commit = await driver.commit(changes, "Install Films");
  await expectDone();
  expect(await github.log()).toEqual(["Install Films", "Start"]);
  expect(await github.mode(added)).toBe("100644");

  const before = writes();
  expect(await driver.commit(changes, "Install Films")).toBe(commit);
  const next = await github.push("main", { "other.yaml": "a" });
  expect(await driver.commit(changes, "Install Films")).toBe(next);
  expect(writes()).toBe(before);
});

test("a file that isn't the one that was seen stops the whole commit", async () => {
  const cases: [GitChange, string][] = [
    [{ file: nameOf(films), text: "x" }, "Git has a file"],
    [{ file: nameOf(films) }, "Git has a file"],
    [
      { file: nameOf(films), seen: contentId("else"), text: "x" },
      "has changed in Git",
    ],
    [{ file: nameOf(films), seen: contentId("else") }, "has changed in Git"],
    [
      { file: nameOf("gone.yaml"), seen: contentId("else"), text: "x" },
      "Git doesn't have gone.yaml anymore",
    ],
  ];
  for (const [change, message] of cases) {
    const problem = await problemOf(driver.commit([...changes, change], "No"));
    expect(problem.message).toContain(message);
    expect(problem.status).toBe(409);
  }
  expect(writes()).toBe(0);
  await expectUntouched();
});

test("a push in between is kept, and every file is checked again", async () => {
  let pushes: Record<string, string>[] = [{ "a.yaml": "a" }, { "b.yaml": "b" }];
  github.intercept((name, go) => {
    const next = name.startsWith("PATCH") ? pushes.shift() : undefined;
    return next && github.push("main", next).then(go);
  });
  await driver.commit(changes, "Install Films");
  await expectDone();
  expect(await github.file("b.yaml")).toBe("b");
  expect(await commits()).toBe(4);

  // This time it's one of the files itself.
  pushes = [{ [films]: "theirs" }];
  const change = { file: nameOf(films), seen: contentId("a: 1\n"), text: "x" };
  const problem = await problemOf(driver.commit([change], "Change"));
  expect(problem.message).toContain("has changed in Git in the meantime");
  expect(await github.file(films)).toBe("theirs");
});

test("a branch that never rests ends the tries", async () => {
  let count = 0;
  github.intercept((name, go) =>
    name.startsWith("PATCH")
      ? github.push("main", { "a.yaml": `${count++}` }).then(go)
      : undefined,
  );
  const problem = await problemOf(driver.commit(changes, "Install Films"));
  expect(problem.message).toContain("Others keep changing the branch main");
  expect(count).toBe(5);
  expect(await github.file(sync)).toBe("one\n");
});

const requests = [
  "GET /git/ref/",
  "GET /git/commits/",
  "GET /git/trees/",
  "POST /git/trees",
  "POST /git/commits",
];
test.each(requests)("a lost answer to %s changes nothing", async (request) => {
  github.intercept((name, go) =>
    name.startsWith(request)
      ? go().then(() => new Response("Bad gateway", { status: 502 }))
      : undefined,
  );
  const problem = await problemOf(driver.commit(changes, "Install Films"));
  expect(problem.status).toBe(502);
  await expectUntouched();
  github.intercept(() => undefined);
  await driver.commit(changes, "Install Films");
  await expectDone();
});

test("a lost answer about the branch counts when the branch has the commit", async () => {
  for (const lost of [
    () => new Response("", { status: 502 }),
    () => new Response('{ "ref": "re'),
  ]) {
    await github.stop();
    github = await fakeGithub(repo, files);
    driver = startDriver();
    github.intercept((name, go) =>
      name.startsWith("PATCH")
        ? go()
            // Somebody else is quick enough to build on it.
            .then(() => github.push("main", { "other.yaml": "a" }))
            .then(lost)
        : undefined,
    );
    const commit = await driver.commit(changes, "Install Films");
    await expectDone();
    expect(await github.log()).toEqual([
      "Another change",
      "Install Films",
      "Start",
    ]);
    const head = await driver.commit(changes, "Install Films");
    expect(head).not.toBe(commit);
    expect(await driver.hasCommit(commit, head)).toBe(true);
  }
});

test("a lost answer that nothing explains says to look first", async () => {
  github.intercept((name) =>
    name.startsWith("PATCH")
      ? Promise.resolve(new Response("", { status: 502 }))
      : undefined,
  );
  const problem = await problemOf(driver.commit(changes, "Install Films"));
  expect(problem.status).toBe(504);
  expect(problem.message).toContain("Look at the repository before");
  await expectUntouched();
});

test("rules, found passwords and missing rights are named", async () => {
  for (const [rule, message] of [
    [
      "Repository rule violations found\n\nChanges must be made through a pull request.\n\n",
      "don't let SnakeDen change the branch main",
    ],
    ["Cannot update this protected ref.", "don't let SnakeDen change"],
    [
      "Repository rule violations found\n\nSecret detected in content\n\n",
      "GitHub found a password or key in the new files",
    ],
    ["Something new", "It says: Something new"],
  ] as const) {
    github.protect(rule);
    const problem = await problemOf(driver.commit(changes, "Install Films"));
    expect(problem.message).toContain(message);
  }
  github.intercept((name) =>
    name.startsWith("POST")
      ? Promise.resolve(
          Response.json(
            { message: "Resource not accessible by personal access token" },
            { status: 403 },
          ),
        )
      : undefined,
  );
  const problem = await problemOf(driver.commit(changes, "Install Films"));
  expect(problem.message).toContain("It needs Contents (read and write)");
  await expectUntouched();
});

test("a program stays one, and links and submodules are left alone", async () => {
  const seen = await github.pushEntry("run.sh", "100755", "one\n");
  await driver.commit(
    [{ file: nameOf("run.sh"), seen, text: "two\n" }],
    "Change",
  );
  expect(await github.file("run.sh")).toBe("two\n");
  expect(await github.mode("run.sh")).toBe("100755");

  const link = await github.pushEntry("link", "120000", films);
  const module = await github.pushEntry("module", "160000", "");
  const before = [writes(), await commits()];
  for (const change of [
    { file: nameOf("link"), seen: link, text: "x" },
    { file: nameOf("link"), seen: link },
    { file: nameOf("module"), seen: module },
    { file: nameOf("link/compose.yaml"), text: "x" },
    { file: nameOf(`${films}/compose.yaml`), text: "x" },
    { file: nameOf("home"), text: "x" },
  ]) {
    const problem = await problemOf(driver.commit([change], "No"));
    expect(problem.message).toContain("in Git isn't a normal");
  }
  expect([writes(), await commits()]).toEqual(before);
});

test("only clean names in one branch of this repository get to GitHub", async () => {
  const wrong = [
    ...["", "/a", "a/", "a//b", "../a", "a/../b", "./a", ".git/config", "a\nb"] //
      .map(nameOf),
    "example/other@main:a",
    "a.yaml",
  ];
  for (const file of wrong) {
    await problemOf(driver.commit([{ file, text: "x" }], "No"));
    await problemOf(driver.readFile(file));
  }
  const [a, b] = [nameOf("a"), nameOf("a/b")];
  for (const names of [[], [a, a], [a, b], [a, "example/homelab@dev:c"]]) {
    const all = names.map((file) => ({ file, text: "x" }));
    await problemOf(driver.commit(all, "No"));
  }
  expect(github.requests).toEqual([]);
});

test("a missing file is told apart from a branch or repository that can't be seen", async () => {
  expect(await driver.readFile(nameOf(films))).toEqual({
    file: nameOf(films),
    version: contentId("a: 1\n"),
    text: "a: 1\n",
  });
  expect(await driver.readFile(nameOf("gone.yaml"))).toBeUndefined();

  const branch = "example/homelab@new/dev:gone.yaml";
  const hidden = "example/hidden@main:gone.yaml";
  for (const [one, file, message] of [
    [driver, branch, "has no branch new/dev"],
    [startDriver("Example/hidden"), hidden, "can't see Example/hidden"],
  ] as const) {
    const reading = await problemOf(one.readFile(file));
    expect(reading.message).toContain(message);
    const saving = await problemOf(one.commit([{ file, text: "x" }], "No"));
    expect(saving.message).toContain(message);
  }

  // A file is missing for sure only when GitHub has answered about the branch.
  github.intercept((name) =>
    name.startsWith("GET /git/ref")
      ? Promise.resolve(new Response("", { status: 503 }))
      : undefined,
  );
  await problemOf(driver.readFile(nameOf("gone.yaml")));
  github.intercept(() => undefined);
  github.empty();
  const problem = await problemOf(driver.commit(changes, "Install Films"));
  expect(problem.message).toContain("Example/homelab is empty");
});

test("a commit has another one when it builds on it", async () => {
  const older = await github.push("main", { "a.yaml": "a" });
  const own = await driver.commit(changes, "Install Films");
  const newer = await github.push("main", { "b.yaml": "b" });
  expect(await driver.hasCommit(own, own.slice(0, 7))).toBe(true);
  expect(await driver.hasCommit(own, newer.slice(0, 7))).toBe(true);
  expect(await driver.hasCommit(own, older)).toBe(false);
  expect(await driver.hasCommit(own, "0000000")).toBe(false);
  expect(await driver.hasCommit(own, "")).toBe(false);

  github.intercept(() => Promise.resolve(new Response("", { status: 503 })));
  expect(await driver.hasCommit(own, newer.slice(0, 7))).toBe(true);
  await problemOf(driver.hasCommit(own, older));
});
