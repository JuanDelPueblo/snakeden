import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Files, foldersIn } from "../../config/files.ts";
import { readFolder } from "../../config/read-folder.ts";
import { AgentProblem } from "../system.ts";
import { git, Overtaken, type Repo, urlOf } from "./github.ts";

const branch = "main";

/** Everything in the config repo now. Empty for a new repo. */
export const readRepo = (repo: Repo): Promise<Files> =>
  withClone(repo, async (_folder, files) => files);

/** Why setup can't use what is in the repo as a config repo. */
export function problemWithFiles(
  name: string,
  files: Files,
): string | undefined {
  const isConfig = foldersIn(files).some((one) =>
    files.has(`${one}/machine.toml`),
  );
  // GitHub offers to put these into a new repository.
  const others = [...files.keys()].filter(
    (path) => !/^(README\.md|LICENSE|\.[^/]+(\/.*)?)$/i.test(path),
  );
  return isConfig || others.length === 0
    ? undefined
    : `${name} has other things in it, such as ${others[0]}. Use an empty repository.`;
}

/** The files to write: their text by their path. */
export type NewFiles = Record<string, string>;

/**
 * Writes files in one commit. `change` gets what is there and answers with what to write. It's asked again
 * when somebody else was faster. Resolves to whether anything had to change.
 */
export async function changeRepo(
  repo: Repo,
  change: (files: Files) => Promise<NewFiles>,
  message: string,
): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await withClone(repo, async (folder, there) => {
        const files = Object.entries(await change(there));
        if (files.length === 0) return false;
        for (const [path, text] of files) {
          await mkdir(dirname(join(folder, path)), { recursive: true });
          await Bun.write(join(folder, path), text);
        }
        const paths = files.map(([path]) => path);
        await git(repo, folder, ["add", "--force", "--", ...paths]);
        await git(repo, folder, ["commit", "--quiet", "-m", message]);
        await git(repo, folder, [
          ...["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`],
        ]);
        return true;
      });
    } catch (error) {
      if (!(error instanceof Overtaken)) throw error;
    }
  }
  throw new AgentProblem(`${repo.name} keeps changing. Try again later.`);
}

/** Calls `work` with a folder that has the newest files, and deletes it afterwards. */
async function withClone<T>(
  repo: Repo,
  work: (folder: string, files: Files) => Promise<T>,
): Promise<T> {
  const folder = await mkdtemp(join(tmpdir(), "snakeden-repo-"));
  try {
    const refs = await git(repo, "/", [
      ...["ls-remote", "--symref", urlOf(repo), "HEAD", "refs/heads/*"],
    ]);
    if (refs !== "" && !refs.includes(`refs/heads/${branch}\n`)) {
      throw new AgentProblem(
        `${repo.name} has no branch called ${branch}. Rename its default branch in its settings on GitHub.`,
      );
    }
    const which = refs === "" ? [] : ["--branch", branch];
    await git(repo, folder, [
      ...["clone", "--quiet", "--depth=1", ...which, urlOf(repo), "."],
    ]);
    return await work(folder, await readFolder(folder));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
