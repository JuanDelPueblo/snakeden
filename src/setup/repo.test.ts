import { $ } from "bun";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { cp, exists, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyRepository, gitHost } from "../../scripts/setup-world.ts";
import { host as realHost } from "./host.ts";
import { joinSteps } from "./install.ts";
import { secretFiles } from "./layout.ts";
import {
  pullRepo,
  readRepoFile,
  repoBranch,
  repoPlace,
  repoStep,
} from "./repo.ts";
import { writeSecrets } from "./secrets.ts";
import type { Answers, Host, JoinAnswers, Setup } from "./types.ts";

const root = mkdtempSync(join(tmpdir(), "snakeden-repo-test-"));
const folder = join(root, "etc");
const clone = join(folder, "repo");
const bare = join(root, "git/home/config.git");
const other = join(root, "other");
const token = "secret-token-of-the-repo";
const server = gitHost({ port: 0, folder: join(root, "git"), token });
const url = `http://127.0.0.1:${server.port}/home/config`;
afterAll(() => {
  server.stop();
  rmSync(root, { recursive: true });
});

const commands: string[] = [];
/** Runs before each command. */
let before: (command: string[]) => Promise<void>;
let extra: Record<string, string>;
const host: Host = {
  async run(command, options) {
    commands.push(command.join(" "));
    await before(command);
    const environment = { ...options?.environment, ...extra };
    return realHost.run(command, { ...options, environment });
  },
};
const setupWith = (answers: Partial<Answers>) =>
  ({
    answers: { repo: url, repoToken: token, ...answers },
    folder,
    host,
  }) as Setup<Answers>;
const files = async () => ({ "README.md": "ours\n", "a/x.yaml": "x: 1\n" });
const step = repoStep(setupWith({}), files, "Set up the test");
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

beforeEach(async () => {
  for (const path of [folder, bare, other]) {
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
    https: true,
    path: "someone/config",
  };
  expect(repoPlace("someone/config")).toEqual(github);
  expect(repoPlace("https://github.com/someone/config.git")).toEqual(github);
  expect(repoPlace("http://git.example.com:3000/a/b/config/")).toEqual({
    url: "http://git.example.com:3000/a/b/config",
    domain: "git.example.com:3000",
    https: false,
    path: "a/b/config",
  });
});

test("an empty repository gets the files, and then nothing is left to do", async () => {
  expect(await step.needed()).toEqual([
    `Copy home/config to ${clone}`,
    "Add README.md",
    "Add a/x.yaml",
  ]);
  expect(await exists(folder)).toBe(false);

  await step.apply();
  expect(await step.needed()).toEqual([]);
  expect(await readRepoFile({ folder }, "a/x.yaml")).toBe("x: 1\n");
  expect(await readRepoFile({ folder }, "a/y.yaml")).toBeUndefined();
  expect(await repoBranch({ folder, host })).toBe("main");
  const log = await $`git -C ${bare} log --format=%an,%ae,%s main`.text();
  expect(log).toBe("SnakeDen setup,setup@snakeden.invalid,Set up the test\n");
  expect((await stat(clone)).mode & 0o777).toBe(0o700);
});

test("a file that is there wins, and the rest of the repository stays", async () => {
  await change("README.md", "theirs\n");
  expect(await step.needed()).toEqual([
    `Copy home/config to ${clone}`,
    "Add a/x.yaml",
  ]);
  await step.apply();
  expect(await readRepoFile({ folder }, "README.md")).toBe("theirs\n");

  await change("README.md", "newer\n");
  expect(await step.needed()).toEqual([
    "Get the newest version of the config repo",
  ]);
  expect(await readRepoFile({ folder }, "README.md")).toBe("theirs\n");
  await step.apply();
  expect(await readRepoFile({ folder }, "README.md")).toBe("newer\n");
});

test("the token is in no command and in no file", async () => {
  await step.apply();
  await step.needed();
  const login = Buffer.from(`x-access-token:${token}`).toString("base64");
  for (const secret of [token, login]) {
    expect(commands.join("\n")).not.toContain(secret);
    const { exitCode } = await $`grep -rq ${secret} ${folder}`.nothrow();
    expect(exitCode).toBe(1);
  }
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
  expect(await readRepoFile({ folder }, "other-2")).toBe("x");
});

