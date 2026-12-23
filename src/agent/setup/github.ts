import { run as runProgram, type Run } from "../run.ts";
import { AgentProblem } from "../system.ts";
import {
  askGithub as ask,
  findReadFault,
  findWriteFault,
  githubHosts,
  gitStatus,
  type Hosts,
  loginOf,
  type TokenFault,
  type TokenOfRepo,
  Unreachable,
  urlOf,
  writeRight,
} from "../../config/github-token.ts";

export { githubHosts, type Hosts, loginOf, urlOf };
export { hasEnded } from "../../config/github-token.ts";

/** The config repo, and a token for it. */
export type Repo = TokenOfRepo & { run?: Run };

/** The address that the den and all machines use. */
export const addressOf = (name: string) => `${githubHosts.git}/${name}.git`;

/** Asks GitHub's API. Never rejects because of the status. */
export const askGithub = (
  repo: Pick<Repo, "token" | "hosts">,
  path: string,
): ReturnType<typeof ask> => reach(() => ask(repo, path));

async function reach<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof Unreachable)) throw error;
    throw new AgentProblem(
      "This machine can't reach GitHub. Check its network and try again.",
    );
  }
}

const notAccepted =
  "GitHub doesn't accept this token. Copy it again, or create a new one.";
const editIt =
  "Edit the token at https://github.com/settings/personal-access-tokens, and paste it again here.";

/** False when a good token doesn't see the repo. */
export async function isVisible(repo: Repo): Promise<boolean> {
  const { status } = await askGithub(repo, `/repos/${repo.name}`);
  return status !== 404;
}

/** What is wrong with the token that the den uses, or nothing. */
export async function problemWithWriteToken(
  repo: Repo,
): Promise<string | undefined> {
  const { name } = repo;
  const fault = await reach(() => findWriteFault(repo));
  if (fault?.kind === "unseen") {
    return `This token doesn't see ${name}. Check the name, and whether the repository exists. If it does, choose it for the token under "Repository access".`;
  }
  return fault && wordsFor(fault, name);
}

/** What is wrong with the token that every machine gets, or nothing. */
export async function problemWithReadToken(
  repo: Repo,
): Promise<string | undefined> {
  const { name } = repo;
  const fault = await reach(() => findReadFault(repo));
  if (fault?.kind === "unseen") {
    return `This token can't read ${name}. Choose this repository for the token under "Repository access", with the permission Contents (read). ${editIt}`;
  }
  return fault && wordsFor(fault, name);
}

function wordsFor(
  fault: Exclude<TokenFault, { kind: "unseen" }>,
  name: string,
): string {
  switch (fault.kind) {
    case "refused":
    case "forbidden":
      return notAccepted;
    case "archived":
      return `${name} is archived. Unarchive it in its settings on GitHub, or use another repository.`;
    case "lacks":
      return `This token lacks a permission for ${name}: ${writeRight}. ${editIt}`;
    case "can-write":
      return `This token can also change ${name}. Every machine gets it, so it may only read. Create one with the permission Contents (read) and nothing else.`;
    case "status":
      return refused(fault.status);
  }
}

/** Who a token for private images belongs to, or what is wrong with it. */
export async function readImagesToken(
  repo: Pick<Repo, "token" | "hosts">,
): Promise<{ user: string } | { problem: string }> {
  const { status, body, headers } = await askGithub(repo, "/user");
  if (status === 401) return { problem: notAccepted };
  if (status !== 200 || typeof body.login !== "string") {
    return { problem: refused(status) };
  }
  const scopes = headers.get("x-oauth-scopes") ?? "";
  const all = scopes.split(",").map((one) => one.trim());
  if (!all.some((one) => /^(read|write):packages$/.test(one))) {
    return {
      problem:
        "This token can't read packages. Only a classic token can: create one at https://github.com/settings/tokens/new?scopes=read:packages",
    };
  }
  return { user: body.login };
}

/** Whether everybody can read the repo. */
export async function isPublic(repo: Repo): Promise<boolean> {
  return (await gitStatus({ ...repo, token: "" }, "upload-pack")) === 200;
}

const refused = (status: number) =>
  status === 0
    ? "This machine can't reach GitHub. Check its network and try again."
    : `GitHub answered with ${status}. Try again in a few minutes.`;

/** Runs Git with the token. It's in the environment, which only root can see, and in no file. */
export async function git(
  repo: Repo,
  folder: string,
  command: string[],
): Promise<string> {
  const { run = runProgram, hosts = githubHosts } = repo;
  const settings = {
    [`http.${hosts.git}/.extraHeader`]: `Authorization: ${loginOf(repo)}`,
    "init.defaultBranch": "main",
    "user.name": "SnakeDen setup",
    "user.email": "setup@snakeden.invalid",
    "core.hooksPath": "/dev/null",
    "core.autocrlf": "false",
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
  if (code !== 0) throw explain(repo.name, error);
  return out;
}

/** Somebody else pushed at the same time. */
export class Overtaken extends Error {}

function explain(name: string, error: string): Error {
  if (/workflow/i.test(error) && /refus|permission|scope/i.test(error)) {
    return new AgentProblem(
      `The token that can write lacks the permission Workflows (read and write) for ${name}. Edit it at https://github.com/settings/personal-access-tokens, and run setup again.`,
    );
  }
  if (/protected branch|GH006|GH013|rule violations/i.test(error)) {
    return new AgentProblem(
      `A rule of ${name} doesn't let setup add files to the branch main. Allow the owner of the token to push there, and run setup again.`,
    );
  }
  if (
    /\[rejected\]|cannot lock ref|reference already exists|fetch first/.test(
      error,
    )
  ) {
    return new Overtaken();
  }
  if (/Authentication failed|could not read (Username|Password)/i.test(error)) {
    return new AgentProblem(`GitHub doesn't accept the token for ${name}.`);
  }
  if (/returned error: 403|permission.* denied/i.test(error)) {
    return new AgentProblem(
      `The token may not change ${name}. It needs the permission Contents (read and write).`,
    );
  }
  if (/repository .* not found/i.test(error)) {
    return new AgentProblem(
      `There is no repository ${name}, or the token can't see it.`,
    );
  }
  if (
    /Could not resolve|Failed to connect|Couldn't connect|timed out/i.test(
      error,
    )
  ) {
    return new AgentProblem(
      "This machine can't reach GitHub. Check its network and try again.",
    );
  }
  return new AgentProblem(`Git can't use ${name}: ${error.trim().slice(-500)}`);
}
