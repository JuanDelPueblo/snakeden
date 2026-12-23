import { run as runProgram, type Run } from "../run.ts";
import { AgentProblem } from "../system.ts";

const patience = 20_000;

export type Hosts = { git: string; api: string };
export const githubHosts: Hosts = {
  git: "https://github.com",
  api: "https://api.github.com",
};

/** The config repo, and a token for it. */
export type Repo = {
  /** "owner/name" */
  name: string;
  token: string;
  run?: Run;
  /** Only tests have others. */
  hosts?: Hosts;
};

/** What Git gets. It never has a token in it. */
export const urlOf = ({ name, hosts = githubHosts }: Repo) =>
  `${hosts.git}/${name}.git`;

/** The header that lets Git in. */
export const loginOf = ({ token }: Pick<Repo, "token">) =>
  `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;

/** Asks GitHub's API. Never rejects because of the status. */
export async function askGithub(
  { token, hosts = githubHosts }: Pick<Repo, "token" | "hosts">,
  path: string,
  body?: object,
): Promise<{
  status: number;
  body: Record<string, unknown>;
  scopes: string | null;
}> {
  let response: Response;
  try {
    response = await fetch(`${hosts.api}${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": "SnakeDen",
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(patience),
    });
  } catch {
    throw new AgentProblem(
      "This machine can't reach GitHub. Check its network and try again.",
    );
  }
  const answer = await response.json().catch(() => ({}));
  const scopes = response.headers.get("x-oauth-scopes");
  return { status: response.status, body: Object(answer), scopes };
}

const notAccepted =
  "GitHub doesn't accept this token. Copy it again, or create a new one.";
const editIt =
  "Edit the token at https://github.com/settings/personal-access-tokens, and paste it again here.";

/** Whether GitHub refuses a token that it once accepted. Without an answer, nobody knows. */
export async function hasEnded(
  repo: Pick<Repo, "token" | "hosts">,
): Promise<boolean> {
  return await askGithub(repo, "/user").then(
    ({ status }) => status === 401,
    () => false,
  );
}

/** Whether GitHub shows the repo to this token. */
export async function isVisible(repo: Repo): Promise<boolean> {
  const { status } = await askGithub(repo, `/repos/${repo.name}`);
  return status !== 404;
}

/** What is wrong with the token that the den uses, or nothing. */
export async function problemWithWriteToken(
  repo: Repo,
): Promise<string | undefined> {
  const { name } = repo;
  const { status, body } = await askGithub(repo, `/repos/${name}`);
  if (status === 401) return notAccepted;
  if (status === 404) {
    return `This token doesn't see ${name}. Check the name. If it's right, choose this repository for the token under "Repository access".`;
  }
  if (status !== 200) return refused(status);
  if (body.archived === true) {
    return `${name} is archived. Unarchive it in its settings on GitHub, or use another repository.`;
  }
  const missing: string[] = [];
  if ((await gitStatus(repo, "receive-pack")) !== 200) {
    missing.push("Contents (read and write)");
  }
  const rights = {
    "/pulls?per_page=1": "Pull requests (read and write)",
    [`/commits/${body.default_branch as string}/status`]:
      "Commit statuses (read)",
    "/actions/runs?per_page=1": "Actions (read)",
  };
  for (const [path, right] of Object.entries(rights)) {
    const answer = await askGithub(repo, `/repos/${name}${path}`);
    if (answer.status === 403) missing.push(right);
  }
  return missing.length === 0
    ? undefined
    : `This token lacks a permission for ${name}: ${missing.join(", ")}. ${editIt}`;
}

/** What is wrong with the token that every machine gets, or nothing. */
export async function problemWithReadToken(
  repo: Repo,
): Promise<string | undefined> {
  const reading = await gitStatus(repo, "upload-pack");
  if (reading === 0 || reading >= 500) return refused(reading);
  if (reading !== 200) {
    const { status } = await askGithub(repo, "/user");
    if (status === 401) return notAccepted;
    return `This token can't read ${repo.name}. Choose this repository for the token under "Repository access", with the permission Contents (read). ${editIt}`;
  }
  if ((await gitStatus(repo, "receive-pack")) === 200) {
    return `This token can also change ${repo.name}. Every machine gets it, so it may only read. Create one with the permission Contents (read) and nothing else.`;
  }
  return undefined;
}

/** Who a token for private images belongs to, or what is wrong with it. */
export async function readImagesToken(
  repo: Pick<Repo, "token" | "hosts">,
): Promise<{ user: string } | { problem: string }> {
  const { status, body, scopes } = await askGithub(repo, "/user");
  if (status === 401) return { problem: notAccepted };
  if (status !== 200 || typeof body.login !== "string") {
    return { problem: refused(status) };
  }
  const all = (scopes ?? "").split(",").map((one) => one.trim());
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

/** Creates the repo as a private one. */
export async function createRepo(repo: Repo): Promise<void> {
  const [owner = "", name] = repo.name.split("/");
  const user = await askGithub(repo, "/user");
  const isOwn = `${user.body.login}`.toLowerCase() === owner.toLowerCase();
  const { status } = await askGithub(
    repo,
    isOwn ? "/user/repos" : `/orgs/${owner}/repos`,
    { name, private: true },
  );
  if (status !== 201) {
    throw new AgentProblem(
      status === 422
        ? `GitHub has ${repo.name} already, but the token can't see it. Give the token access to it.`
        : `This token may not create ${repo.name}. Create it yourself at https://github.com/new, private and empty, and give the token access to it.`,
    );
  }
  // GitHub needs a moment until Git finds a new repository.
  for (let attempt = 0; attempt < 10; attempt++) {
    if ((await gitStatus(repo, "upload-pack")) === 200) return;
    await Bun.sleep(1000);
  }
}

/** What Git asks before it reads or writes. It tells about the rights without using them. */
async function gitStatus(
  repo: Repo,
  service: "receive-pack" | "upload-pack",
): Promise<number> {
  try {
    const response = await fetch(
      `${urlOf(repo)}/info/refs?service=git-${service}`,
      {
        headers: repo.token ? { authorization: loginOf(repo) } : {},
        signal: AbortSignal.timeout(patience),
      },
    );
    await response.body?.cancel();
    const type = response.headers.get("content-type") ?? "";
    // A page to log in can have the status 200.
    return response.ok && !type.includes("git-") ? 404 : response.status;
  } catch {
    return 0;
  }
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
