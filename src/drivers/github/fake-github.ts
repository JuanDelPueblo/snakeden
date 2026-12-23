// A GitHub with one repository, for tests. The repository is a real one in a temporary folder, so Git
// itself decides what a pull request changes and whether it conflicts. The replies have the fields and
// the status codes from GitHub's REST documentation, version 2026-03-10.
import { $ } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

type FakePull = {
  number: number;
  branch: string;
  author: string;
  title: string;
  body: string;
  /** Where the branch is. Another one than the repository itself is a fork. */
  from: string;
  draft: boolean;
  state: "open" | "closed";
  merged: boolean;
  /** The two commits that GitHub has compared. It does that only after someone has asked. */
  compared?: string;
};

type NewPull = {
  files: Record<string, string>;
  /** The branch to start from. */
  onto?: string;
} & Partial<Pick<FakePull, "author" | "title" | "body" | "from" | "draft">>;

type Status = { context: string; state: string };
type Run = {
  workflow_id: number;
  event: string;
  run_number: number;
  status: string;
  conclusion: string | null;
};

export const token = "github_pat_only_for_tests";
/** "none" stands for an account that is suspended. */
type Rights = "read" | "write" | "none";

/** Keeps the Git settings of whoever runs the tests out of them. Signing, for one, can ask for a key. */
export const noGitConfig = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

