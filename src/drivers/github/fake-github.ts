// A GitHub with one repository, for tests. The repository is a real one in a temporary folder, so Git
// itself decides what a commit changes. fake-repository.ts has the answers about it.
import { $ } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Release } from "./api.ts";
import {
  fakeRepository,
  gitOverHttp,
  noGitConfig,
  refuse,
} from "./fake-repository.ts";

export const token = "github_pat_only_for_tests";
/** "none" stands for an account that is suspended. */
type Rights = "read" | "write" | "none";

export { noGitConfig };

export async function fakeGithub(
  repo: string,
  files: Record<string, string>,
  /** Called after each change of the main branch. */
  onPush: (folder: string) => Promise<void> = async () => {},
) {
  const folder = mkdtempSync(join(tmpdir(), "fake-github-"));
  const git = async (...args: string[]) =>
    (
      await $`git -c user.name=Test -c user.email=test@example.com -c init.defaultBranch=main ${args}`
        .cwd(folder)
        .env({
          ...process.env,
          ...noGitConfig,
        })
        .quiet()
    ).text();
  const commitOf = async (name: string) =>
    (await git("rev-parse", name)).trim();

  /** By "owner/name". */
  const releases = new Map<string, Release[]>();
  /** Every request as "GET /commits", without what follows a question mark. */
  const requests: string[] = [];
  /** What each token may do. Only the first one is there from the start. */
  const tokens = new Map<string, Rights>([[token, "write"]]);
  /** What GitHub says to whoever pushes to the main branch, when a rule protects it. */
  let rule: string | undefined;
  /** Answers in place of the fake while it returns something. */
  let intercept: (
    request: string,
    go: () => Promise<Response>,
  ) => Promise<Response> | undefined = () => undefined;

  async function commit(
    changed: Record<string, string | Buffer>,
    message: string,
  ) {
    for (const [path, text] of Object.entries(changed)) {
      await $`mkdir -p ${dirname(join(folder, path))}`.quiet();
      await Bun.write(join(folder, path), text);
    }
    await git("add", ".");
    await git("commit", "--allow-empty", "-m", message);
  }

  const answerAbout = fakeRepository({
    ...{ name: repo, gitFolder: join(folder, ".git"), rule: () => rule },
    moveMain: async (commit) => {
      await git("reset", "--hard", commit);
      await onPush(folder);
    },
  });

  const askForLogin = () =>
    new Response("Invalid username or token.\n", {
      status: 401,
      headers: { "WWW-Authenticate": 'Basic realm="GitHub"' },
    });

  /** Whatever a machine reads. */
  const serveGit = (request: Request) => {
    const path = new URL(request.url).pathname.replace(`/${repo}.git`, "/.git");
    return gitOverHttp(request, folder, path, noGitConfig);
  };

  async function answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const [kind = "", login = ""] = (
      request.headers.get("authorization") ?? ""
    ).split(" ");
    const given =
      kind === "Basic"
        ? Buffer.from(login, "base64").toString().split(":")[1]!
        : login;
    const rights = tokens.get(given);
    // What Git itself asks before it reads or pushes.
    if (url.pathname === `/${repo}.git/info/refs`) {
      const service = url.searchParams.get("service");
      if (!rights) return askForLogin();
      if (rights === "none") return new Response("", { status: 403 });
      if (service === "git-upload-pack") return serveGit(request);
      if (service === "git-receive-pack" && rights !== "write") {
        return new Response("", { status: 403 });
      }
      const type = `application/x-${service}-advertisement`;
      return new Response("", { headers: { "Content-Type": type } });
    }
    if (url.pathname === `/${repo}.git/git-upload-pack`) {
      return rights ? serveGit(request) : askForLogin();
    }
    if (!rights) return refuse(401, "Bad credentials");
    if (rights === "none") return refuse(403, "Your account was suspended");
    if (url.pathname === "/user") return Response.json({ login: "sam" });
    if (request.method !== "GET" && rights !== "write") {
      return refuse(403, "Resource not accessible by personal access token");
    }
    const [, of] =
      /^\/repos\/([^/]+\/[^/]+)\/releases$/.exec(url.pathname) ?? [];
    if (of) {
      const all = releases.get(of);
      return all ? Response.json(all) : refuse(404, "Not Found");
    }
    const prefix = `/repos/${repo}`;
    if (!url.pathname.startsWith(prefix)) return refuse(404, "Not Found");
    const path = decodeURIComponent(url.pathname.slice(prefix.length));
    return await answerAbout(request, path);
  }

  // Git allows only one command at a time in a folder that it changes.
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = (request: Request) => {
    const result = queue.then(() => answer(request));
    queue = result.catch(() => {});
    return result;
  };

  await git("init");
  await commit(files, "Start");
  await onPush(folder);

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url);
      const name = `${request.method} ${pathname.replace(`/repos/${repo}`, "")}`;
      requests.push(name);
      return intercept(name, () => inTurn(request)) ?? inTurn(request);
    },
  });

  return {
    api: server.url.origin,
    /** The same server answers for Git. */
    git: server.url.origin,
    /** Lets another token in, or none with this name anymore. */
    allow: (name: string, rights: Rights | undefined) => {
      if (rights) tokens.set(name, rights);
      else tokens.delete(name);
    },
    requests,
    releases,
    /** Adds a commit to the main branch. */
    async push(branch: "main", changed: Record<string, string>) {
      await commit(changed, "Another change");
      await onPush(folder);
      return commitOf(branch);
    },
    /** Takes the newest commit of the main branch back, as a forced push does. */
    dropCommit: () => git("reset", "--hard", "main~1"),
    /** Protects the main branch, with what GitHub then answers. */
    protect: (message: string | undefined) => {
      rule = message;
    },
    /** The messages of the main branch, newest first. */
    log: async () =>
      (await git("log", "--format=%s", "main")).trim().split("\n"),
    file: (path: string) => git("show", `main:${path}`),
    intercept: (next: typeof intercept) => {
      intercept = next;
    },
    async stop() {
      await server.stop(true);
      rmSync(folder, { recursive: true, force: true });
    },
  };
}
