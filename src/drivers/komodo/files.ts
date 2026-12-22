import { join } from "node:path/posix";
import type { Types } from "komodo_client";
import { gitFile } from "../../core/drivers.ts";

/** The repository whose files the den can change. */
export type ConfigRepo = {
  /** "owner/name" */
  name: string;
  /** Only tests have another one than github.com. */
  provider?: string;
};

/** The Compose files of a stack, if they come from the newest commit of this repository. */
export function composeFiles(
  repo: ConfigRepo,
  info: Pick<
    Types.StackListItemInfo,
    "repo" | "git_provider" | "branch" | "files_on_host" | "file_contents"
  >,
  config: Partial<Types.StackConfig> | undefined,
  /** Komodo's own entry for the repository, if the stack is linked to one. It has the commit then. */
  linked: Types.Repo | undefined,
): string[] {
  const { name, provider = "github.com" } = repo;
  if (
    !config ||
    info.files_on_host ||
    info.file_contents ||
    info.git_provider !== provider ||
    info.repo.toLowerCase() !== name.toLowerCase() ||
    // It stays at this commit, whatever comes after it.
    config.commit ||
    linked?.config?.commit
  ) {
    return [];
  }
  const { run_directory = "", file_paths = [] } = config;
  const paths = file_paths.length > 0 ? file_paths : ["compose.yaml"];
  return paths.map((path) =>
    gitFile(name, info.branch, join("/", run_directory, path).slice(1)),
  );
}