test("changes in the copy are never thrown away", async () => {
  await step.apply();
  await Bun.write(join(clone, "README.md"), "mine\n");
  await change("README.md", "newer\n");
  const problem = `Someone changed README.md in ${clone}.`;
  await expect(step.needed()).rejects.toThrow(problem);
  await expect(step.apply()).rejects.toThrow(problem);
  expect(await readRepoFile({ folder }, "README.md")).toBe("mine\n");

  await $`git -C ${clone} -c user.name=T -c user.email=t@example.com commit -qam mine`;
  await expect(step.apply()).rejects.toThrow(
    "has commits that the config repo",
  );
  expect(await readRepoFile({ folder }, "README.md")).toBe("mine\n");
});

test("an interrupted run continues", async () => {
  await change("README.md", "old\n");
  // It stops right before the files are put into the new copy.
  before = async (command) => {
    if (command.includes("checkout")) throw new Error("Power cut");
  };
  await expect(step.apply()).rejects.toThrow("Power cut");
  before = async () => {};
  expect(await step.needed()).toContain(
    "Get the newest version of the config repo",
  );
  await step.apply();

  // It stops halfway through an update.
  await change("README.md", "new\n");
  await Bun.write(join(clone, "README.md"), "new\n");
  await Bun.write(join(clone, ".git/index.lock"), "");
  await step.apply();
  expect(await step.needed()).toEqual([]);
  expect(await readRepoFile({ folder }, "README.md")).toBe("new\n");
});

test("something else in the place of the copy stays", async () => {
  await Bun.write(join(clone, "notes.txt"), "mine");
  await expect(step.needed()).rejects.toThrow(
    "isn't a copy of the config repo",
  );
  await expect(step.apply()).rejects.toThrow("isn't a copy of the config repo");
  await rm(clone, { recursive: true });
  await step.apply();
  const moved = setupWith({ repo: `${url}-2` });
  await cp(bare, `${bare.slice(0, -4)}-2.git`, { recursive: true });
  await expect(repoStep(moved, files, "x").needed()).rejects.toThrow(
    `is a copy of ${url} and not of ${url}-2`,
  );
});

test("a wrong token, a wrong name and no connection have different texts", async () => {
  const problem = (answers: Partial<Answers>) =>
    repoStep(setupWith(answers), files, "x")
      .needed()
      .then(
        () => "nothing",
        (error: Error) => error.message,
      );
  expect(await problem({ repoToken: "a-very-wrong-token" })).toBe(
    `The config repo ${url} doesn't accept the token. Check SNAKEDEN_REPO_TOKEN.`,
  );
  expect(await problem({ repo: `${url}x` })).toStartWith(
    `There is no repository at ${url}x, or the token can't see it.`,
  );
  expect(await problem({ repo: "http://127.0.0.1:9/a/b" })).toStartWith(
    "This machine can't reach 127.0.0.1:9,",
  );
});

test("an update gets the newest state with the saved token", async () => {
  await expect(pullRepo({ folder, host })).rejects.toThrow("Run setup first");
  await step.apply();
  await writeSecrets(folder, secretFiles.repo, { REPO_TOKEN: token });
  await change("new", "1");
  await pullRepo({ folder, host });
  expect(await readRepoFile({ folder }, "new")).toBe("1");
});

test("a machine that joins can't have the name of the one with SnakeDen", async () => {
  await step.apply();
  await change("debian/komodo/compose.yaml", "services: { core: {} }");
  await change("debian/snakeden/compose.yaml", "services: { snakeden: {} }");
  const answers = { mode: "join" as const, machine: "Debian" };
  const [first] = joinSteps(setupWith(answers) as Setup<JoinAnswers>);
  await expect(first!.needed()).rejects.toThrow(
    "Set SNAKEDEN_MACHINE to another name",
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
    repoStep(setupWith({ repo }), files, "x", `http://127.0.0.1:${api.port}`);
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
