import { writeRightsText } from "../../config/github-token.ts";
import { readTokenEnd } from "../../config/token-end.ts";
import { Problem } from "../../core/drivers.ts";
import { certificateProblem } from "../certificates.ts";

export type Pull = {
  number: number;
  html_url: string;
  state: "open" | "closed";
  draft?: boolean;
  body: string | null;
  user: { login: string } | null;
  head: { sha: string; repo: { full_name: string } | null };
  base: { ref: string; repo: { full_name: string } };
};

/** Only the answer about a single pull request has these. */
export type PullDetails = Pull & {
  merged: boolean;
  /** Null while GitHub is still working it out. */
  mergeable: boolean | null;
  /** The REST documentation doesn't list the values. GraphQL has them as `MergeStateStatus`. */
  mergeable_state: string;
};

export type Comparison = {
  merge_base_commit: { sha: string };
  commits: { sha: string; commit: { committer: { date?: string } | null } }[];
  files?: { filename: string; status: string }[];
};

/** One file, in the answer that isn't only its text. */
export type Content = {
  type: string;
  /** "none" for a file over 1 MB, whose text is missing then. */
  encoding?: string;
  content?: string;
  /** Git's own id of this content. */
  sha: string;
};

export type Client = ReturnType<typeof connect>;

const requestTimeout = 30_000;
const rights = `Give it ${writeRightsText} for this repository.`;

/** A request that GitHub refused, or that never got an answer. */
export class RequestError extends Error {
  override name = "RequestError";
  constructor(
    message: string,
    /** Undefined when no answer came. */
    readonly status?: number,
    readonly isRateLimit = false,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }

  /** Nobody knows whether GitHub did what it was asked to. */
  get isLost(): boolean {
    return this.status === undefined || this.status >= 500;
  }
}

/** An answer that breaks off says no more than none. */
const whole = <T>(reading: Promise<T>): Promise<T> =>
  reading.catch((error: unknown) => {
    throw new RequestError("No answer", undefined, false, { cause: error });
  });

