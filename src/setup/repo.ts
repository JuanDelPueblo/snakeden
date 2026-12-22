import { chmod, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Problem } from "../core/drivers.ts";
import { hideInLog, hideSecrets } from "../core/log.ts";
import { secretFiles } from "./layout.ts";
import { readSecrets } from "./secrets.ts";
import type { Answers, Host, Setup, Step } from "./types.ts";

export const githubApi = "https://api.github.com";

export type RepoPlace = {
  /** What Git gets. Never has a token in it. */
  url: string;
  /** "owner/name" when it's on GitHub. */
  github?: string;
  /** With the port, for example "git.example.com:3000" */
  domain: string;
  https: boolean;
  /** For example "owner/name" */
  path: string;
};

/** `repo` is "owner/name" on GitHub or a full address. */
export function repoPlace(repo: string): RepoPlace {
  const full = /^https?:\/\//i.test(repo);
  const address = full ? repo : `https://github.com/${repo}`;
  if (!URL.canParse(address)) throw noRepo(repo);
  const { protocol, host, pathname } = new URL(address);
  const path = pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  if (!path) throw noRepo(repo);
  const github = /^(www\.)?github\.com$/.test(host) ? path : undefined;
  return {
    url: github
      ? `https://github.com/${path}.git`
      : `${protocol}//${host}${pathname.replace(/\/+$/, "")}`,
    ...(github && { github }),
    domain: github ? "github.com" : host,
    https: protocol === "https:",
    path,
  };
}

const noRepo = (repo: string) =>
  new Problem(
    `${repo} isn't a repository. Write SNAKEDEN_REPO like owner/name, or like https://git.example.com/owner/name.`,
  );

/** The header that lets Git and `fetch` in. */
export function repoLogin(token: string): string {
  const login = Buffer.from(`x-access-token:${token}`).toString("base64");
  hideInLog([token, login]);
  return `Basic ${login}`;
}

type Repo = { place: RepoPlace; token: string; host: Host };

/**
 * Runs Git with the token. The token is in the environment, which only root can see, and in no file.
 * `folder` is where Git works.
 */
function git(
  { place, token, host }: Repo,
  folder: string,
  command: string[],
  options: { input?: string; environment?: Record<string, string> } = {},
) {
  const settings = {
    [`http.${new URL(place.url).origin}/.extraHeader`]: `Authorization: ${repoLogin(token)}`,
    "init.defaultBranch": "main",
    // A person may have copied the folder with another owner.
    "safe.directory": "*",
    "core.hooksPath": "/dev/null",
  };
  const environment: Record<string, string> = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    // The messages of Git are read below.
    LC_ALL: "C",
    GIT_CONFIG_COUNT: `${Object.keys(settings).length}`,
    ...options.environment,
  };
  for (const [index, [key, value]] of Object.entries(settings).entries()) {
    environment[`GIT_CONFIG_KEY_${index}`] = key;
    environment[`GIT_CONFIG_VALUE_${index}`] = value;
  }
  return host.run(["git", "-C", folder, ...command], {
    input: options.input,
    environment,
  });
}

/** What Git answered, or a Problem that says why it couldn't. */
async function must(
  repo: Repo,
  folder: string,
  command: string[],
  options?: Parameters<typeof git>[3],
): Promise<string> {
  const { code, out, error } = await git(repo, folder, command, options);
  if (code !== 0) throw explain(repo.place, error);
  // The start can matter: `git status` begins with a space.
  return out.trimEnd();
}

function explain(place: RepoPlace, error: string): Problem {
  const name = place.github ?? place.url;
  if (/Authentication failed|could not read (Username|Password)/i.test(error)) {
    return new Problem(
      `The config repo ${name} doesn't accept the token. Check SNAKEDEN_REPO_TOKEN.`,
    );
  }
  if (/returned error: 403|permission.* denied/i.test(error)) {
    return new Problem(
      `The token may not change the config repo ${name}. Give it the right to read and write the contents.`,
    );
  }
  if (/repository .* not found/i.test(error)) {
    return new Problem(
      `There is no repository at ${name}, or the token can't see it. Check SNAKEDEN_REPO and SNAKEDEN_REPO_TOKEN.`,
    );
  }
  if (/protected branch|GH006|GH013|rule violations/i.test(error)) {
    return new Problem(
      `The rules of the config repo ${name} don't let setup add files. Allow the owner of the token to push to its default branch.`,
    );
  }
  if (
    /Could not resolve|Failed to connect|Couldn't connect|timed out|Could not connect|Stopped, because/i.test(
      error,
    )
  ) {
    return new Problem(
      `This machine doesn't reach ${place.domain}, where the config repo is. Check its network and try again.`,
    );
  }
  return new Problem(
    `Git can't use the config repo ${name}: ${hideSecrets(error.trim()).slice(-500)}`,
  );
}