export async function fakeGithub(
  repo: string,
  files: Record<string, string>,
  /** Called after each change of the main branch. */
  onPush: (folder: string) => Promise<void> = async () => {},
) {
  const folder = mkdtempSync(join(tmpdir(), "fake-github-"));
  /** Long ago, so that nobody waits for checks that a new commit could still get. */
  let committedAt = "2026-01-01T00:00:00Z";
  const git = async (...args: string[]) =>
    (
      await $`git -c user.name=Test -c user.email=test@example.com -c init.defaultBranch=main ${args}`
        .cwd(folder)
        .env({
          ...process.env,
          ...noGitConfig,
          GIT_COMMITTER_DATE: committedAt,
        })
        .quiet()
    ).text();
  const commitOf = async (name: string) =>
    (await git("rev-parse", name)).trim();

  /** The old name still leads here after another one was given. */
  let fullName = repo;
  const pulls = new Map<number, FakePull>();
  const statuses = new Map<string, Status[]>();
  const runs = new Map<string, Run[]>();
  /** Every request as "GET /pulls", without what follows a question mark. */
  const requests: string[] = [];
  const mergeBodies: unknown[] = [];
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

  async function conflicts({ branch }: FakePull) {
    return git("merge-tree", "--write-tree", "main", branch).then(
      () => false,
      () => true,
    );
  }

  async function mergeState(pull: FakePull, head: string) {
    const compared = `${await commitOf("main")} ${head}`;
    if (pull.merged || pull.compared !== compared) {
      pull.compared = compared;
      return { mergeable: null, mergeable_state: "unknown" };
    }
    if (await conflicts(pull)) {
      return { mergeable: false, mergeable_state: "dirty" };
    }
    const passed =
      (statuses.get(head) ?? []).every(({ state }) => state === "success") &&
      (runs.get(head) ?? []).every(
        ({ conclusion }) => conclusion === "success",
      );
    return {
      mergeable: true,
      mergeable_state: pull.draft ? "draft" : passed ? "clean" : "unstable",
    };
  }

  async function present(pull: FakePull) {
    return {
      number: pull.number,
      html_url: `https://github.com/${repo}/pull/${pull.number}`,
      state: pull.state,
      title: pull.title,
      body: pull.body,
      draft: pull.draft,
      user: { login: pull.author, type: "Bot" },
      head: {
        ref: pull.branch,
        sha: await commitOf(pull.branch),
        repo: { full_name: pull.from },
      },
      base: {
        ref: "main",
        sha: await commitOf("main"),
        repo: { full_name: fullName },
      },
    };
  }

  const refuse = (status: number, message: string) =>
    Response.json(
      { message, documentation_url: "https://docs.github.com/rest", status },
      { status },
    );

  async function merge(pull: FakePull, body: { sha?: string }) {
    const head = await commitOf(pull.branch);
    if (body.sha && body.sha !== head) {
      return refuse(
        409,
        "Head branch was modified. Review and try the merge again.",
      );
    }
    if (pull.merged || pull.state === "closed" || (await conflicts(pull))) {
      return refuse(405, "Pull Request is not mergeable");
    }
    await git("merge", "--squash", pull.branch);
    await git("commit", "-m", `${pull.title} (#${pull.number})`);
    pull.merged = true;
    pull.state = "closed";
    await onPush(folder);
    return Response.json({
      sha: await commitOf("main"),
      merged: true,
      message: "Pull Request successfully merged",
    });
  }

  async function compare(range: string) {
    const [base = "", head = ""] = range.split("...");
    const isKnown = (name: string) =>
      git("cat-file", "-e", `${name}^{commit}`).then(
        () => true,
        () => false,
      );
    if (!(await isKnown(base)) || !(await isKnown(head))) {
      return refuse(404, "Not Found");
    }
    const ancestor = (await git("merge-base", base, head)).trim();
    const words = { M: "modified", A: "added", D: "removed" };
    const lines = await git(
      "diff",
      "--name-status",
      "--no-renames",
      ancestor,
      head,
    );
    const [baseSha, headSha] = await Promise.all([base, head].map(commitOf));
    const commits = await git(
      "log",
      "--reverse",
      "--format=%H %cI",
      `${ancestor}..${head}`,
    );
    return Response.json({
      status:
        baseSha === headSha
          ? "identical"
          : ancestor === baseSha
            ? "ahead"
            : ancestor === headSha
              ? "behind"
              : "diverged",
      merge_base_commit: { sha: ancestor },
      commits: commits
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [sha, date] = line.split(" ");
          return { sha, commit: { committer: { date } } };
        }),
      files: lines
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [kind, filename] = line.split("\t");
          return { filename, status: words[kind as keyof typeof words] };
        }),
    });
  }

  async function readContent(path: string, ref: string, accept: string) {
    const name = `${ref}:${path}`;
    const found = await $`git show ${name}`.cwd(folder).quiet().nothrow();
    if (found.exitCode !== 0) return refuse(404, "Not Found");
    if (accept.includes("raw")) {
      return new Response(new Uint8Array(found.stdout));
    }
    const isLarge = found.stdout.length > 1024 * 1024;
    return Response.json({
      type: "file",
      encoding: isLarge ? "none" : "base64",
      size: found.stdout.length,
      name: path.split("/").at(-1),
      path,
      // GitHub breaks it into lines.
      content: isLarge
        ? ""
        : found.stdout.toString("base64").replace(/.{60}/g, "$&\n"),
      sha: await commitOf(name),
    });
  }

  /** What a new tree gets: the text of a file, or nothing in its place. */
  type TreeEntry = { path: string; content?: string; sha?: string | null };

  /** The part of the API that works with commits and trees themselves. */
  async function gitData(
    method: string,
    path: string,
    body: Record<string, unknown>,
  ): Promise<Response> {
    const [, kind, id = ""] = /^\/git\/(\w+)\/?(.*)$/.exec(path) ?? [];
    if (method === "GET" && kind === "ref") {
      const sha = await commitOf(id);
      return Response.json({ ref: `refs/${id}`, object: { sha } });
    }
    if (method === "GET" && kind === "commits") {
      return Response.json({
        sha: id,
        tree: { sha: await commitOf(`${id}^{tree}`) },
      });
    }
    if (method === "GET" && kind === "trees") {
      const lines = await git("ls-tree", "-r", "-t", "-z", id);
      const tree = lines
        .split("\0")
        .filter(Boolean)
        .map((line) => {
          const [about = "", path = ""] = line.split("\t");
          const [mode, type, sha] = about.split(" ");
          return { path, mode, type, sha };
        });
      return Response.json({ sha: id, truncated: false, tree });
    }
    if (method === "GET" && kind === "blobs") {
      const { stdout } = await $`git cat-file blob ${id}`.cwd(folder).quiet();
      const content = stdout.toString("base64").replace(/.{60}/g, "$&\n");
      const size = stdout.length;
      return Response.json({ sha: id, encoding: "base64", content, size });
    }
    if (method === "POST" && kind === "trees") {
      const index = join(folder, ".git", "index-of-a-tree");
      const env = { ...process.env, ...noGitConfig, GIT_INDEX_FILE: index };
      const plain = (...args: string[]) =>
        $`git ${args}`.cwd(folder).env(env).quiet();
      await plain("read-tree", String(body.base_tree));
      for (const { path, content, sha } of body.tree as TreeEntry[]) {
        if (sha === null) {
          await plain("update-index", "--force-remove", path);
          continue;
        }
        const blob =
          await $`git hash-object -w --stdin < ${Buffer.from(content ?? "")}`
            .cwd(folder)
            .quiet();
        const entry = `100644,${blob.stdout.toString().trim()},${path}`;
        await plain("update-index", "--add", "--cacheinfo", entry);
      }
      const sha = (await plain("write-tree")).stdout.toString().trim();
      return Response.json({ sha }, { status: 201 });
    }
    if (method === "POST" && kind === "commits") {
      const { message, tree, parents } = body as {
        message: string;
        tree: string;
        parents: string[];
      };
      const from = parents.flatMap((parent) => ["-p", parent]);
      const sha = await git("commit-tree", tree, ...from, "-m", message);
      return Response.json({ sha: sha.trim() }, { status: 201 });
    }
    if (method === "PATCH" && kind === "refs") {
      const sha = String(body.sha);
      if (rule) return refuse(422, rule);
      const isNext = await git("merge-base", "--is-ancestor", "main", sha).then(
        () => true,
        () => false,
      );
      if (!isNext) return refuse(422, "Update is not a fast forward");
      await git("reset", "--hard", sha);
      await onPush(folder);
      return Response.json({ ref: `refs/${id}`, object: { sha } });
    }
    return refuse(404, "Not Found");
  }

  /** "Create or update file contents" */
  async function saveContent(path: string, body: Record<string, unknown>) {
    const { message, content, sha, branch = "main" } = body;
    for (const [key, value] of Object.entries({ message, content })) {
      if (typeof value !== "string") {
        return refuse(422, `Invalid request.\n\n"${key}" wasn't supplied.`);
      }
    }
    if (branch !== "main") return refuse(404, `Branch ${branch} not found`);
    if (rule) return refuse(409, rule);
    const before = await commitOf(`main:${path}`).catch(() => undefined);
    if (before && !sha) {
      return refuse(422, `Invalid request.\n\n"sha" wasn't supplied.`);
    }
    if (before !== sha) {
      return refuse(409, `${path} does not match ${String(sha)}`);
    }
    await commit(
      { [path]: Buffer.from(String(content), "base64") },
      String(message),
    );
    await onPush(folder);
    return Response.json(
      {
        content: { type: "file", path, sha: await commitOf(`main:${path}`) },
        commit: { sha: await commitOf("main"), message },
      },
      { status: before ? 200 : 201 },
    );
  }

  const askForLogin = () =>
    new Response("Invalid username or token.\n", {
      status: 401,
      headers: { "WWW-Authenticate": 'Basic realm="GitHub"' },
    });

  /** Whatever a machine reads, answered by Git itself. */
  async function serveGit(request: Request): Promise<Response> {
    const { pathname, search } = new URL(request.url);
    const { headers, method } = request;
    const body = new Uint8Array(await request.arrayBuffer());
    const run = Bun.spawn(["git", "http-backend"], {
      ...{ stdin: body, stdout: "pipe", stderr: "ignore" },
      env: {
        ...{ PATH: process.env.PATH, ...noGitConfig },
        ...{ GIT_PROJECT_ROOT: folder, GIT_HTTP_EXPORT_ALL: "1" },
        GIT_PROTOCOL: headers.get("git-protocol") ?? "",
        PATH_INFO: pathname.replace(`/${repo}.git`, "/.git"),
        ...{ REQUEST_METHOD: method, QUERY_STRING: search.slice(1) },
        CONTENT_TYPE: headers.get("content-type") ?? "",
        CONTENT_LENGTH: `${body.byteLength}`,
        HTTP_CONTENT_ENCODING: headers.get("content-encoding") ?? "",
      },
    });
    const answer = Buffer.from(await new Response(run.stdout).arrayBuffer());
    const end = answer.indexOf("\r\n\r\n");
    const lines = answer.toString("latin1", 0, end).split("\r\n");
    const given = new Headers(
      lines.map((line): [string, string] => {
        const [name = "", ...value] = line.split(": ");
        return [name, value.join(": ")];
      }),
    );
    const status = Number.parseInt(given.get("status") ?? "200", 10);
    given.delete("status");
    return new Response(answer.subarray(end + 4), { status, headers: given });
  }

  /** "Create a tree", "Create a commit" and "Update a reference" */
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
    const prefix = `/repos/${repo}`;
    if (!url.pathname.startsWith(prefix)) return refuse(404, "Not Found");
    const path = decodeURIComponent(url.pathname.slice(prefix.length));
    const query = url.searchParams;

    if (path === "") {
      return Response.json({
        ...{ full_name: repo, allow_squash_merge: true },
        default_branch: "main",
      });
    }
    if (path === "/pulls") {
      const open = [...pulls.values()].filter(({ state }) => state === "open");
      return Response.json(
        query.get("page") === "1" ? await Promise.all(open.map(present)) : [],
      );
    }
    const [, number, rest] = /^\/pulls\/(\d+)(\/merge)?$/.exec(path) ?? [];
    if (number) {
      const pull = pulls.get(Number(number));
      if (!pull) return refuse(404, "Not Found");
      if (rest) {
        const body = (await request.json()) as { sha?: string };
        mergeBodies.push(body);
        return merge(pull, body);
      }
      const plain = await present(pull);
      return Response.json({
        ...plain,
        merged: pull.merged,
        ...(await mergeState(pull, plain.head.sha)),
      });
    }
    if (path.startsWith("/compare/")) return compare(path.slice(9));
    if (path.startsWith("/contents/")) {
      const file = path.slice(10);
      return request.method === "PUT"
        ? saveContent(file, (await request.json()) as Record<string, unknown>)
        : readContent(
            file,
            query.get("ref") ?? "main",
            request.headers.get("accept") ?? "",
          );
    }
    if (path.startsWith("/git/")) {
      const body = request.method === "GET" ? {} : await request.json();
      return gitData(request.method, path, body as Record<string, unknown>);
    }
    if (path === "/commits") {
      const ref = query.get("sha") ?? "main";
      const file = query.get("path");
      const count = query.get("per_page") ?? "30";
      const paths = file ? ["--", file] : [];
      const ids = await git("log", "-n", count, "--format=%H", ref, ...paths);
      return Response.json(
        ids
          .split("\n")
          .filter(Boolean)
          .map((sha) => ({ sha })),
      );
    }
    const [, sha] = /^\/commits\/([\w-]+)\/status$/.exec(path) ?? [];
    if (sha) {
      const all = statuses.get(sha) ?? [];
      // GitHub calls it "pending" when there are none at all.
      return Response.json({ state: "pending", statuses: all, sha });
    }
    if (path === "/actions/runs") {
      const all = runs.get(query.get("head_sha") ?? "") ?? [];
      return Response.json({ total_count: all.length, workflow_runs: all });
    }
    return refuse(404, "Not Found");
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
    mergeBodies,
    /** Opens a pull request, by default as Renovate does. */
    async propose(
      number: number,
      {
        files: changed,
        onto = "main",
        author = "renovate[bot]",
        title = "Update a Docker tag",
        body = "",
        from = fullName,
        draft = false,
      }: NewPull,
    ) {
      const branch = `renovate/${number}`;
      await git("checkout", "-b", branch, onto);
      await commit(changed, title);
      await git("checkout", "main");
      pulls.set(number, {
        number,
        branch,
        author,
        title,
        body,
        from,
        draft,
        state: "open",
        merged: false,
      });
      return commitOf(branch);
    },
    /** Adds a commit to the branch of a pull request, or to the main branch. */
    async push(branch: number | "main", changed: Record<string, string>) {
      const name = branch === "main" ? "main" : `renovate/${branch}`;
      await git("checkout", name);
      await commit(changed, "Another change");
      await git("checkout", "main");
      if (branch === "main") await onPush(folder);
      return commitOf(name);
    },
    /** The time that the next commits get. */
    setTime: (time: number) => {
      committedAt = new Date(time).toISOString();
    },
    rename: (next: string) => {
      fullName = next;
    },
    /** Takes the newest commit of the main branch back, as a forced push does. */
    dropCommit: () => git("reset", "--hard", "main~1"),
    close: (number: number) => {
      pulls.get(number)!.state = "closed";
    },
    setStatuses: (sha: string, all: Status[]) => statuses.set(sha, all),
    setRuns: (sha: string, all: Run[]) => runs.set(sha, all),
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
