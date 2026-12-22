import { setTimeout as sleep } from "node:timers/promises";
import { contentId } from "../../core/content-id.ts";
import {
  type FileInGit,
  type GitChange,
  gitFile,
  Problem,
} from "../../core/drivers.ts";
import { type Client, RequestError, requestProblem } from "./api.ts";
import { isRefusal, placeOf, readText, ruleProblem } from "./git.ts";

type Entry = { path: string; mode: string; type: string; sha: string };
type Change = GitChange & { path: string };

const mostTries = 5;

/** Reads single files of one repository, and changes several of them in one commit. */
export function gitCommits(
  client: Client,
  repo: string,
  hasCommit: (own: string, commit: string) => Promise<boolean>,
  pause: number,
) {
  /** A branch that can't be seen is a problem and never just a file that isn't there. */
  async function headOf(branch: string): Promise<string> {
    const name = branch.split("/").map(encodeURIComponent).join("/");
    try {
      const { object } = await client.get<{ object: { sha: string } }>(
        `/git/ref/heads/${name}`,
      );
      return object.sha;
    } catch (error) {
      if (!(error instanceof RequestError)) throw error;
      if (error.status === 409 && /empty/i.test(error.message)) {
        throw new Problem(
          `${repo} is empty. Put a first file into it on GitHub and try again.`,
          409,
          { cause: error },
        );
      }
      if (error.status !== 404) throw error;
      // This fails when it's the repository that can't be seen.
      await client.get("");
      throw new Problem(
        `${repo} has no branch ${branch}, or the GitHub token can't see it.`,
        404,
        { cause: error },
      );
    }
  }

  /** Looks into the commit itself, because the branch can move on at any moment. */
  async function findEntries(commit: string, paths: string[]) {
    const { tree: root } = await client.get<{ tree: { sha: string } }>(
      `/git/commits/${commit}`,
    );
    const trees = new Map<string, { tree: Entry[]; truncated?: boolean }>();
    const found = new Map<string, Entry>();
    for (const path of paths) {
      const names = path.split("/");
      let id = root.sha;
      for (const [i, name] of names.entries()) {
        const folder =
          trees.get(id) ??
          (await client.get<{ tree: Entry[]; truncated?: boolean }>(
            `/git/trees/${id}`,
          ));
        trees.set(id, folder);
        const entry = folder.tree.find((one) => one.path === name);
        if (!entry) {
          if (!folder.truncated) break;
          throw new Problem(
            `The folder of ${path} in Git has too many files.`,
            409,
          );
        }
        const isLast = i === names.length - 1;
        // A symlink is a blob too.
        if (
          entry.type !== (isLast ? "blob" : "tree") ||
          entry.mode === "120000"
        ) {
          throw new Problem(
            `${names.slice(0, i + 1).join("/")} in Git isn't a normal ${isLast ? "file" : "folder"}, so SnakeDen doesn't touch it.`,
            409,
          );
        }
        if (isLast) found.set(path, entry);
        id = entry.sha;
      }
    }
    return { root: root.sha, found };
  }

  /** The answer got lost, so the branch itself has to tell. */
  async function hasArrived(commit: string, branch: string) {
    for (let tries = 0; tries < 5; tries++) {
      await sleep(pause);
      const isThere = await headOf(branch)
        .then((head) => hasCommit(commit, head))
        .catch(() => false);
      if (isThere) return true;
    }
    return false;
  }

  /** Undefined when somebody else has pushed to the branch in the meantime. */
  async function tryCommit(
    changes: Change[],
    branch: string,
    message: string,
  ): Promise<string | undefined> {
    const parent = await headOf(branch);
    const { root, found } = await findEntries(
      parent,
      changes.map(({ path }) => path),
    );
    const missing = changes.filter(({ path, text }) => {
      const wanted = text === undefined ? undefined : contentId(text);
      return found.get(path)?.sha !== wanted;
    });
    if (missing.length === 0) return parent;
    for (const { path, seen } of changes) {
      if (found.get(path)?.sha !== seen) {
        throw changedMeanwhile(path, seen, found.has(path));
      }
    }

    let commit: string | undefined;
    try {
      // Nobody sees the new files before the branch leads to them.
      const tree = await client.send<{ sha: string }>("POST", "/git/trees", {
        base_tree: root,
        tree: missing.map(({ path, text }) => ({
          path,
          mode: found.get(path)?.mode ?? "100644",
          type: "blob",
          ...(text === undefined ? { sha: null } : { content: text }),
        })),
      });
      const made = await client.send<{ sha: string }>("POST", "/git/commits", {
        message,
        tree: tree.sha,
        parents: [parent],
      });
      commit = made.sha;
      const name = branch.split("/").map(encodeURIComponent).join("/");
      await client.send("PATCH", `/git/refs/heads/${name}`, {
        sha: commit,
        force: false,
      });
      return commit;
    } catch (error) {
      if (!(error instanceof RequestError)) throw error;
      if (error.isLost) {
        if (!commit) throw error;
        if (await hasArrived(commit, branch)) return commit;
        throw new Problem(
          "GitHub stopped answering, and nobody can tell yet if it has this change. Look at the repository before you try again.",
          504,
          { cause: error },
        );
      }
      const problem = ruleProblem(error, branch, "the new files");
      if (problem) throw problem;
      if (!isRefusal(error)) throw error;
      const isOvertaken =
        error.status === 409 ||
        /fast.?forward/i.test(error.message) ||
        (await headOf(branch)) !== parent;
      if (isOvertaken) return undefined;
      throw error;
    }
  }

  return {
    async readFile(file: string): Promise<FileInGit | undefined> {
      try {
        const { branch } = checkedPlace(repo, file);
        const found = await readText(client, file);
        if (!found) await headOf(branch);
        return found;
      } catch (error) {
        throw requestProblem(error, repo);
      }
    },

    async commit(all: GitChange[], message: string): Promise<string> {
      try {
        const { changes, branch } = checkedChanges(repo, all);
        for (let tries = 1; tries <= mostTries; tries++) {
          const commit = await tryCommit(changes, branch, message);
          if (commit) return commit;
          await sleep(pause);
        }
        throw new Problem(
          `Others keep changing the branch ${branch}, so nothing was saved. Try again in a moment.`,
          409,
        );
      } catch (error) {
        throw requestProblem(error, repo);
      }
    },
  };
}