/** The default branch of the remote. Without a commit, the repository is empty. */
export type Remote = { branch: string; commit?: string };

export async function askRemote(repo: Repo): Promise<Remote> {
  const out = await must(repo, "/", [
    ...["ls-remote", "--symref", repo.place.url],
    ...["HEAD", "refs/heads/*"],
  ]);
  const commit = /^(\w+)\tHEAD$/m.exec(out)?.[1];
  if (!commit && out !== "") {
    throw new Problem(
      `The default branch of the config repo ${repo.place.path} doesn't exist. Choose another one in its settings.`,
    );
  }
  const branch = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(out)?.[1];
  return { branch: branch ?? "main", commit };
}

/** Asks GitHub's API. Never rejects because of the status. */
export async function askGithub(
  token: string,
  api: string,
  path: string,
  body?: object,
): Promise<{ status: number; body: Record<string, unknown> }> {
  hideInLog([token]);
  try {
    const response = await fetch(`${api}${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const answer = await response.json().catch(() => ({}));
    return {
      status: response.status,
      body: (answer ?? {}) as Record<string, unknown>,
    };
  } catch (cause) {
    throw new Problem(
      "This machine doesn't reach GitHub. Check its network and try again.",
      502,
      { cause },
    );
  }
}

/** Nothing when the repository isn't on GitHub yet. */
async function findRemote(
  repo: Repo,
  api: string,
): Promise<Remote | undefined> {
  const { place, token } = repo;
  try {
    return await askRemote(repo);
  } catch (problem) {
    if (!place.github) throw problem;
    const { status } = await askGithub(token, api, `/repos/${place.github}`);
    if (status === 404) return undefined;
    throw problem;
  }
}

async function createOnGithub(repo: Repo, api: string): Promise<Remote> {
  const github = repo.place.github!;
  const [owner, name] = github.split("/");
  const user = await askGithub(repo.token, api, "/user");
  const own = `${user.body.login}`.toLowerCase() === owner!.toLowerCase();
  const { status } = await askGithub(
    repo.token,
    api,
    own ? "/user/repos" : `/orgs/${owner}/repos`,
    { name, private: true },
  );
  if (status === 422) {
    throw new Problem(
      `The token can't see ${github}, but GitHub has it already. Give the token access to it.`,
    );
  }
  if (status !== 201) {
    throw new Problem(
      `The token may not create ${github}. Create it on GitHub, empty and private, give the token access to it, and run setup again.`,
    );
  }
  // GitHub needs a moment until Git finds a new repository.
  for (let attempt = 0; ; attempt++) {
    try {
      return await askRemote(repo);
    } catch (problem) {
      if (attempt === 5) throw problem;
      await Bun.sleep(1000);
    }
  }
}

const cloneOf = (folder: string) => join(folder, "repo");

/** Whether the copy is there. Rejects when something else is in its place. */
async function hasClone(repo: Repo, folder: string): Promise<boolean> {
  const clone = cloneOf(folder);
  if (await Bun.file(join(clone, ".git/HEAD")).exists()) {
    const url = await must(repo, clone, ["config", "remote.origin.url"]);
    if (sameRepo(repoPlace(url), repo.place)) return true;
    throw new Problem(
      `${clone} is a copy of ${url} and not of ${repo.place.url}. Move the folder away and run setup again.`,
    );
  }
  const files = await Array.fromAsync(
    new Bun.Glob("*").scan({ cwd: clone, dot: true, onlyFiles: false }),
  ).catch(() => []);
  if (files.length === 0) return false;
  throw new Problem(
    `${clone} isn't a copy of the config repo. Move the folder away and run setup again.`,
  );
}

const sameRepo = (a: RepoPlace, b: RepoPlace) =>
  `${a.domain}/${a.path}`.toLowerCase() ===
  `${b.domain}/${b.path}`.toLowerCase();

/** An interrupted run made the copy, but didn't come to putting the files into it. */
async function neverUsed(repo: Repo, clone: string): Promise<boolean> {
  if (await Bun.file(join(clone, ".git/index")).exists()) return false;
  const head = await git(repo, clone, ["rev-parse", "--verify", "HEAD"]);
  return head.code === 0;
}

async function knows(repo: Repo, clone: string, commit: string) {
  const { code } = await git(repo, clone, [
    ...["cat-file", "-e", `${commit}^{commit}`],
  ]);
  return code === 0;
}

/**
 * Setup itself never changes the copy except to bring it to `target`. So everything else in it is
 * from a person, and must not get lost.
 */
