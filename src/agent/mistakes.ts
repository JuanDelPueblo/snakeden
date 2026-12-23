import { checkRepo, machineFile } from "../config/check-repo.ts";
import { ConfigRepo } from "./apps/config-repo.ts";
import { layoutOf } from "./apps/layout.ts";
import type { AppsState } from "./protocol.ts";
import type { Run } from "./run.ts";
import { shorten } from "./store.ts";

export type Mistake = NonNullable<AppsState["mistakes"]>[number];

const most = 50;
const sopsFile = ".sops.yaml";

/**
 * Finds what is wrong in the part of the config repo that is about this machine, also where nothing would
 * change and in files that no app has. Nobody else may have checked a commit before it gets here.
 */
export function mistakeFinder({
  run,
  root,
  machine,
}: {
  run: Run;
  /** The folder of the agent. */
  root: string;
  machine: string;
}): (commit: string) => Promise<Mistake[]> {
  const repo = new ConfigRepo({ run, folder: layoutOf(root).repo, url: "" });
  let known: { of: string; mistakes: Mistake[] } | undefined;

  async function find(folder: string, sops: string | undefined) {
    const { texts, unreadable } = await repo.textsBelow(folder);
    const inRepo = (path: string) => `${machine}/${path}`;
    const files = new Map([
      // A machine without settings of its own needs none.
      [inRepo(machineFile), ""],
      ...[...texts].map(([path, text]) => [inRepo(path), text] as const),
      ...(sops === undefined ? [] : [[sopsFile, sops] as const]),
    ]);
    const checked = checkRepo(files).flatMap(
      ({ file, line, text, level }): Mistake[] =>
        level === "error"
          ? [{ file, ...(line !== undefined && { line }), text }]
          : [],
    );
    const others = [...unreadable].map(([path, text]) => ({
      ...{ file: inRepo(path), text },
    }));
    return [...others, ...checked]
      .slice(0, most)
      .map((one) => ({ ...one, text: shorten(one.text, 1000) }));
  }

  let lastCommit: string | undefined;
  return async (commit) => {
    // It's asked after each change of an app, and most of them aren't in Git.
    if (known && commit === lastCommit) return known.mistakes;
    const folder = await repo.folderAt(commit, machine);
    const sops = await repo.text(commit, sopsFile);
    const of = JSON.stringify([folder, sops]);
    if (known?.of !== of) {
      known = { of, mistakes: folder ? await find(folder, sops) : [] };
    }
    lastCommit = commit;
    return known.mistakes;
  };
}
