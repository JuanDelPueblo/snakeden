import { setTimeout as sleep } from "node:timers/promises";
import { contentId } from "../../core/content-id.ts";
import {
  type ConfigFiles,
  type NewFolder,
  Problem,
} from "../../core/drivers.ts";
import { type Client, RequestError, requestProblem } from "./api.ts";
import { refusedChange } from "./settings.ts";

/** What machines install. */
const branch = "main";
/** Longer files aren't written by people. */
const mostBytes = 1_000_000;
const mostKnown = 2_000;

type Tree = {
  truncated: boolean;
  tree: { path: string; type: string; sha: string }[];
};
type Entry = { path: string; sha: string };

/** Adds and removes whole folders of one repository, each in a single commit. */
export function configFolders(client: Client, repo: string, pause: number) {
  /** Texts by their id, which always means the same text. */
  const known = new Map<string, string>();

  async function readHead(): Promise<{
    commit: string;
    tree: string;
    files: Entry[];
  }> {
    const ref = await client.get<{ object: { sha: string } }>(
      `/git/ref/heads/${branch}`,
    );
    const commit = ref.object.sha;
    const { tree } = await client.get<{ tree: { sha: string } }>(
      `/git/commits/${commit}`,
    );
    const { truncated, tree: entries } = await client.get<Tree>(
      `/git/trees/${tree.sha}?recursive=1`,
    );
    if (truncated) {
      throw new Problem(`${repo} has too many files to look through.`, 409);
    }
    const files = entries.filter(({ type }) => type === "blob");
    return { commit, tree: tree.sha, files };
  }

  async function readText(sha: string): Promise<string> {
    const before = known.get(sha);
    if (before !== undefined) return before;
    const { content, encoding, size } = await client.get<{
      content: string;
      encoding: string;
      size: number;
    }>(`/git/blobs/${sha}`);
    const isText = encoding === "base64" && size <= mostBytes;
    const text = isText ? Buffer.from(content, "base64").toString() : "";
    if (known.size >= mostKnown) known.clear();
    known.set(sha, text);
    return text;
  }

  /** Makes one commit out of what `change` finds to do. Without an answer from it, there is none. */
  async function commit(
    message: string,
    change: (
      files: Entry[],
    ) => { path: string; text: string | null }[] | undefined,
    isDone: (files: Entry[]) => boolean,
  ): Promise<void> {
    for (let tries = 1; ; tries++) {
      try {
        const head = await readHead();
        const changes = change(head.files);
        if (!changes || changes.length === 0) return;
        const tree = await client.post<{ sha: string }>("/git/trees", {
          base_tree: head.tree,
          tree: changes.map(({ path, text }) => ({
            ...{ path, mode: "100644", type: "blob" },
            // Without an id, GitHub takes the file out.
            ...(text === null ? { sha: null } : { content: text }),
          })),
        });
        const next = await client.post<{ sha: string }>("/git/commits", {
          ...{ message, tree: tree.sha, parents: [head.commit] },
        });
        await client.patch(`/git/refs/heads/${branch}`, {
          ...{ sha: next.sha, force: false },
        });
        return;
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        if (error.isLost) {
          await sleep(pause);
          const now = await readHead().catch(() => undefined);
          if (now && isDone(now.files)) return;
          if (tries < 3) continue;
          throw requestProblem(error, repo);
        }
        const refused = refusedChange(error, branch);
        if (refused) throw refused;
        // Somebody else has pushed at the same moment, so this has to build on that.
        const isBehind = error.status === 409 || error.status === 422;
        if (!isBehind || tries === 5) throw requestProblem(error, repo);
        await sleep(pause);
      }
    }
  }

  const inFolder = (folder: string, files: Entry[]) =>
    files.filter(({ path }) => path.startsWith(`${folder}/`));

  /** Whether a folder has exactly these files, and nothing else. */
  function holds(
    { folder, files }: Pick<NewFolder, "folder" | "files">,
    all: Entry[],
  ): boolean {
    const now = new Map(
      inFolder(folder, all).map(({ path, sha }) => [path, sha]),
    );
    const wanted = Object.entries(files);
    return (
      now.size === wanted.length &&
      wanted.every(
        ([path, text]) => now.get(`${folder}/${path}`) === contentId(text),
      )
    );
  }

  return {
    async readConfig(wanted: (path: string) => boolean): Promise<ConfigFiles> {
      try {
        const { commit, files } = await readHead();
        const texts = new Map(files.map(({ path }) => [path, ""]));
        const asked = files.filter(({ path }) => wanted(path));
        // GitHub refuses whoever asks for too much at the same moment.
        for (let i = 0; i < asked.length; i += 10) {
          await Promise.all(
            asked.slice(i, i + 10).map(async ({ path, sha }) => {
              texts.set(path, await readText(sha));
            }),
          );
        }
        return { commit, files: texts };
      } catch (error) {
        throw requestProblem(error, repo);
      }
    },

    async addFolder({ folder, files, message }: NewFolder): Promise<void> {
      requireFolder(folder);
      const paths = Object.keys(files);
      if (!paths.every(isInside)) throw new Error("A file is outside.");
      await commit(
        message,
        (all) => {
          if (holds({ folder, files }, all)) return undefined;
          if (inFolder(folder, all).length > 0) {
            throw new Problem(
              `Git has a folder ${folder} already. Choose another name.`,
              409,
            );
          }
          return paths.map((path) => ({
            ...{ path: `${folder}/${path}`, text: files[path]! },
          }));
        },
        (all) => holds({ folder, files }, all),
      );
    },

    async removeFolder(
      folder: string,
      message: string,
      only?: Record<string, string>,
    ): Promise<void> {
      requireFolder(folder);
      await commit(
        message,
        (all) => {
          const own = inFolder(folder, all);
          const isOther =
            only &&
            (own.length !== Object.keys(only).length ||
              own.some(
                ({ path, sha }) => only[path.slice(folder.length + 1)] !== sha,
              ));
          if (own.length > 0 && isOther) {
            throw new Problem(
              `Somebody has changed ${folder} in Git since then, so it's still there.`,
              409,
            );
          }
          return own.map(({ path }) => ({ path, text: null }));
        },
        (all) => inFolder(folder, all).length === 0,
      );
    },
  };
}

const isInside = (path: string) =>
  /^[\w.-]+(\/[\w.-]+)*$/.test(path) &&
  path.split("/").every((part) => !/^\.\.?$/.test(part));

/** Only ever the folder of one app on one machine. */
function requireFolder(folder: string): void {
  if (!/^[a-z0-9-]+\/[a-z0-9-]+$/.test(folder)) {
    throw new Error(`${folder} isn't the folder of an app.`);
  }
}
