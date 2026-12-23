import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run as runProgram, type Run } from "../run.ts";
import { AgentProblem } from "../system.ts";
import type { Step } from "./steps.ts";

export const githubApi = "https://api.github.com";

export type RepoPlace = {
  /** What Git gets. Never has a token in it. */
  url: string;
  /** "owner/name" when it's on GitHub. */
  github?: string;
  /** With the port, for example "git.example.com:3000" */
  domain: string;
  /** For example "owner/name" */
  path: string;
};

/** `repo` is "owner/name" on GitHub or a full address. */
export function repoPlace(repo: string): RepoPlace {
  const full = /^https?:\/\//i.test(repo);
  const address = full ? repo : `https://github.com/${repo}`;
  const { protocol, host = "", pathname = "" } = URL.parse(address) ?? {};
  const path = pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  if (!path) {
    throw new AgentProblem(
      `${repo} isn't a repository. Write it like owner/name, or like https://git.example.com/owner/name.`,
    );
  }
  return /^(www\.)?github\.com$/.test(host)
    ? {
        url: `https://github.com/${path}.git`,
        github: path,
        domain: "github.com",
        path,
      }
    : {
        url: `${protocol}//${host}${pathname.replace(/\/+$/, "")}`,
        domain: host,
        path,
      };
}

/** The header that lets Git and `fetch` in. */
export const repoLogin = (token: string) =>
  `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;

export type Repo = { place: RepoPlace; token: string; run?: Run };

/**
 * Runs Git with the token. The token is in the environment, which only root can see, and in no file.
 * `folder` is where Git works. Gives back what Git answered, or throws a problem that says why it couldn't.
 */
async function git(
  { place, token, run = runProgram }: Repo,
  folder: string,
  command: string[],
): Promise<string> {
  const settings = {
    [`http.${new URL(place.url).origin}/.extraHeader`]: `Authorization: ${repoLogin(token)}`,
    "init.defaultBranch": "main",
    "user.name": "SnakeDen setup",
    "user.email": "setup@snakeden.invalid",
    "core.hooksPath": "/dev/null",
  };
  const environment: Record<string, string> = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: `${Object.keys(settings).length}`,
  };
  for (const [index, [key, value]] of Object.entries(settings).entries()) {
    environment[`GIT_CONFIG_KEY_${index}`] = key;
    environment[`GIT_CONFIG_VALUE_${index}`] = value;
  }
  const { code, out, error } = await run(["git", "-C", folder, ...command], {
    environment,
    timeoutMs: 10 * 60_000,
  });
  if (code !== 0) throw explain(place, error);
  return out;
}

/** Somebody else pushed at the same time. */
class Overtaken extends Error {}

function explain(place: RepoPlace, error: string): Error {
  const name = place.github ?? place.url;
  if (/\[rejected\]|cannot lock ref|reference already exists/.test(error)) {
    return new Overtaken();
  }
  if (/Authentication failed|could not read (Username|Password)/i.test(error)) {
    return new AgentProblem(
      `The config repo ${name} doesn't accept the token. Check the token.`,
    );
  }
  if (/returned error: 403|permission.* denied/i.test(error)) {
    return new AgentProblem(
      `The token may not change the config repo ${name}. Give it the right to read and write the contents.`,
    );
  }
  if (/repository .* not found/i.test(error)) {
    return new AgentProblem(
      `There is no repository at ${name}, or the token can't see it. Check both.`,
    );
  }
  if (/protected branch|GH006|GH013|rule violations/i.test(error)) {
    return new AgentProblem(
      `The rules of the config repo ${name} don't let setup add files. Allow the owner of the token to push to its default branch.`,
    );
  }
  if (
    /Could not resolve|Failed to connect|Couldn't connect|timed out|Could not connect/i.test(
      error,
    )
  ) {
    return new AgentProblem(
      `This machine can't reach ${place.domain}, where the config repo is. Check its network and try again.`,
    );
  }
  return new AgentProblem(
    `Git can't use the config repo ${name}: ${error.trim().slice(-500)}`,
  );
}

/** The default branch. Without a commit, the repository is empty. */
type Remote = { branch: string; commit?: string };

export async function askRemote(repo: Repo): Promise<Remote> {
  const out = await git(repo, "/", [
    ...["ls-remote", "--symref", repo.place.url],
    ...["HEAD", "refs/heads/*"],
  ]);
  const commit = /^(\w+)\tHEAD$/m.exec(out)?.[1];
  if (!commit && out !== "") {
    throw new AgentProblem(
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
    return { status: response.status, body: Object(answer) };
  } catch {
    throw new AgentProblem(
      "This machine can't reach GitHub. Check its network and try again.",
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
    throw new AgentProblem(
      `The token can't see ${github}, but GitHub has it already. Give the token access to it.`,
    );
  }
  if (status !== 201) {
    throw new AgentProblem(
      `The token may not create ${github}. Create it on GitHub, empty and private, and give the token access to it.`,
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

/** Calls `work` with a folder that has the newest commit, but none of its files. */
async function withClone<T>(
  repo: Repo,
  work: (clone: string, there: Set<string>) => Promise<T>,
): Promise<T> {
  const clone = await mkdtemp(join(tmpdir(), "snakeden-repo-"));
  try {
    await git(repo, clone, [
      ...["clone", "--quiet", "--depth=1", "--no-checkout"],
      ...[repo.place.url, "."],
    ]);
    const { commit } = await askRemote(repo);
    const out = commit
      ? await git(repo, clone, ["ls-tree", "-r", "-z", "--name-only", "HEAD"])
      : "";
    if (commit) await git(repo, clone, ["reset", "--quiet"]);
    return await work(clone, new Set(out.split("\0").filter(Boolean)));
  } finally {
    await rm(clone, { recursive: true, force: true });
  }
}

/**
 * Makes sure that the config repo exists and has these files (path → text). A file that is there already
 * wins. `files` gets the paths of all files that are there.
 */
export function repoStep(
  repo: Repo,
  files: (there: Set<string>) => Record<string, string>,
  message: string,
  api = githubApi,
): Step {
  const { path } = repo.place;
  const missing = (there: Set<string>) =>
    Object.entries(files(there)).filter(([name]) => !there.has(name));
  return {
    title: "Fill the config repo",
    async needed() {
      const remote = await findRemote(repo, api);
      const there = remote?.commit
        ? await withClone(repo, async (_, there) => there)
        : new Set<string>();
      return [
        ...(remote ? [] : [`Create the private repository ${path} on GitHub`]),
        ...missing(there).map(([name]) => `Add ${name}`),
      ];
    },
    async apply() {
      const { branch } =
        (await findRemote(repo, api)) ?? (await createOnGithub(repo, api));
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          await withClone(repo, async (clone, there) => {
            const add = missing(there);
            if (add.length === 0) return;
            for (const [name, text] of add) {
              await mkdir(dirname(join(clone, name)), { recursive: true });
              await Bun.write(join(clone, name), text);
            }
            const names = add.map(([name]) => name);
            await git(repo, clone, ["add", "--force", "--", ...names]);
            await git(repo, clone, ["commit", "--quiet", "-m", message]);
            await git(repo, clone, [
              ...["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`],
            ]);
          });
          return;
        } catch (error) {
          if (!(error instanceof Overtaken)) throw error;
        }
      }
      throw new AgentProblem(
        `The config repo ${path} keeps changing. Try again later.`,
      );
    },
  };
}