async function refuseLocalChanges(
  repo: Repo,
  clone: string,
  target: string | undefined,
): Promise<void> {
  const status = await must(repo, clone, [
    ...["status", "--porcelain", "-z", "--untracked-files=all", "--no-renames"],
  ]);
  const changed: string[] = [];
  for (const path of status.split("\0").map((entry) => entry.slice(3))) {
    if (!path) continue;
    // An interrupted run left a file of the new version.
    const here = await git(repo, clone, ["hash-object", "--", path]);
    const there = await git(repo, clone, [
      ...["rev-parse", "--verify", "--quiet", `${target ?? "HEAD"}:${path}`],
    ]);
    const missing = here.code !== 0 && there.code !== 0;
    if (!missing && here.out !== there.out) changed.push(path);
  }
  if (changed.length > 0) {
    throw new Problem(
      `Someone changed ${changed.slice(0, 5).join(", ")} in ${clone}. Commit and push that, or undo it, and run setup again.`,
    );
  }
  const head = await git(repo, clone, ["rev-parse", "--verify", "HEAD"]);
  if (head.code !== 0 || head.out.trim() === target) return;
  const branches = await must(repo, clone, [
    ...["for-each-ref", "--contains", "HEAD", "refs/remotes/origin"],
  ]);
  if (branches === "") {
    throw new Problem(
      `${clone} has commits that the config repo doesn't have. Push them, or move the folder away, and run setup again.`,
    );
  }
}

/** Brings the copy to the newest state, and makes it when it's missing. */
async function sync(repo: Repo, folder: string, remote: Remote) {
  const clone = cloneOf(folder);
  if (!(await hasClone(repo, folder))) {
    const unfinished = `${clone}.new`;
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await rm(unfinished, { recursive: true, force: true });
    await mkdir(unfinished, { mode: 0o700 });
    await must(repo, folder, [
      ...["clone", "--quiet", "--no-checkout", repo.place.url, unfinished],
    ]);
    await rename(unfinished, clone);
  }
  await chmod(clone, 0o700);
  // Left behind when a run was cut off. Git would refuse everything because of it.
  await rm(join(clone, ".git/index.lock"), { force: true });
  await must(repo, clone, ["fetch", "--quiet", "--prune", "origin"]);
  if (!remote.commit) return;
  const target = await must(repo, clone, [
    ...["rev-parse", `refs/remotes/origin/${remote.branch}`],
  ]);
  const head = await git(repo, clone, ["rev-parse", "--verify", "HEAD"]);
  const isNew = await neverUsed(repo, clone);
  if (!isNew) await refuseLocalChanges(repo, clone, target);
  const branch = await git(repo, clone, ["symbolic-ref", "--short", "HEAD"]);
  if (
    isNew ||
    head.out.trim() !== target ||
    branch.out.trim() !== remote.branch
  ) {
    await must(repo, clone, [
      ...["checkout", "--quiet", "--force"],
      ...["-B", remote.branch, `refs/remotes/origin/${remote.branch}`],
    ]);
  }
}

/** The paths of all files in a commit. */
async function filesIn(repo: Repo, clone: string, commit: string) {
  const out = await must(repo, clone, [
    ...["ls-tree", "-r", "-z", "--name-only", commit],
  ]);
  return new Set(out.split("\0"));
}