/** Asks GitHub about one repository. */
export function connect(api: string, repo: string, token: string) {
  let endsAt: string | undefined;
  let left: { left: number; most: number } | undefined;
  async function request(
    path: string,
    { accept = "application/vnd.github+json", ...options }: Options = {},
  ): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(`${api}/repos/${repo}${path}`, {
        ...options,
        headers: {
          Accept: accept,
          Authorization: `Bearer ${token}`,
          "User-Agent": "SnakeDen",
          "X-GitHub-Api-Version": "2026-03-10",
        },
        signal: AbortSignal.timeout(requestTimeout),
      });
    } catch (error) {
      throw new RequestError("No answer", undefined, false, { cause: error });
    }
    // After the end, GitHub doesn't say it anymore.
    if (response.status !== 401) {
      endsAt = readTokenEnd(response.headers);
      left = readRequestsLeft(response.headers);
    }
    if (response.ok) return response;
    // Something between the den and GitHub may answer without any JSON.
    const reply = (await response.json().catch(() => undefined)) as
      { message?: string } | undefined | null;
    const { headers, status } = response;
    throw new RequestError(
      reply?.message ?? "",
      status,
      status === 429 ||
        (status === 403 &&
          (headers.has("retry-after") ||
            headers.get("x-ratelimit-remaining") === "0" ||
            // The second limit may have only this text.
            /rate limit/i.test(reply?.message ?? ""))),
    );
  }
  type Options = { accept?: string; method?: string; body?: string };
  function contents(path: string): string {
    const parts = path.split("/");
    // `fetch` would follow these to another file, or out of the repository.
    if (parts.some((part) => ["", ".", ".."].includes(part))) {
      throw new Error(`${path} isn't the path of a file.`);
    }
    return `/contents/${parts.map(encodeURIComponent).join("/")}`;
  }

  return {
    /** When the token ends, as an ISO date. Known after the first answer. */
    tokenEnd: () => endsAt,
    /** How many requests GitHub still allows in this hour. Known after the first answer. */
    requestsLeft: () => left,
    token: () => token,
    /** Everything from here on goes with this one. */
    useToken(next: string) {
      token = next;
      endsAt = undefined;
    },
    get: async <T>(path: string) =>
      (await whole((await request(path)).json())) as T,
    file: async (path: string, ref: string) => {
      const response = await request(
        `${contents(path)}?${new URLSearchParams({ ref })}`,
        { accept: "application/vnd.github.raw+json" },
      );
      return whole(response.text());
    },
    content: async (path: string, ref: string) =>
      (await whole(
        (
          await request(`${contents(path)}?${new URLSearchParams({ ref })}`)
        ).json(),
      )) as Content,
    /** Answers with the id of the new commit. Without `sha`, GitHub refuses when the file is there. */
    save: async (
      path: string,
      change: { message: string; branch: string; sha: string; text: string },
    ) => {
      const { text, sha, ...others } = change;
      const rest = { ...others, ...(sha && { sha }) };
      const content = Buffer.from(text).toString("base64");
      const response = await request(contents(path), {
        method: "PUT",
        body: JSON.stringify({ ...rest, content }),
      });
      const { commit } = (await whole(response.json())) as {
        commit: { sha: string };
      };
      return commit.sha;
    },
    /**
     * Makes one commit out of several files, on top of `onto`. Nobody sees it until `moveBranch` has put
     * the branch there.
     */
    commit: async (
      onto: string,
      /** Without a text, the file goes away. */
      files: { path: string; text: string | null }[],
      message: string,
    ) => {
      const post = async <T>(path: string, body: unknown) =>
        (await whole(
          (
            await request(path, { method: "POST", body: JSON.stringify(body) })
          ).json(),
        )) as T;
      const before = (await whole(
        (await request(`/git/commits/${onto}`)).json(),
      )) as { tree: { sha: string } };
      const tree = await post<{ sha: string }>("/git/trees", {
        base_tree: before.tree.sha,
        tree: files.map(({ path, text }) => ({
          ...{ path, mode: "100644", type: "blob" },
          ...(text === null ? { sha: null } : { content: text }),
        })),
      });
      const { sha } = await post<{ sha: string }>("/git/commits", {
        ...{ message, tree: tree.sha, parents: [onto] },
      });
      return sha;
    },
    /** The newest commit of a branch. */
    head: async (branch: string) => {
      const answer = (await whole(
        (await request(`/git/ref/heads/${encodeURIComponent(branch)}`)).json(),
      )) as { object: { sha: string } };
      return answer.object.sha;
    },
    /** GitHub refuses with 422 when the branch has moved on, so nothing of anybody gets lost. */
    moveBranch: async (branch: string, sha: string) => {
      await request(`/git/refs/heads/${encodeURIComponent(branch)}`, {
        ...{ method: "PATCH", body: JSON.stringify({ sha, force: false }) },
      });
    },
    put: async <T>(path: string, body: unknown) =>
      (await whole(
        (
          await request(path, { method: "PUT", body: JSON.stringify(body) })
        ).json(),
      )) as T,
  };
}

function readRequestsLeft(
  headers: Headers,
): { left: number; most: number } | undefined {
  const left = headers.get("x-ratelimit-remaining");
  const most = Number(headers.get("x-ratelimit-limit"));
  return left !== null && most > 0 ? { left: Number(left), most } : undefined;
}

/** For when GitHub gives no answer at all. */
export const silence = {
  problem: "GitHub doesn't answer.",
  advice: "Check the internet connection of SnakeDen's machine.",
};

/** Says why GitHub can't be read, or why it refused one request. */
export function requestProblem(error: unknown, repo: string): Problem {
  if (error instanceof Problem) return error;
  if (!(error instanceof RequestError)) throw error;
  const { status, message, cause, isRateLimit } = error;
  const text = () => {
    if (isRateLimit) {
      return "GitHub wants fewer requests. Try again in a few minutes.";
    }
    switch (status) {
      case undefined:
        return (
          certificateProblem("GitHub", (cause as { code?: unknown })?.code) ??
          `${silence.problem} ${silence.advice}`
        );
      case 401:
        return "GitHub refuses the token. Save a new one as GITHUB_TOKEN.";
      case 403:
        return `The GitHub token isn't allowed to do this. ${rights}`;
      case 404:
        return `The GitHub token can't see ${repo}. Check GITHUB_REPO and the repositories of the token.`;
      default:
        return status >= 500
          ? "GitHub has a problem of its own. Try again in a moment."
          : `GitHub refused this: ${message}`;
    }
  };
  return new Problem(text(), 502, { cause: error });
}
