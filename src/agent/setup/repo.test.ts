import { $ } from "bun";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { exists, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run as realRun, type Run } from "../run.ts";
import { emptyRepository, gitHost } from "./fake-hosts.ts";
import { repoPlace, repoStep } from "./repo.ts";

const root = mkdtempSync(join(tmpdir(), "snakeden-repo-test-"));
const bare = join(root, "git/home/config.git");
const other = join(root, "other");
const token = "secret-token-of-the-repo";
const server = gitHost({ folder: join(root, "git"), token });
const url = `http://127.0.0.1:${server.port}/home/config`;
afterAll(() => {
  server.stop();
  rmSync(root, { recursive: true });
});

const commands: string[] = [];
/** Runs before each command. */
let before: (command: string[]) => Promise<void>;
let extra: Record<string, string>;
const run: Run = async (command, options) => {
  commands.push(command.join(" "));
  await before(command);
  const environment = { ...options?.environment, ...extra };
  return realRun(command, { ...options, environment });
};
const repoAt = (repo: string, own = token) => ({
  place: repoPlace(repo),
  token: own,
  run,
});
const files = () => ({ "README.md": "ours\n", "a/x.yaml": "x: 1\n" });
const step = repoStep(repoAt(url), files, "Set up the test");
const git = (...args: string[]) =>
  $`git -c user.name=Test -c user.email=test@example.com ${args}`
    .cwd(other)
    .quiet();
/** Somebody else changes the repository. */
async function change(path: string, text: string) {
  if (!(await exists(other))) await $`git clone -q ${bare} ${other}`.quiet();
  await git("pull", "-q", "origin", "main").nothrow();
  await Bun.write(join(other, path), text);
  await git("add", "-A");
  await git("commit", "-m", "Change a file");
  await git("push", "-q", "origin", "HEAD:main");
}
const read = (path: string) => $`git -C ${bare} show main:${path}`.text();

beforeEach(async () => {
  for (const path of [bare, other]) {
    await rm(path, { recursive: true, force: true });
  }
  await emptyRepository(bare);
  commands.length = 0;
  before = async () => {};
  extra = {};
});

test("a repository is a short name on GitHub or a full address", () => {
  const github = {
    url: "https://github.com/someone/config.git",
    github: "someone/config",
    domain: "github.com",
    path: "someone/config",
  };
  expect(repoPlace("someone/config")).toEqual(github);
  expect(repoPlace("https://github.com/someone/config.git")).toEqual(github);
  expect(repoPlace("http://git.example.com:3000/a/b/config/")).toEqual({
    url: "http://git.example.com:3000/a/b/config",
    domain: "git.example.com:3000",
    path: "a/b/config",
  });
  expect(() => repoPlace("https://github.com/")).toThrow("isn't a repository");
});

test("an empty repository gets the files, and then nothing is left to do", async () => {
  expect(await step.needed()).toEqual(["Add README.md", "Add a/x.yaml"]);
  await step.apply();
  expect(await step.needed()).toEqual([]);
  expect(await read("a/x.yaml")).toBe("x: 1\n");
  const log = await $`git -C ${bare} log --format=%an,%ae,%s main`.text();
  expect(log).toBe("SnakeDen setup,setup@snakeden.invalid,Set up the test\n");
});

test("a file that is there wins, and the rest of the repository stays", async () => {
  await change("README.md", "theirs\n");
  await change("b/y.yaml", "y: 1\n");
  expect(await step.needed()).toEqual(["Add a/x.yaml"]);
  await step.apply();
  expect(await read("README.md")).toBe("theirs\n");
  expect(await read("b/y.yaml")).toBe("y: 1\n");
  expect(await read("a/x.yaml")).toBe("x: 1\n");
});

test("the token is in no command, and nothing stays behind", async () => {
  const count = () =>
    readdirSync(tmpdir()).filter((name) => /^snakeden-repo-\w{6}$/.test(name));
  const earlier = count();
  await step.apply();
  const login = Buffer.from(`x-access-token:${token}`).toString("base64");
  for (const secret of [token, login]) {
    expect(commands.join("\n")).not.toContain(secret);
  }
  expect(count()).toEqual(earlier);
});

test("a push by somebody else at the same moment isn't lost", async () => {
  await change("one", "1");
  let pushes = 0;
  before = async (command) => {
    if (!command.includes("push")) return;
    pushes++;
    if (pushes < 3) await change(`other-${pushes}`, "x");
  };
  await step.apply();
  expect(pushes).toBe(3);
  expect(await step.needed()).toEqual([]);
  expect(await read("other-2")).toBe("x");
});

test("a wrong token, a wrong name and no connection have different texts", async () => {
  const problem = (repo: string, own?: string) =>
    repoStep(repoAt(repo, own), files, "x")
      .needed()
      .then(
        () => "nothing",
        (error: Error) => error.message,
      );
  expect(await problem(url, "a-very-wrong-token")).toBe(
    `The config repo ${url} doesn't accept the token. Check the token.`,
  );
  expect(await problem(`${url}x`)).toStartWith(
    `There is no repository at ${url}x, or the token can't see it.`,
  );
  expect(await problem("http://127.0.0.1:9/a/b")).toStartWith(
    "This machine can't reach 127.0.0.1:9,",
  );
});

test("a repository that isn't on GitHub yet is created as a private one", async () => {
  await rm(bare, { recursive: true });
  const asked: string[] = [];
  let mayCreate = true;
  const api = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      asked.push(`${request.method} ${pathname}`);
      if (request.headers.get("authorization") !== `Bearer ${token}`)
        return Response.json({}, { status: 401 });
      if (pathname === "/user") return Response.json({ login: "Someone" });
      if (request.method === "POST") {
        if (!mayCreate) return Response.json({}, { status: 403 });
        expect(await request.json()).toEqual({ name: "config", private: true });
        await emptyRepository(bare);
        return Response.json({}, { status: 201 });
      }
      return Response.json({}, { status: 404 });
    },
  });
  // Git goes to the pretend host instead of GitHub.
  const config = join(root, "gitconfig");
  const login = Buffer.from(`x:${token}`).toString("base64");
  await Bun.write(
    config,
    ["someone", "team"]
      .map(
        (owner) =>
          `[url "${url}"]\ninsteadOf = https://github.com/${owner}/config.git\n`,
      )
      .join("") + `[http]\nextraHeader = Authorization: Basic ${login}\n`,
  );
  extra = { GIT_CONFIG_SYSTEM: config, GIT_CONFIG_NOSYSTEM: "0" };
  const stepFor = (repo: string) =>
    repoStep(repoAt(repo), files, "x", `http://127.0.0.1:${api.port}`);
  try {
    mayCreate = false;
    await expect(stepFor("team/config").apply()).rejects.toThrow(
      "Create it on GitHub, empty and private",
    );
    expect(asked).toContain("POST /orgs/team/repos");
    mayCreate = true;
    const mine = stepFor("someone/config");
    expect((await mine.needed())[0]).toBe(
      "Create the private repository someone/config on GitHub",
    );
    expect(await exists(bare)).toBe(false);
    await mine.apply();
    expect(asked).toContain("POST /user/repos");
    expect(await mine.needed()).toEqual([]);
  } finally {
    await api.stop(true);
  }
});
