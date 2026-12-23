// What setup asks GitHub, Cloudflare and Tailscale, and what it says when they refuse.
import { $ } from "bun";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run as realRun, type Run } from "../run.ts";
import { Cloudflare } from "./cloudflare.ts";
import {
  allRights,
  emptyRepository,
  pretendCloudflare,
  pretendGithub,
  type PretendRecord,
  serveHosts,
} from "./fake-hosts.ts";
import {
  createRepo,
  isVisible,
  problemWithReadToken,
  problemWithWriteToken,
  readImagesToken,
  type Repo,
} from "./github.ts";
import { changeRepo, problemWithFiles, readRepo } from "./repo.ts";
import { signInToTailscale } from "./tailscale.ts";

const root = mkdtempSync(join(tmpdir(), "snakeden-hosts-test-"));
const bare = join(root, "git/someone/config.git");
const domain = "example.com";
const records: PretendRecord[] = [];
const world = serveHosts(
  pretendGithub({
    folder: join(root, "git"),
    tokens: {
      write: allRights,
      creator: { ...allRights, create: true },
      reader: { contents: "read" },
      weak: { contents: "write" },
      "no-workflows": { ...allRights, workflows: false },
      classic: { login: "Someone", scopes: "repo, read:packages" },
      other: { login: "Someone" },
    },
  }),
  pretendCloudflare({
    ...{ domain, records },
    tokens: { edit: "edit", read: "read", nothing: "nothing" },
  }),
);
afterAll(async () => {
  await world.stop();
  rmSync(root, { recursive: true });
});
beforeEach(async () => {
  rmSync(join(root, "git"), { recursive: true, force: true });
  await emptyRepository(bare);
  records.length = 0;
});

const { hosts } = world;
const repoWith = (token: string, name = "someone/config", run?: Run): Repo => ({
  ...{ name, token, hosts },
  ...(run && { run }),
});
const show = (path: string) => $`git -C ${bare} show main:${path}`.text();

test("a token for the den is told what it lacks", async () => {
  expect(await problemWithWriteToken(repoWith("write"))).toBeUndefined();
  expect(await problemWithWriteToken(repoWith("wrong"))).toContain(
    "doesn't accept this token",
  );
  expect(await problemWithWriteToken(repoWith("reader"))).toContain(
    "Contents (read and write), Pull requests (read and write), Commit statuses (read), Actions (read).",
  );
  expect(await problemWithWriteToken(repoWith("weak"))).not.toContain(
    "Contents",
  );
  expect(await problemWithWriteToken(repoWith("write", "a/b"))).toContain(
    "doesn't see a/b",
  );
});

test("a token for the machines may only read", async () => {
  expect(await problemWithReadToken(repoWith("reader"))).toBeUndefined();
  expect(await problemWithReadToken(repoWith("write"))).toContain(
    "can also change",
  );
  expect(await problemWithReadToken(repoWith("wrong"))).toContain(
    "doesn't accept this token",
  );
  expect(await problemWithReadToken(repoWith("other"))).toContain(
    "can't read someone/config",
  );
});

test("only a classic token with the right scope reads private images", async () => {
  const read = (token: string) => readImagesToken({ token, hosts });
  expect(await read("classic")).toEqual({ user: "Someone" });
  expect(await read("other")).toMatchObject({
    problem: expect.stringContaining("can't read packages"),
  });
});

test("a missing repository is created, or the person hears how to do it", async () => {
  const mine = repoWith("creator", "someone/new");
  expect(await isVisible(mine)).toBe(false);
  await createRepo(mine);
  expect(await isVisible(mine)).toBe(true);
  expect(existsSync(join(root, "git/someone/new.git"))).toBe(true);
  await expect(createRepo(repoWith("write", "someone/other"))).rejects.toThrow(
    "Create it yourself",
  );
});

const add = async () => ({ "a/x.yaml": "x: 1\n", "README.md": "ours\n" });

test("files arrive in one commit, also in a repository that is empty", async () => {
  expect((await readRepo(repoWith("write"))).size).toBe(0);
  expect(await changeRepo(repoWith("write"), add, "Add two")).toBe(true);
  expect(await show("a/x.yaml")).toBe("x: 1\n");
  const log = await $`git -C ${bare} log --format=%an,%s main`.text();
  expect(log).toBe("SnakeDen setup,Add two\n");
  const nothing = async () => ({});
  expect(await changeRepo(repoWith("write"), nothing, "Nothing")).toBe(false);
});