function changedMeanwhile(path: string, seen?: string, exists?: boolean) {
  const what = !exists
    ? `Git doesn't have ${path} anymore`
    : seen === undefined
      ? `Git has a file ${path} already`
      : `${path} has changed in Git in the meantime`;
  return new Problem(
    `${what}, so nothing was saved. Look at it and try again.`,
    409,
  );
}

function checkedPlace(repo: string, file: string) {
  const { path, branch } = placeOf(file);
  if (!branch || file !== gitFile(repo, branch, path)) {
    throw new Problem(`${file} isn't in the repository ${repo}.`, 409);
  }
  // In an address, ".." would even lead to another request.
  const isClean = path
    .split("/")
    .every((name) => !/^(\.{0,2}|\.git)$/i.test(name) && !/\p{Cc}/u.test(name));
  if (!isClean) {
    throw new Problem(`"${path}" can't be the name of a file in Git.`, 409);
  }
  return { path, branch };
}

function checkedChanges(repo: string, all: GitChange[]) {
  const places = all.map(({ file }) => checkedPlace(repo, file));
  const paths = places.map(({ path }) => path);
  const branch = places[0]?.branch;
  if (branch === undefined) {
    throw new Problem("There's nothing to save in Git.", 409);
  }
  if (places.some((place) => place.branch !== branch)) {
    throw new Problem("One commit can't change two branches.", 409);
  }
  const isClash = paths.some((path, i) =>
    paths.some((other, j) => i !== j && `${other}/`.startsWith(`${path}/`)),
  );
  if (isClash) {
    throw new Problem("Two of these files have the same place in Git.", 409);
  }
  return {
    branch,
    changes: all.map((change, i) => ({ ...change, path: paths[i]! })),
  };
}
