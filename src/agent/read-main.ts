import { existsSync } from "node:fs";
import { secretsFile } from "../config/app.ts";
import { readSopsRules, recipientsFor } from "../config/sops.ts";
import { layoutOf } from "./apps/layout.ts";
import type { AppsState } from "./protocol.ts";
import type { Run } from "./run.ts";
import { shorten } from "./store.ts";

/** What the main branch of the config repo holds for this machine. */
export type Main = {
  commit: NonNullable<AppsState["commit"]>;
  /** The files of each app, with Git's id of what each one holds. */
  files: Map<string, { path: string; id: string }[]>;
  /** The keys that new secrets of this machine get encrypted for. Empty when no rule is about it. */
  recipients: string[];
};

/** Reads the copy on this machine. Undefined when there is none yet. */
export async function readMain(
  run: Run,
  folder: string,
  machine: string,
): Promise<Main | undefined> {
  const { repo } = layoutOf(folder);
  if (!existsSync(repo)) return undefined;
  const git = async (...command: string[]) => {
    const { code, out } = await run(["git", `--git-dir=${repo}`, ...command], {
      environment: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    return code === 0 ? out : "";
  };
  const log = await git(
    ...["log", "--max-count=1", "--format=%H %s", "refs/heads/main"],
  );
  const [, id, message = ""] = /^([0-9a-f]+) (.*)$/m.exec(log) ?? [];
  if (!id) return undefined;

  const files: Main["files"] = new Map();
  const tree = await git("ls-tree", "-r", "-z", id, "--", `${machine}/`);
  for (const line of tree.split("\0")) {
    const [, blob, place] = /^\d+ blob (\w+)\t(.*)$/s.exec(line) ?? [];
    const [, app = "", ...rest] = place?.split("/") ?? [];
    if (!blob || rest.length === 0) continue;
    const own = files.get(app) ?? [];
    files.set(app, [...own, { path: rest.join("/"), id: blob }]);
  }
  const read = readSopsRules(await git("show", `${id}:.sops.yaml`));
  const recipients =
    "rules" in read
      ? recipientsFor(read.rules, `${machine}/any-app/${secretsFile}`)
      : undefined;
  return {
    recipients: recipients ?? [],
    commit: { id, message: shorten(message, 300) },
    files,
  };
}
