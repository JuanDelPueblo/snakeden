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
  /** What GitHub says to whoever pushes to the main branch, when a rule protects it. */
  let rule: string | undefined;
  let isEmpty = false;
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
    if (isEmpty) return refuse(404, "This repository is empty.");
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

  const isAncestor = (older: string, newer: string) =>
    git("merge-base", "--is-ancestor", older, newer).then(
      () => true,
      () => false,
    );
  const typeOf = (id: string) =>
    git("cat-file", "-t", id).then(
      (type) => type.trim(),
      () => undefined,
    );

  /** Stores a text as Git does, without a file for it. */
  async function store(text: string) {
    const blob = join(folder, ".git", "new-blob");
    await Bun.write(blob, text);
    return (await git("hash-object", "-w", "--no-filters", blob)).trim();
  }

  /** "Get a tree", without its folders' own content. */
  async function readTree(sha: string) {
    const type = await typeOf(sha);
    if (type !== "tree" && type !== "commit") return refuse(404, "Not Found");
    const lines = (await git("ls-tree", "-z", sha)).split("\0").filter(Boolean);
    return {
      sha,
      truncated: false,
      tree: lines.map((line) => {
        const [facts = "", path] = line.split("\t");
        const [mode, kind, id] = facts.split(" ");
        return { path, mode, type: kind, sha: id };
      }),
    };
  }

  /** "Create a tree". It works in an index of its own, so nothing else changes. */
  async function createTree(body: Record<string, unknown>) {
    const { base_tree, tree } = body as {
      base_tree?: string;
      tree?: {
        path: string;
        mode: string;
        type: string;
        sha?: string | null;
        content?: string;
      }[];
    };
    if (!Array.isArray(tree)) {
      return refuse(422, `Invalid request.\n\n"tree" wasn't supplied.`);
    }
    if (base_tree && (await typeOf(base_tree)) !== "tree") {
      return refuse(404, "Not Found");
    }
    const index = join(folder, ".git", "new-index");
    const inIndex = async (...args: string[]) =>
      (
        await $`git ${args}`
          .cwd(folder)
          .env({ ...process.env, GIT_INDEX_FILE: index })
          .quiet()
      ).text();
    await inIndex("read-tree", base_tree ?? "--empty");
    for (const { path, mode, sha, content } of tree) {
      if (sha === null) {
        if (!(await inIndex("ls-files", "--", `:(literal)${path}`))) {
          return refuse(422, "GitRPC::BadObjectState");
        }
        await inIndex("update-index", "--force-remove", "--", path);
        continue;
      }
      if ((sha === undefined) === (content === undefined)) {
        return refuse(422, "Must supply either tree.sha or tree.content");
      }
      const id = sha ?? (await store(content!));
      await inIndex(
        "update-index",
        "--add",
        "--replace",
        "--cacheinfo",
        `${mode},${id},${path}`,
      );
    }
    const made = (await inIndex("write-tree")).trim();
    const answer = await readTree(made);
    return answer instanceof Response
      ? answer
      : Response.json(answer, { status: 201 });
  }

  /** "Create a commit" */
  async function createCommit(body: Record<string, unknown>) {
    const {
      message,
      tree,
      parents = [],
    } = body as {
      message?: string;
      tree?: string;
      parents?: string[];
    };
    for (const [key, value] of Object.entries({ message, tree })) {
      if (typeof value !== "string") {
        return refuse(422, `Invalid request.\n\n"${key}" wasn't supplied.`);
      }
    }
    if ((await typeOf(tree!)) !== "tree") {
      return refuse(422, "Tree SHA does not exist");
    }
    const sha = await git(
      "commit-tree",
      tree!,
      ...parents.flatMap((parent) => ["-p", parent]),
      "-m",
      message!,
    );
    return Response.json(await readCommit(sha.trim()), { status: 201 });
  }

  const readCommit = async (sha: string) => ({
    sha,
    message: (await git("log", "-1", "--format=%B", sha)).trim(),
    tree: { sha: await commitOf(`${sha}^{tree}`) },
    parents: (await git("log", "-1", "--format=%P", sha))
      .trim()
      .split(" ")
      .filter(Boolean)
      .map((parent) => ({ sha: parent })),
  });

  const readRef = async (ref: string) => ({
    ref: `refs/${ref}`,
    object: { type: "commit", sha: await commitOf(`refs/${ref}`) },
  });

  /** "Update a reference" */
  async function updateRef(ref: string, body: Record<string, unknown>) {
    const { sha, force } = body as { sha?: string; force?: boolean };
    const before = await commitOf(`refs/${ref}`).catch(() => undefined);
    if (!before) return refuse(422, "Reference does not exist");
    if (!sha || (await typeOf(sha)) !== "commit") {
      return refuse(422, "Object does not exist");
    }
    if (rule) return refuse(422, rule);
    if (!force && !(await isAncestor(before, sha))) {
      return refuse(422, "Update is not a fast forward");
    }
    await git("update-ref", `refs/${ref}`, sha);
    // The main branch is checked out here.
    await git("reset", "--hard");
    await onPush(folder);
    return Response.json(await readRef(ref));
  }

  /** "Git database". GitHub's documentation has the status codes, but not every text. */
  async function answerGit(method: string, path: string, request: Request) {
    const body = async () => (await request.json()) as Record<string, unknown>;
    if (isEmpty) return refuse(409, "Git Repository is empty.");
    if (method === "POST" && path === "trees") return createTree(await body());
    if (method === "POST" && path === "commits") {
      return createCommit(await body());
    }
    const [, kind, name = ""] = /^(\w+)\/(.+)$/.exec(path) ?? [];
    if (method === "PATCH" && kind === "refs") {
      return updateRef(name, await body());
    }
    if (method !== "GET") return refuse(404, "Not Found");
    if (kind === "ref") {
      return readRef(name).then(
        (ref) => Response.json(ref),
        () => refuse(404, "Not Found"),
      );
    }
    if (kind === "commits" && (await typeOf(name)) === "commit") {
      return Response.json(await readCommit(name));
    }
    if (kind === "trees") {
      const tree = await readTree(name);
      return tree instanceof Response ? tree : Response.json(tree);
    }
    return refuse(404, "Not Found");
  }

  async function answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.headers.get("authorization") !== `Bearer ${token}`) {
      return refuse(401, "Bad credentials");
    }
    const prefix = `/repos/${repo}`;
    if (!url.pathname.startsWith(prefix)) return refuse(404, "Not Found");
    const path = decodeURIComponent(url.pathname.slice(prefix.length));
    const query = url.searchParams;

    if (path === "") {
      return Response.json({ full_name: repo, allow_squash_merge: true });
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
    if (path.startsWith("/git/")) {
      return answerGit(request.method, path.slice(5), request);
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
    const [, sha] = /^\/commits\/(\w+)\/status$/.exec(path) ?? [];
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
    /** Adds something that isn't a plain file to the main branch, by the mode that Git has for it. */
    async pushEntry(path: string, mode: string, text: string) {
      const id = mode === "160000" ? await commitOf("main") : await store(text);
      await git(
        "update-index",
        "--add",
        "--cacheinfo",
        `${mode},${id},${path}`,
      );
      await git("commit", "-m", "Another change");
      await git("reset", "--hard");
      return id;
    },
    /** The mode of a file on the main branch. */
    mode: async (path: string) =>
      (await git("ls-tree", "main", "--", path)).split(" ")[0],
    /** Answers as a repository without any commit. */
    empty: () => {
      isEmpty = true;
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
    /** Carries out a merge whose request came long ago. */
    mergeLate: (number: number) => merge(pulls.get(number)!, {}),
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