test("a push by somebody else at the same moment isn't lost, and the token is in no command", async () => {
  await changeRepo(repoWith("write"), add, "Start");
  const commands: string[] = [];
  let pushes = 0;
  const run: Run = async (command, options) => {
    commands.push(command.join(" "));
    if (command.includes("push") && ++pushes < 3) {
      const other = async () => ({ [`other-${pushes}`]: "theirs" });
      await changeRepo(repoWith("write"), other, "Theirs");
    }
    return realRun(command, options);
  };
  const seen: number[] = [];
  const mine = async (files: ReadonlyMap<string, string>) => {
    seen.push(files.size);
    return { mine: "ours" };
  };
  await changeRepo(repoWith("write", undefined, run), mine, "Mine");
  expect(seen).toEqual([2, 3, 4]);
  expect(await show("other-2")).toBe("theirs");
  const login = Buffer.from("x-access-token:write").toString("base64");
  expect(commands.join("\n")).not.toContain(login);
  expect(commands.join("\n")).not.toContain("x-access-token");
  const left = readdirSync(tmpdir()).filter((name) =>
    name.startsWith("snakeden-repo-"),
  );
  expect(left).toEqual([]);
});

test("GitHub's refusal of a workflow is explained", async () => {
  const workflow = async () => ({
    ".github/workflows/checks.yaml": "on: {}\n",
  });
  await expect(
    changeRepo(repoWith("no-workflows"), workflow, "Add"),
  ).rejects.toThrow("lacks the permission Workflows");
});

test("another branch than main, and a repository for something else", async () => {
  await changeRepo(repoWith("write"), add, "Start");
  await $`git -C ${bare} branch -m main master`.quiet();
  await expect(readRepo(repoWith("write"))).rejects.toThrow(
    "has no branch called main",
  );
  const problem = (...paths: string[]) =>
    problemWithFiles("a/b", new Map(paths.map((path) => [path, ""])));
  expect(problem("README.md", ".gitignore", "LICENSE")).toBeUndefined();
  expect(problem("home/machine.toml", "notes/a.md")).toBeUndefined();
  expect(problem("README.md", "src/main.ts")).toContain("src/main.ts");
});

const cloudflare = (token: string) =>
  new Cloudflare(token, world.cloudflareApi);

test("a Cloudflare token that can only read is noticed, and nothing is changed", async () => {
  expect(await cloudflare("edit").problemWith(domain)).toBeUndefined();
  expect(
    await cloudflare("edit").problemWith("home.example.com"),
  ).toBeUndefined();
  expect(records).toEqual([]);
  for (const token of ["read", "nothing"]) {
    expect(await cloudflare(token).problemWith(domain)).toContain(
      "can't change the DNS records of example.com",
    );
  }
  expect(await cloudflare("wrong").problemWith(domain)).toContain(
    "doesn't accept the token",
  );
  expect(await cloudflare("edit").problemWith("example.org")).toContain(
    "doesn't see the domain example.org",
  );
});

test("one name leads to the machine, and the others stay", async () => {
  const other = { id: "1", name: "www.example.com", type: "A", content: "x" };
  const name = "den.example.com";
  records.push(
    other,
    { id: "2", name, type: "CNAME", content: "old.example.com" },
    { id: "3", name, type: "AAAA", content: "2001:db8::1" },
    { id: "4", name, type: "TXT", content: "mine" },
  );
  await cloudflare("edit").point(name, "100.64.0.7");
  expect(records.map(({ id, type }) => `${id} ${type}`)).toEqual([
    ...["1 A", "2 A", "4 TXT"],
  ]);
  expect(records[1]).toMatchObject({ content: "100.64.0.7", proxied: false });
  await cloudflare("edit").point("new.example.com", "100.64.0.7");
  expect(records).toHaveLength(4);
});

test("Tailscale's link is shown, and a machine that is signed in goes on", async () => {
  let isIn = false;
  const lines: string[] = [];
  const run: Run = async (command, options) => {
    if (command[1] === "up") {
      options?.onLine?.("To authenticate, visit:");
      options?.onLine?.("\thttps://login.tailscale.com/a/abc");
      isIn = true;
    }
    const Self = { TailscaleIPs: ["fd7a::7", "100.64.0.7"], KeyExpiry: "2027" };
    const status = isIn
      ? { BackendState: "Running", Self }
      : { BackendState: "NeedsLogin" };
    return { code: 0, out: JSON.stringify(status), error: "" };
  };
  const found = { address: "100.64.0.7", keyExpiry: "2027" };
  expect(await signInToTailscale(run, (line) => lines.push(line))).toEqual(
    found,
  );
  expect(lines.join()).toContain("https://login.tailscale.com/a/abc");
  lines.length = 0;
  expect(await signInToTailscale(run, (line) => lines.push(line))).toEqual(
    found,
  );
  expect(lines).toEqual([]);
});
