import { checkRepo, machineFile } from "../config/check-repo.ts";
import { type Files, has } from "../config/files.ts";
import { readMachine } from "../config/machine.ts";
import { type Problem, reportTo } from "../config/problem.ts";
import { ConfigRepo } from "./apps/config-repo.ts";
import { layoutOf } from "./apps/layout.ts";
import type { Mistake, RepoMistake } from "./protocol.ts";
import type { Run } from "./run.ts";
import { shorten } from "./store.ts";

export const mostMistakes = 50;
const longestText = 1000;
const sopsFile = ".sops.yaml";

/** Makes them fit into a report, whatever is in the files. `files` has the paths of the problems. */
export function toMistakes(problems: Problem[], files: Files): Mistake[] {
  return problems
    .filter(({ level }) => level === "error")
    .slice(0, mostMistakes)
    .map(({ file, line, text, cause }) => {
      const words = {
        text: shorten(text, longestText),
        ...(cause && { cause }),
      };
      // Nobody could find a file by a part of its name.
      if (file.length > longestText || !file.isWellFormed()) {
        const folder = file.split("/").slice(0, 2).join("/");
        return { ...words, file: shorten(folder, 200), kind: "folder" };
      }
      const kind = files.has(file)
        ? undefined
        : has(files, file)
          ? "folder"
          : "missing";
      return {
        ...{ ...words, file },
        ...(line !== undefined && { line }),
        ...(kind && { kind }),
      };
    });
}

/**
 * Finds what is wrong in the part of the config repo that is about this machine, also where nothing would
 * change and in files that no app has. Whether an app may be installed is found out for itself, with the
 * same checks: see `Plan`. This is for the page of the changes, and for machine.toml.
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
}): (commit: string) => Promise<RepoMistake[]> {
  const repo = new ConfigRepo({ run, folder: layoutOf(root).repo, url: "" });
  let known: { of: string; mistakes: RepoMistake[] } | undefined;

  async function find(folder: string, sops: string | undefined) {
    const { texts, unreadable } = await repo.textsBelow(folder);
    const inRepo = (path: string) => `${machine}/${path}`;
    const ownFile = inRepo(machineFile);
    const files = new Map([
      // A machine without settings of its own needs none.
      [ownFile, ""],
      ...[...texts].map(([path, text]) => [inRepo(path), text] as const),
      ...(sops === undefined ? [] : [[sopsFile, sops] as const]),
    ]);
    // Only these keep the machine from taking over its settings.
    const own: Problem[] = [];
    readMachine(files.get(ownFile)!, reportTo(own, ownFile));
    const isOwn = ({ file, text }: Problem) =>
      file === ownFile && own.some((one) => one.text === text);
    const others: Problem[] = [
      ...[...unreadable].map(([path, text]) => ({
        ...{ file: inRepo(path), text, level: "error" as const },
      })),
      ...checkRepo(files).filter((one) => !isOwn(one)),
    ];
    return [
      ...toMistakes(own, files).map((one) => ({
        ...one,
        stopsMachine: true as const,
      })),
      ...toMistakes(others, files),
    ].slice(0, mostMistakes);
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
