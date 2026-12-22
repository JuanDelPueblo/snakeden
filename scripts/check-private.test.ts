import { $ } from "bun";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noGitConfig } from "../src/drivers/github/fake-github.ts";
import { findMatches, parseTerms } from "./check-private.ts";

const terms = parseTerms("# comment\n\nSecret.Example\n 10.1.2.3 \n");

test("terms skip blank lines and comments", () => {
  expect(terms).toEqual(["secret.example", "10.1.2.3"]);
});

test("a match reports its place without the term", () => {
  const matches = findMatches(
    [{ name: "a.md", content: "fine\nsee https://app.SECRET.example" }],
    terms,
  );
  expect(matches).toEqual(["a.md: line 2"]);
});

test("a private file name is not printed", () => {
  const matches = findMatches(
    [{ name: "secret.example.md", content: "" }],
    terms,
  );
  expect(matches).toEqual(["source 1: the name itself"]);
});

test("clean files pass", () => {
  expect(findMatches([{ name: "a.md", content: "fine" }], terms)).toEqual([]);
});

async function makeRepository() {
  const folder = await mkdtemp(join(tmpdir(), "snakeden-history-"));
  const git = (...args: string[]) =>
    $`git -c user.name=Test -c user.email=test@example.com -c init.defaultBranch=main ${args}`
      .cwd(folder)
      .env({ ...process.env, ...noGitConfig })
      .text();
  const commit = async (name: string, content: string) => {
    await Bun.write(join(folder, name), content);
    await git("add", "-A");
    await git("commit", "-m", "Change a file");
    return (await git("log", "-1", "--format=%h")).trim();
  };
  const check = async () => {
    const run = Bun.spawn(
      [process.execPath, `${import.meta.dir}/check-private.ts`],
      {
        cwd: folder,
        env: {
          ...process.env,
          ...noGitConfig,
          PRIVATE_TERMS: "secret.example",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const text =
      (await new Response(run.stdout).text()) +
      (await new Response(run.stderr).text());
    return { code: await run.exited, text };
  };
  await git("init");
  return { folder, git, commit, check };
}

test("a term is found in every commit that added it, and never printed", async () => {
  const { folder, git, commit, check } = await makeRepository();
  try {
    await commit("notes with space.md", "first\n");
    expect((await check()).code).toBe(0);

    const added = await commit(
      "notes with space.md",
      "https://SECRET.example\n",
    );
    const removed = await commit("notes with space.md", "second\n");
    const named = await commit("secret.example.md", "");
    await git("rm", "secret.example.md");
    await git("commit", "-m", "Remove it");
    // What only a merge adds is in none of its parents.
    await git("checkout", "-b", "side", "HEAD~1");
    await commit("notes with space.md", "side\n");
    await git("checkout", "main");
    await commit("notes with space.md", "main\n");
    await $`git merge side`
      .cwd(folder)
      .env({ ...process.env, ...noGitConfig })
      .quiet()
      .nothrow();
    const merged = await commit("notes with space.md", "secret.example\n");
    await commit("notes with space.md", "clean\n");

    const { code, text } = await check();
    expect(code).toBe(1);
    expect(text).toContain(`commit ${added}: notes with space.md`);
    expect(text).toContain(`commit ${merged}: notes with space.md`);
    expect(text).toContain(`commit ${named}: a file with a private name`);
    expect(text).not.toContain(removed);
    expect(text.toLowerCase()).not.toContain("secret.example");
  } finally {
    await rm(folder, { recursive: true });
  }
});
