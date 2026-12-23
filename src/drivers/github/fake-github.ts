// A GitHub with one repository, for tests. The repository is a real one in a temporary folder, so Git
// itself decides what a commit changes. fake-repository.ts has the answers about it.
import { $ } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Release } from "./api.ts";
import { fakeRepository, noGitConfig, refuse } from "./fake-repository.ts";

export const token = "github_pat_only_for_tests";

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

  async function answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.headers.get("authorization") !== `Bearer ${token}`) {
      return refuse(401, "Bad credentials");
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