/** The files on the remote, without a change in `folder`. */
async function filesOnRemote(repo: Repo, folder: string, commit: string) {
  const clone = cloneOf(folder);
  if ((await hasClone(repo, folder)) && (await knows(repo, clone, commit))) {
    return filesIn(repo, clone, commit);
  }
  const temporary = await mkdtemp(join(tmpdir(), "snakeden-repo-"));
  try {
    await must(repo, temporary, [
      ...["clone", "--quiet", "--depth=1", "--no-checkout"],
      ...[repo.place.url, "."],
    ]);
    return await filesIn(repo, temporary, "HEAD");
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

/** Whether the files arrived. If not, somebody else pushed at the same time. */
async function push(
  repo: Repo,
  folder: string,
  { branch, commit }: Remote,
  files: [path: string, text: string][],
  message: string,
): Promise<boolean> {
  const clone = cloneOf(folder);
  // The commit is made next to the files in the copy, so that an interruption leaves them as they were.
  const temporary = await mkdtemp(join(tmpdir(), "snakeden-index-"));
  const environment = { GIT_INDEX_FILE: join(temporary, "index") };
  const person = { name: "SnakeDen setup", email: "setup@snakeden.invalid" };
  try {
    if (commit) await must(repo, clone, ["read-tree", commit], { environment });
    for (const [path, text] of files) {
      const id = await must(repo, clone, ["hash-object", "-w", "--stdin"], {
        input: text,
      });
      await must(
        repo,
        clone,
        ["update-index", "--add", "--cacheinfo", `100644,${id},${path}`],
        { environment },
      );
    }
    const tree = await must(repo, clone, ["write-tree"], { environment });
    const made = await must(
      repo,
      clone,
      ["commit-tree", tree, ...(commit ? ["-p", commit] : []), "-m", message],
      {
        environment: {
          GIT_AUTHOR_NAME: person.name,
          GIT_AUTHOR_EMAIL: person.email,
          GIT_COMMITTER_NAME: person.name,
          GIT_COMMITTER_EMAIL: person.email,
        },
      },
    );
    const { code, error } = await git(repo, clone, [
      ...["push", "--quiet", "origin", `${made}:refs/heads/${branch}`],
    ]);
    if (code === 0) return true;
    if (/\[rejected\]|cannot lock ref|reference already exists/.test(error)) {
      return false;
    }
    throw explain(repo.place, error);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

/**
 * Makes sure that the copy in `<folder>/repo` is up to date and has these files (path → text). A file
 * that is there already wins.
 */
export function repoStep(
  { answers, folder, host }: Setup<Answers>,
  files: () => Promise<Record<string, string>>,
  message: string,
  api = githubApi,
): Step {
  const place = repoPlace(answers.repo);
  const repo: Repo = { place, token: answers.repoToken, host };
  const clone = cloneOf(folder);

  async function missing(remote: Remote | undefined) {
    const there = remote?.commit
      ? await filesOnRemote(repo, folder, remote.commit)
      : new Set<string>();
    return Object.entries(await files()).filter(([path]) => !there.has(path));
  }

  return {
    id: "repo",
    title: "Get the config repo",
    async needed() {
      const remote = await findRemote(repo, api);
      const sentences: string[] = [];
      if (!remote) {
        sentences.push(`Create the private repository ${place.path} on GitHub`);
      }
      if (await hasClone(repo, folder)) {
        const target = remote?.commit;
        const known = target && (await knows(repo, clone, target));
        const isNew = await neverUsed(repo, clone);
        if (!isNew) {
          await refuseLocalChanges(repo, clone, known ? target : undefined);
        }
        const head = await git(repo, clone, ["rev-parse", "--verify", "HEAD"]);
        if (isNew || (target && head.out.trim() !== target)) {
          sentences.push("Get the newest version of the config repo");
        }
      } else {
        sentences.push(`Copy the config repo ${place.path} to ${clone}`);
      }
      for (const [path] of await missing(remote)) {
        sentences.push(`Add ${path} to the config repo`);
      }
      return sentences;
    },
    async apply() {
      let remote =
        (await findRemote(repo, api)) ?? (await createOnGithub(repo, api));
      for (let attempt = 0; attempt < 5; attempt++) {
        await sync(repo, folder, remote);
        const add = await missing(remote);
        if (add.length === 0) return;
        const arrived = await push(repo, folder, remote, add, message);
        remote = await askRemote(repo);
        if (arrived) return sync(repo, folder, remote);
      }
      throw new Problem(
        `Somebody else changes the config repo ${place.path} all the time. Run setup again later.`,
      );
    },
  };
}

type Clone = { folder: string; host: Host };

/** Brings the copy to the newest state. The rest comes from the copy and from the saved token. */
export async function pullRepo({ folder, host }: Clone): Promise<void> {
  const { REPO_TOKEN } = await readSecrets(folder, secretFiles.repo);
  const url = await host.run([
    ...["git", "-C", cloneOf(folder)],
    ...["-c", "safe.directory=*", "config", "remote.origin.url"],
  ]);
  if (url.code !== 0 || !REPO_TOKEN) {
    throw new Problem(
      `The copy of the config repo in ${folder} or its token is missing. Run setup first.`,
    );
  }
  const place = repoPlace(url.out.trim());
  const repo: Repo = { place, token: REPO_TOKEN, host };
  await sync(repo, folder, await askRemote(repo));
}

/** From the copy. Undefined when the file or the whole copy is missing. */
export async function readRepoFile(
  { folder }: { folder: string },
  path: string,
): Promise<string | undefined> {
  try {
    return await readFile(join(cloneOf(folder), path), "utf8");
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as { code: string }).code)) {
      return undefined;
    }
    throw error;
  }
}

/** The branch that the copy follows. */
export async function repoBranch({ folder, host }: Clone): Promise<string> {
  const { code, out } = await host.run([
    ...["git", "-C", cloneOf(folder)],
    ...["-c", "safe.directory=*", "symbolic-ref", "--short", "HEAD"],
  ]);
  if (code !== 0) {
    throw new Problem(
      `The copy of the config repo in ${folder} is missing. Run setup first.`,
    );
  }
  return out.trim();
}
