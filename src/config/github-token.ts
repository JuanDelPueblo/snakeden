/** Finds out what a token of GitHub can do, without using it for anything. Setup and the den ask the same. */

const patience = 20_000;

export type Hosts = { git: string; api: string };
export const githubHosts: Hosts = {
  git: "https://github.com",
  api: "https://api.github.com",
};

/** The config repo, and a token for it. */
export type TokenOfRepo = {
  /** "owner/name" */
  name: string;
  token: string;
  /** Only tests have others. */
  hosts?: Hosts;
};

/** What Git gets. It never has a token in it. */
export const urlOf = ({
  name,
  hosts = githubHosts,
}: Pick<TokenOfRepo, "name" | "hosts">) => `${hosts.git}/${name}.git`;

/** The header that lets Git in. */
export const loginOf = ({ token }: Pick<TokenOfRepo, "token">) =>
  `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;

/** GitHub gave no answer at all. */
export class Unreachable extends Error {
  override name = "Unreachable";
}

/** Asks GitHub's API. Never rejects because of the status. */
export async function askGithub(
  { token, hosts = githubHosts }: Pick<TokenOfRepo, "token" | "hosts">,
  path: string,
): Promise<{
  status: number;
  body: Record<string, unknown>;
  headers: Headers;
}> {
  let response: Response;
  try {
    response = await fetch(`${hosts.api}${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": "SnakeDen",
      },
      signal: AbortSignal.timeout(patience),
    });
  } catch {
    throw new Unreachable();
  }
  const answer = await response.json().catch(() => ({}));
  const { status, headers } = response;
  return { status, headers, body: Object(answer) };
}

/** What Git asks before it reads or writes. It tells about the rights without using them. */
export async function gitStatus(
  repo: TokenOfRepo,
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

/** What is wrong with a token. */
export type TokenFault =
  /** GitHub doesn't accept it at all. */
  | { kind: "refused" }
  /** The same, but because of the account or a rule of an organisation. */
  | { kind: "forbidden" }
  /** It works, but not for this repository. */
  | { kind: "unseen" }
  | { kind: "archived" }
  /** It can read the repository, but not write to it. */
  | { kind: "lacks" }
  /** Only for the one that every machine gets. */
  | { kind: "can-write" }
  /** GitHub had something else to say. 0 stands for no answer. */
  | { kind: "status"; status: number };

/** All that the token of the den needs. Setup, the den and every text about it take it from here. */
export const writeRight = "Contents (read and write)";

/** GitHub also answers 403 to whoever asks too often, which says nothing about the token. */
export const isRateLimit = (
  status: number,
  headers: Headers,
  message = "",
): boolean =>
  status === 429 ||
  (status === 403 &&
    (headers.has("retry-after") ||
      headers.get("x-ratelimit-remaining") === "0" ||
      // The second limit may have only this text.
      /rate limit/i.test(message)));

/** Whether nothing can be read with this token anymore, or nothing saved with the one of the den. */
export const isUseless = (fault: TokenFault | undefined): boolean =>
  fault !== undefined &&
  ["refused", "forbidden", "unseen", "lacks"].includes(fault.kind);

/** Whether GitHub refuses a token that it once accepted. Without an answer, nobody knows. */
export async function hasEnded(
  repo: Pick<TokenOfRepo, "token" | "hosts">,
): Promise<boolean> {
  return await askGithub(repo, "/user").then(
    ({ status }) => status === 401,
    () => false,
  );
}

/** For the token that the den uses. */
export async function findWriteFault(
  repo: TokenOfRepo,
): Promise<TokenFault | undefined> {
  const { name } = repo;
  const { status, body, headers } = await askGithub(repo, `/repos/${name}`);
  if (status === 401) return { kind: "refused" };
  if (status === 403 && !isRateLimit(status, headers, String(body.message))) {
    return { kind: "forbidden" };
  }
  if (status === 404) return { kind: "unseen" };
  if (status !== 200) return { kind: "status", status };
  if (body.archived === true) return { kind: "archived" };
  const pushing = await gitStatus(repo, "receive-pack");
  // Without an answer, nobody knows what the token may do.
  if (pushing === 0 || pushing >= 500) {
    return { kind: "status", status: pushing };
  }
  return pushing === 200 ? undefined : { kind: "lacks" };
}

/** For the token that every machine gets. */
export async function findReadFault(
  repo: TokenOfRepo,
): Promise<TokenFault | undefined> {
  const reading = await gitStatus(repo, "upload-pack");
  if (reading === 0 || reading >= 500) {
    return { kind: "status", status: reading };
  }
  if (reading !== 200) {
    const { status, body, headers } = await askGithub(repo, "/user");
    if (isRateLimit(status, headers, String(body.message))) {
      return { kind: "status", status };
    }
    return {
      kind:
        status === 401 ? "refused" : status === 403 ? "forbidden" : "unseen",
    };
  }
  return (await gitStatus(repo, "receive-pack")) === 200
    ? { kind: "can-write" }
    : undefined;
}

/** Fine-grained tokens can be filled in through the address, except for the repository. */
const tokenPage = (name: string, repo: string, rights: string) =>
  `https://github.com/settings/personal-access-tokens/new?name=${encodeURIComponent(name)}&target_name=${repo.split("/")[0]}&expires_in=366&${rights}`;

/** Where to make a new token for the den, with everything that it needs. */
export const writeTokenPage = (repo: string) =>
  tokenPage(
    "SnakeDen",
    repo,
    // Only setup changes a workflow, and it uses the same token.
    "contents=write&workflows=write",
  );
/** The same for the one that every machine gets. */
export const readTokenPage = (repo: string) =>
  tokenPage("SnakeDen machines", repo, "contents=read");
