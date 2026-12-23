// What GitHub's API says about one repository, for tests. The repository is a real one, so Git itself decides
// what a commit changes. The replies have the fields and the status codes from GitHub's REST documentation,
// version 2026-03-10.
import { $ } from "bun";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";

/** Keeps the Git settings of whoever runs the tests out of them. Signing, for one, can ask for a key. */
export const noGitConfig = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
const environment = {
  ...{ ...process.env, ...noGitConfig },
  ...{ GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com" },
  ...{ GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" },
};

/**
 * What needs the permission Pull requests, Commit statuses, Actions or Checks. The token of the den has none
 * of them.
 */
export const isBeyondRights = (path: string): boolean =>
  /^\/(pulls|actions|statuses)(\/|$)|^\/commits\/[^/]+\/(status(es)?|check-(runs|suites)|pulls)$/.test(
    path,
  );
const beyondRights = "Resource not accessible by personal access token";

export const refuse = (status: number, message: string): Response =>
  Response.json(
    { message, documentation_url: "https://docs.github.com/rest", status },
    { status },
  );

/** Git's own server for the repositories in a folder. `path` begins there. */
export async function gitOverHttp(
  request: Request,
  folder: string,
  path: string,
  more: Record<string, string> = {},
): Promise<Response> {
  const { headers, method } = request;
  const body = new Uint8Array(await request.arrayBuffer());
  const run = Bun.spawn(["git", "http-backend"], {
    ...{ stdin: body, stdout: "pipe", stderr: "ignore" },
    env: {
      ...{ PATH: process.env.PATH, ...more },
      ...{ GIT_PROJECT_ROOT: folder, GIT_HTTP_EXPORT_ALL: "1" },
      GIT_PROTOCOL: headers.get("git-protocol") ?? "",
      ...{ REQUEST_METHOD: method, PATH_INFO: path },
      QUERY_STRING: new URL(request.url).search.slice(1),
      CONTENT_TYPE: headers.get("content-type") ?? "",
      CONTENT_LENGTH: `${body.byteLength}`,
      HTTP_CONTENT_ENCODING: headers.get("content-encoding") ?? "",
    },
  });
  const output = Buffer.from(await new Response(run.stdout).arrayBuffer());
  const end = output.indexOf("\r\n\r\n");
  const given = new Headers();
  for (const line of output.toString("latin1", 0, end).split("\r\n")) {
    const [name, ...value] = line.split(": ");
    if (name) given.set(name, value.join(": "));
  }
  const status = Number.parseInt(given.get("status") ?? "200", 10);
  given.delete("status");
  return new Response(output.subarray(end + 4), { status, headers: given });
}

/** What a new tree gets: the text of a file, or nothing in its place. */
type TreeEntry = {
  path: string;
  content?: string | Buffer;
  sha?: string | null;
};

export function fakeRepository(options: {
  /** "owner/name" */
  name: string;
  /** The folder of Git itself, for example ".git". */
  gitFolder: string;
  /** Puts the main branch on a commit that comes after it. */
  moveMain: (commit: string) => Promise<unknown>;
  /** What GitHub says to whoever changes the main branch, when a rule protects it. */
  rule?: () => string | undefined;
}) {
  const { name, gitFolder, moveMain, rule = () => undefined } = options;
  const git = async (...args: string[]) =>
    (await $`git --git-dir ${gitFolder} ${args}`.env(environment).quiet()) //
      .text();
  const commitOf = async (name: string) =>
    (await git("rev-parse", name)).trim();
  const isTrue = (...args: string[]) =>
    git(...args).then(
      () => true,
      () => false,
    );

  async function compare(range: string) {
    const [base = "", head = ""] = range.split("...");
    const isKnown = (name: string) =>
      isTrue("cat-file", "-e", `${name}^{commit}`);
    if (!(await isKnown(base)) || !(await isKnown(head))) {
      return refuse(404, "Not Found");
    }
    const ancestor = (await git("merge-base", base, head)).trim();
    const [baseSha, headSha] = await Promise.all([base, head].map(commitOf));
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
    });
  }

  async function readContent(path: string, ref: string, accept: string) {
    const name = `${ref}:${path}`;
    const found = await $`git --git-dir ${gitFolder} show ${name}`
      .env(environment)
      .quiet()
      .nothrow();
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

  async function makeTree(base: string, entries: TreeEntry[]): Promise<string> {
    const index = join(gitFolder, `index-${randomUUID()}`);
    const plain = (...args: string[]) =>
      $`git --git-dir ${gitFolder} ${args}`
        .env({ ...environment, GIT_INDEX_FILE: index })
        .quiet();
    try {
      await plain("read-tree", base);
      for (const { path, content, sha } of entries) {
        if (sha === null) {
          // It only looks at the index, but Git wants a folder with files for this.
          await $`git --git-dir ${gitFolder} --work-tree ${gitFolder} update-index --force-remove ${path}`
            .env({ ...environment, GIT_INDEX_FILE: index })
            .quiet();
          continue;
        }
        const blob =
          await $`git --git-dir ${gitFolder} hash-object -w --stdin < ${Buffer.from(content ?? "")}`
            .env(environment)
            .quiet();
        const entry = `100644,${blob.stdout.toString().trim()},${path}`;
        await plain("update-index", "--add", "--cacheinfo", entry);
      }
      return (await plain("write-tree")).stdout.toString().trim();
    } finally {
      rmSync(index, { force: true });
    }
  }
  async function makeCommit(message: string, tree: string, parents: string[]) {
    const from = parents.flatMap((parent) => ["-p", parent]);
    return (await git("commit-tree", tree, ...from, "-m", message)).trim();
  }

  /** The part of the API that works with commits and trees themselves. */
  async function gitData(
    method: string,
    path: string,
    body: Record<string, unknown>,
    mayChangeWorkflows: boolean,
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
      const { stdout } = await $`git --git-dir ${gitFolder} cat-file blob ${id}`
        .env(environment)
        .quiet();
      const content = stdout.toString("base64").replace(/.{60}/g, "$&\n");
      const size = stdout.length;
      return Response.json({ sha: id, encoding: "base64", content, size });
    }
    if (method === "POST" && kind === "trees") {
      const entries = body.tree as TreeEntry[];
      const sha = await makeTree(String(body.base_tree), entries);
      return Response.json({ sha }, { status: 201 });
    }
    if (method === "POST" && kind === "commits") {
      const { message, tree, parents } = body as {
        message: string;
        tree: string;
        parents: string[];
      };
      const sha = await makeCommit(message, tree, parents);
      return Response.json({ sha }, { status: 201 });
    }
    if (method === "PATCH" && kind === "refs") {
      const sha = String(body.sha);
      const refusal = rule();
      if (refusal) return refuse(422, refusal);
      if (!(await isTrue("merge-base", "--is-ancestor", "main", sha))) {
        return refuse(422, "Update is not a fast forward");
      }
      const isAllowed =
        mayChangeWorkflows ||
        (await isTrue(
          ...["diff", "--quiet", "main", sha, "--", ".github/workflows"],
        ));
      if (!isAllowed) return refuse(403, beyondRights);
      await moveMain(sha);
      return Response.json({ ref: `refs/${id}`, object: { sha } });
    }
    return refuse(404, "Not Found");
  }

  /** "Create or update file contents" */
  async function saveContent(
    path: string,
    body: Record<string, unknown>,
    mayChangeWorkflows: boolean,
  ) {
    const { message, content, sha, branch = "main" } = body;
    for (const [key, value] of Object.entries({ message, content })) {
      if (typeof value !== "string") {
        return refuse(422, `Invalid request.\n\n"${key}" wasn't supplied.`);
      }
    }
    if (branch !== "main") return refuse(404, `Branch ${branch} not found`);
    const refusal = rule();
    if (refusal) return refuse(409, refusal);
    if (path.startsWith(".github/workflows/") && !mayChangeWorkflows) {
      return refuse(403, beyondRights);
    }
    const before = await commitOf(`main:${path}`).catch(() => undefined);
    if (before && !sha) {
      return refuse(422, `Invalid request.\n\n"sha" wasn't supplied.`);
    }
    if (before !== sha) {
      return refuse(409, `${path} does not match ${String(sha)}`);
    }
    const file = { path, content: Buffer.from(String(content), "base64") };
    const tree = await makeTree("main", [file]);
    const commit = await makeCommit(String(message), tree, ["main"]);
    await moveMain(commit);
    return Response.json(
      {
        content: { type: "file", path, sha: await commitOf(`main:${path}`) },
        commit: { sha: commit, message },
      },
      { status: before ? 200 : 201 },
    );
  }

  /** Answers for a path behind "/repos/owner/name", to a token that may at least read the repository. */
  return async function answer(
    request: Request,
    path: string,
    { mayChangeWorkflows = true } = {},
  ): Promise<Response> {
    const query = new URL(request.url).searchParams;
    if (path === "") {
      return Response.json({ full_name: name, default_branch: "main" });
    }
    if (isBeyondRights(path)) return refuse(403, beyondRights);
    if (path.startsWith("/compare/")) return compare(path.slice(9));
    const { method } = request;
    const body = (method === "GET" ? {} : await request.json()) as Record<
      string,
      unknown
    >;
    if (path.startsWith("/contents/")) {
      const file = path.slice(10);
      return method === "PUT"
        ? saveContent(file, body, mayChangeWorkflows)
        : readContent(
            file,
            query.get("ref") ?? "main",
            request.headers.get("accept") ?? "",
          );
    }
    if (path.startsWith("/git/")) {
      return gitData(method, path, body, mayChangeWorkflows);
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
    return refuse(404, "Not Found");
  };
}
