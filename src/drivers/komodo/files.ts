import { join } from "node:path/posix";
import type { Types } from "komodo_client";
import { contentId } from "../../core/content-id.ts";
import { gitFile, type Undeployed } from "../../core/drivers.ts";
import { unifiedDiff } from "../../core/unified-diff.ts";
import { imageChanges } from "../github/versions.ts";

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
  const { file_paths = [] } = config;
  const paths = file_paths.length > 0 ? file_paths : ["compose.yaml"];
  return paths
    .filter((path) => !isOutside(config, path))
    .map((path) => gitFile(name, info.branch, pathInRepo(config, path)));
}

/** Komodo follows ".." out of the repository. Git can have another file at what is left of the path. */
const isOutside = (
  { run_directory = "" }: Partial<Types.StackConfig>,
  path: string,
) => join(`./${run_directory}`, path).startsWith("../");

export const pathInRepo = (
  { run_directory = "" }: Partial<Types.StackConfig>,
  path: string,
) => join("/", run_directory, path).slice(1);

/** Beyond this, a difference isn't compared line by line, and nobody would read it here. */
const mostComparisons = 4_000_000;
const longestDiff = 20_000;

/**
 * What the files of a stack have in Git and didn't have at its last deploy, as far as Komodo knows both.
 * `composeFiles` has to have found some for this stack.
 */
export function findUndeployed(
  { name, provider = "github.com" }: ConfigRepo,
  { branch }: Pick<Types.StackListItemInfo, "branch">,
  config: Partial<Types.StackConfig>,
  info: Types.StackInfo | undefined,
): Undeployed | undefined {
  if (info?.remote_errors?.length) return undefined;
  const changed = changedFiles(info?.deployed_contents, info?.remote_contents);
  if (changed.length === 0) return undefined;
  const versions = changed.map(({ before, after }) =>
    imageChanges(before, after),
  );
  return {
    id: new Bun.CryptoHasher("sha256")
      .update(JSON.stringify(changed))
      .digest("hex"),
    files: changed.map(({ path, before, after }) => {
      const place = pathInRepo(config, path);
      const address = `${branch}/${place}`.split("/").map(encodeURIComponent);
      const diff = shortDiff(before, after);
      return {
        path: place,
        url: `https://${provider}/${name}/blob/${address.join("/")}`,
        ...(diff !== undefined && { diff }),
      };
    }),
    ...(versions.every((one) => one !== undefined) && {
      images: Object.fromEntries(
        versions.flat().map(({ service, image }) => [service, image]),
      ),
    }),
    contents: Object.fromEntries(
      changed.map(({ path, after }) => [
        gitFile(name, branch, pathInRepo(config, path)),
        contentId(after),
      ]),
    ),
  };
}

/** Files that only one side has are left out, because there is nothing to compare them with. */
export function changedFiles(
  old: Types.FileContents[] | undefined,
  now: Types.FileContents[] | undefined,
): { path: string; before: string; after: string }[] {
  return (now ?? []).flatMap(({ path, contents: after }) => {
    const before = old?.find((one) => one.path === path)?.contents;
    return before === undefined || before === after
      ? []
      : [{ path, before, after }];
  });
}

function shortDiff(before: string, after: string): string | undefined {
  const [a, b] = [before, after].map((text) => text.split("\n").length);
  if (a! * b! > mostComparisons) return undefined;
  const diff = unifiedDiff(before, after);
  return diff.length > longestDiff ? undefined : diff;
}
